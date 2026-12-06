// 值班只读工具集（M2-T4）。
//
// 四个工具全部是 replay: "safe" —— 只读、无副作用，所以崩溃后重跑完全无害。
// 这不是随手标的：pi-durable 会在进程崩溃后用 replay 声明决定"重跑"还是"报告中断"，
// 标错成 safe 的写操作会造成重复副作用，标错成 unsafe 的读操作会让诊断莫名其妙失败。
//
// 设计约束：工具的输出直接进模型上下文，所以必须有界（截断 + 上限），
// 否则一次 read_logs 就可能吃掉几万 token。

import { defineExtension, defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { LogSource } from "../metrics/logs.js";
import { formatProcesses, formatSnapshotDetailed } from "../metrics/render.js";
import type { MetricsSource } from "../metrics/types.js";
import { Ledger } from "../ledger.js";
import { formatLedgerWindow } from "./read-ledger.js";

export interface SentryToolsDeps {
	getMetrics: () => MetricsSource;
	getLogs: () => LogSource;
}

export interface SentryTools {
	readMetrics: ToolRegistration;
	readLogs: ToolRegistration;
	listLogs: ToolRegistration;
	ps: ToolRegistration;
	readLedger: ToolRegistration;
	extension: Extension;
}

function formatLogSize(bytes: number | null): string {
	if (bytes === null) return "";
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KiB", "MiB", "GiB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(1)} ${units[unit]}`;
}

const MAX_LOG_LINES = 100;
const MAX_PS_ROWS = 30;

export function createSentryTools(deps: SentryToolsDeps): SentryTools {
	const readMetrics = defineTool({
		name: "read_metrics",
		description: "读取最近一次指标快照：磁盘使用率、GPU 显存与利用率、进程总数、OOM 事件。只读。",
		parameters: obj({}),
		replay: "safe",
		execute: async (_args, api) => {
			// 用 last() 而不是 snapshot()：诊断绝不能推进被观测数据源的状态
			const snapshot = deps.getMetrics().last();
			api.output(snapshot === null ? "尚无采集数据（巡检还没跑过第一拍），请稍后再试。" : formatSnapshotDetailed(snapshot));
			return {};
		},
	});

	const readLogs = defineTool({
		name: "read_logs",
		description:
			"读取服务器日志。可按 source 选择日志源（训练日志 / journal / kernel），用 lines 限制总量、since 限定时间窗。" +
			"输出带每个文件的来源与截断/空/无权限状态，用于定位「是谁在写文件」。只读。",
		parameters: obj({
			source: opt(str({ description: "日志源名（先用 list_logs 查看）；不填 = 所有源" })),
			pid: opt(int({ minimum: 1, description: "进程号：自动找该进程打开的文件 + journalctl _PID" })),
			lines: opt(int({ minimum: 1, maximum: MAX_LOG_LINES })),
			since: opt(str({ description: "时间窗口，如 -30min；files 近似为最近 N 分钟修改，journal 直接传给 journalctl" })),
			pattern: opt(str({ description: "固定子串过滤（不区分大小写），只保留最近 N 行里命中的行" })),
			priority: opt(str({ description: "journal 优先级覆盖：emerg..debug 或 0..7" })),
		}),
		replay: "safe",
		execute: async (args, api) => {
			const result = await deps.getLogs().tail({
				source: args.source,
				pid: args.pid,
				lines: args.lines ?? 40,
				since: args.since,
				pattern: args.pattern,
				priority: args.priority,
			});
			api.output(result.text === "" ? "日志为空。" : result.text);
			return {};
		},
	});

	const listLogs = defineTool({
		name: "list_logs",
		description:
			"列出可读的日志位置（配置的 files 源会只读扫描最近文件；journal 源显示选择器）。" +
			"在 read_logs 之前用它确认有哪些源、文件多大、是否可读。只读。",
		parameters: obj({
			source: opt(str({ description: "只看某个源；不填 = 全部" })),
			pid: opt(int({ minimum: 1, description: "查看某个进程打开的日志文件" })),
		}),
		replay: "safe",
		execute: async (args, api) => {
			const descriptors = await deps.getLogs().list({ source: args.source, pid: args.pid });
			if (descriptors.length === 0) {
				api.output("没有可读的日志源（检查 logs.sources 或 metrics.ssh.logPaths）。");
				return {};
			}
			const lines = descriptors.map((descriptor) => {
				const facts = [
					descriptor.detail,
					formatLogSize(descriptor.size),
					descriptor.mtime === null ? null : new Date(descriptor.mtime).toISOString(),
					descriptor.readable ? null : "unreadable",
				].filter((part): part is string => part !== null && part !== "");
				return `[${descriptor.name}] ${descriptor.kind} ${descriptor.label}${facts.length === 0 ? "" : ` — ${facts.join(" · ")}`}`;
			});
			api.output(lines.join("\n"));
			return {};
		},
	});

	const ps = defineTool({
		name: "ps",
		description: "列出进程（filter 可传命令行子串或精确 pid），含 pid / 用户 / 状态 / 命令。只读。",
		parameters: obj({ filter: opt(str()) }),
		replay: "safe",
		execute: async (args, api) => {
			const snapshot = deps.getMetrics().last();
			if (snapshot === null) {
				api.output("尚无采集数据（巡检还没跑过第一拍），请稍后再试。");
				return {};
			}
			api.output(formatProcesses(snapshot.processes, { filter: args.filter ?? null, max: MAX_PS_ROWS, style: "table" }));
			return {};
		},
	});

	const readLedger = defineTool({
		name: "read_ledger",
		description:
			"读取主会话值班台账，按最近 N 小时过滤，返回每张单的故障内容、状态、报告摘要、结案/驳回/升级和动作结果。只读。",
		parameters: obj({
			hours: opt(int({ minimum: 1, maximum: 720, description: "最近多少小时，默认 1；一天填 24" })),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const ledger = await api.snapshot(Ledger, api.conversationId, context);
			api.output(formatLedgerWindow(ledger, { hours: args.hours ?? 1, now: api.now() }));
			return {};
		},
	});

	const extension = defineExtension({
		name: "sentry-tools",
		tools: [readMetrics, readLogs, listLogs, ps, readLedger],
	});

	return { readMetrics, readLogs, listLogs, ps, readLedger, extension };
}
