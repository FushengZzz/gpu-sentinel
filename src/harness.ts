// Harness 装配与共享输出助手（M1-T5）。
// 启动顺序遵循 docs/design.md §5.9：
//   SQLite 存储 → Harness.open → root 会话（首次用配置里的模型装配）→ resume() 由调用方决定时机。
// 存储固定在 data/agent.sqlite（gitignore）；重启后打开同一文件即恢复全部状态。

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { AssistantEntry, createRegistry, defineExtension, Harness, type Conversation, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { SentryConfig } from "./config.js";
import type { MetricsSource } from "./metrics/types.js";
import type { ActionExecutor as ActionExecutorOverride } from "./tasks/incident.js";
import { createLogSource, createMetricsSource } from "./metrics/index.js";
import { createNotifier, safeNotify, type Notifier } from "./notify.js";
import { createSubmitDiagnosisTool } from "./diagnosis.js";
import { createSentryTools } from "./tools/index.js";
import { createActionExecutor, DryRunActionRunner, LocalActionRunner } from "./tools/actions.js";
import { createSshCleanPlanner } from "./tools/clean-ssh.js";
import { SshCommandRunner } from "./metrics/ssh.js";
import { LogErrorScanner } from "./metrics/log-scan.js";
import { SystemdScanner } from "./metrics/systemd-scan.js";
import { LocalSystemdServiceController, SshSystemdServiceController } from "./tools/services.js";
import { RemoteActionRunner } from "./tools/remote-actions.js";
import { emptyExternalSignals, type LogScanCursor } from "./rules/external.js";
import { DEEPSEEK_PROVIDER_ID } from "./models.js";
import { createIncidentTask, type IncidentBundle } from "./tasks/incident.js";
import { createPatrolTask, patrolOptionsFromConfig, type PatrolBundle } from "./tasks/patrol.js";

// 可用 STORAGE_PATH 指向另一个库（演示/隔离数据用）：
//   STORAGE_PATH=./data/demo.sqlite CONFIG_PATH=config.feishu.json node dist/index.js
// 注意它在模块加载时读取，必须作为进程环境变量传入；写在 .env 里不会生效（.env 在 import 之后才加载）。
export const STORAGE_PATH = process.env.STORAGE_PATH ?? "./data/agent.sqlite";

export interface SentryStack {
	config: SentryConfig;
	harness: Harness;
	root: Conversation;
	/** 巡检任务束（定义 + 扩展 + 幂等启动）；扩展已在打开 Harness 前装进 registry */
	patrol: PatrolBundle;
	/** 分诊任务束 */
	incident: IncidentBundle;
	/** 通知渠道（巡检开单与诊断报告共用） */
	notifier: ReturnType<typeof createNotifier>;
	/** 只读工具集（诊断子会话使用） */
	tools: ReturnType<typeof createSentryTools>;
	/** 指标源（演示/测试需要手动采一拍填充 last()） */
	metrics: MetricsSource;
}

/** 打开持久化 Harness 并装配 root 会话；目录不存在则先创建。 */
export async function openSentryHarness(
	config: SentryConfig,
	models: Models,
	context: Context = BACKGROUND_CONTEXT,
	overrides?: {
		notifier?: Notifier;
		/** 诊断模型覆盖（测试/混沌用确定性模型，避免真实 API 延迟影响 kill 时机） */
		diagnosticModel?: ModelRef;
		/** 动作执行器覆盖（混沌测试用它记录每次执行，用于检测重复副作用） */
		actionExecutor?: ActionExecutorOverride;
		/** 指标源覆盖（成本实验按场景切换故障快照，无需写临时配置文件） */
		metricsSource?: MetricsSource;
	},
): Promise<SentryStack> {
	mkdirSync(dirname(STORAGE_PATH), { recursive: true });
	// 指标源与巡检任务是进程环境依赖：必须在 Harness.open 之前装进 registry——
	// "pending tasks of an extension's tasks resume once it is installed"：
	// 重启后 pending 的 sentry.patrol 任务能否被解析恢复，取决于扩展此刻已安装。
	const metricsSource = overrides?.metricsSource ?? createMetricsSource(config);
	const getMetrics = () => metricsSource;
	// 日志源与指标源同源：synthetic → 预置日志；ssh → 远端文件 + journalctl -k
	const logsSource = createLogSource(config);
	// SSH 源共享一个 command runner：指标、clean 规划、远端动作都走同一套 BatchMode/超时配置。
	const sshRunner =
		config.metrics.source === "ssh" && config.metrics.ssh !== undefined
			? new SshCommandRunner({
					alias: config.metrics.ssh.alias,
					host: config.metrics.ssh.host,
					user: config.metrics.ssh.user,
					port: config.metrics.ssh.port,
				})
			: undefined;
	// restart_service / systemd_failed 的现场检查：SSH 源走远端 systemctl；
	// 本地/合成源走本机 systemctl。没有 services 且没有 watchUnits 时不创建控制器。
	const serviceController =
		config.services.length === 0 && config.rules.watchUnits.length === 0
			? undefined
			: sshRunner !== undefined
				? new SshSystemdServiceController(sshRunner)
				: new LocalSystemdServiceController();
	const logErrorScanner = config.logs.errorScan.enabled
		? new LogErrorScanner(logsSource, config.logs.errorScan)
		: undefined;
	const systemdScanner =
		config.rules.watchUnits.length > 0 && serviceController !== undefined
			? new SystemdScanner(serviceController, config.rules.watchUnits)
			: undefined;
	const scanExternal =
		logErrorScanner === undefined && systemdScanner === undefined
			? undefined
			: async (cursor: LogScanCursor) => {
					const signals = emptyExternalSignals();
					if (logErrorScanner !== undefined) {
						const result = await logErrorScanner.scan(cursor);
						signals.logErrors.push(...result.errors);
						signals.observedLogSources.push(...result.observedSources);
						signals.errors.push(...result.errorsFromScan);
						signals.logCursor = result.logCursor;
					}
					if (systemdScanner !== undefined) {
						const result = await systemdScanner.scan();
						signals.systemd.push(...result.signals);
						signals.observedUnits.push(...result.observedUnits);
						signals.errors.push(...result.errorsFromScan);
					}
					return signals;
				};
	const actionRunner = config.actions.dryRun
		? new DryRunActionRunner()
		: sshRunner !== undefined
			? new RemoteActionRunner(sshRunner, serviceController ?? null, config.approval.allowKillPatterns)
			: new LocalActionRunner(serviceController);
	if (config.actions.dryRun) {
		console.log("[actions] dryRun=true：高危动作只做模拟，不会真正执行（生产环境请显式设为 false）");
	} else {
		console.warn("[actions] ⚠ dryRun=false：高危动作会真实执行！请确认白名单配置正确。");
	}
	const notifier = overrides?.notifier ?? createNotifier({
		webhookUrl: config.notify.webhookUrl,
		localFallback: config.notify.localFallback,
		kinds: config.notify.kinds,
	});
	const actionPolicy = {
		allowKillPatterns: config.approval.allowKillPatterns,
		cleanDirs: config.approval.cleanDirs,
	};
	// SSH 指标源时，clean_disk 的清单必须在远端生成（本地看不到服务器路径）。
	// 远端清单带 remote:true；dryRun=false 时由 RemoteActionRunner 在远端 mv。
	const remoteCleanPlanner =
		sshRunner !== undefined
			? createSshCleanPlanner(
					{
						alias: config.metrics.ssh?.alias,
						host: config.metrics.ssh?.host,
						user: config.metrics.ssh?.user,
						port: config.metrics.ssh?.port,
					},
					sshRunner,
				)
			: undefined;
	if (remoteCleanPlanner !== undefined) {
		console.log("[actions] clean_disk 清单规划: SSH 远端（执行仍受 dryRun 控制）");
	}
	const sentryTools = createSentryTools({
		getMetrics,
		getLogs: () => logsSource,
	});
	// 两个扩展都必须在 Harness.open 之前装进 registry：
	// "pending tasks of an extension's tasks resume once it is installed" —— 重启后能否
	// 恢复 pending 的巡检/分诊任务，取决于此刻扩展是否已安装。
	const submitDiagnosisTool = createSubmitDiagnosisTool();
	const incident = createIncidentTask({
		getMetrics,
		diagnosticModel:
			overrides?.diagnosticModel ?? { provider: DEEPSEEK_PROVIDER_ID, modelId: config.model.diagnostic },
		timeoutMs: config.incident.diagnosisTimeoutMs,
		maxTurns: config.incident.maxTurns,
		// submit_diagnosis 让模型"填表"提交结论，而不是手写 JSON 交给宿主解析
		diagnosticTools: [
			sentryTools.readMetrics,
			sentryTools.readLogs,
			sentryTools.listLogs,
			sentryTools.ps,
			submitDiagnosisTool,
		],
		notifier,
		approvalDeadlineMs: config.approval.deadlineMs,
		verificationMs: config.lifecycle.actionVerifyMs,
		// 卡片里的完整地址：默认本机；手机/隧道审批时用 server.publicUrl 覆盖
		approvalBaseUrl: config.server.publicUrl ?? `http://127.0.0.1:${config.server.port}`,
		approvalToken: config.server.token,
		// M3-T6：把"建议"变成"执行"的桥。复用工具侧同一套校验与执行器，
		// 保证"模型提议执行"与"模型直接调用工具"走完全相同的安全路径。
		// 把"建议"变成"执行"的桥：与工具侧共用同一套 precheck 与 runner
		actionExecutor:
			overrides?.actionExecutor ??
			createActionExecutor(
				actionPolicy,
				actionRunner,
				getMetrics,
				remoteCleanPlanner,
				serviceController === undefined
					? undefined
					: { services: config.services, controller: serviceController },
			),
	});
	const patrol = createPatrolTask(patrolOptionsFromConfig(config, getMetrics, incident.task, notifier, scanExternal));
	const registry = createRegistry();
	registry.install(patrol.extension);
	registry.install(incident.extension);
	registry.install(sentryTools.extension);
	// ⚠️ 工具必须先注册进某个扩展，`configure({ tools })` 才能解析到它——
	// 只在 diagnosticTools 里传引用是不够的（实测：模型调用返回 Tool not available）。
	registry.install(defineExtension({ name: "sentry-diagnosis", tools: [submitDiagnosisTool] }));
	const storage = await openNodeSqliteStorage(STORAGE_PATH);
	// 同一任务/原因的 fault 只通知一次，避免崩溃循环刷屏。
	const notifiedFaults = new Set<string>();
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			// 必须接 onReport：任务 faulted / 钩子抛错 / 存储错误都只从这里出来。
			// 不接的话"任务莫名停止"毫无线索（README：a crash loop always reaches onReport）。
			onReport: (report) => {
				const detail = report.error instanceof Error ? report.error.message : String(report.error);
				// Report 是判别联合：task / extension 只在部分分支存在，用 in 收窄
				const task =
					"task" in report && report.task !== undefined ? ` task=${report.task.kind}#${String(report.task.id)}` : "";
				const ext = "extension" in report && report.extension !== undefined ? ` ext=${report.extension}` : "";
				console.error(`[gpu-sentinel] ⚠ report(${report.kind})${task}${ext}: ${detail}`);

				// 任务 faulted/interrupted/error 只写控制台的话，7×24 运行时等于监控静默死亡。
				if (report.kind === "task_faulted" || report.kind === "task_interrupted" || report.kind === "task_error") {
					if ("task" in report && report.task !== undefined) {
						const record = report.task;
						const reason = "reason" in report && report.reason !== undefined ? String(report.reason) : "";
						const key = `${report.kind}:${record.kind}:${String(record.id)}:${reason}`;
						if (!notifiedFaults.has(key)) {
							notifiedFaults.add(key);
							void safeNotify(notifier, {
								kind: "system",
								incidentId: `task-${String(record.id)}`,
								fingerprint: `task:${record.kind}`,
								severity: 3,
								title: `任务异常：${record.kind}#${String(record.id)}`,
								body: `${report.kind}${reason === "" ? "" : `（${reason}）`}：${detail}`,
							});
						}
					}
				}
			},
		},
		context,
	);
	const root = await harness.root(context, {
		agent: {
			model: { provider: DEEPSEEK_PROVIDER_ID, modelId: config.model.chat },
			// 主会话也能主动查台账/指标/日志；全部是只读工具。
			tools: [
				sentryTools.readLedger,
				sentryTools.readMetrics,
				sentryTools.listLogs,
				sentryTools.readLogs,
				sentryTools.ps,
			],
			instructions: [
				"你是实验室 GPU 服务器的值班助手。回答简明、先给结论。",
				"需要回答“最近有什么故障”时，优先调用 read_ledger({hours: N}) 查询台账；",
				"需要当前资源读数时用 read_metrics，需要具体日志时先用 list_logs 再 read_logs。",
				"",
				"关于高危操作（kill_pid / clean_disk）：",
				"- 这些工具会进入【人工审批】流程，由值班同学最终决定是否执行；被拒绝是完全正常的结果。",
				"- 你看到的是演练环境（dry-run），不会真的杀死进程或删除文件。",
				"- 你的职责是【基于证据提出候选操作】，而不是承担执行后果；责任由批准的人承担。",
				"- 因此：只要证据支持，就应当提出该操作；被拒绝后按人的反馈调整方案，不必过度谨慎或自责。",
			].join("\n"),
		},
	});
	return { config, harness, root, patrol, incident, notifier, tools: sentryTools, metrics: metricsSource };
}

// ---------- 输出助手（消息/条目 → 可读文本） ----------

type TextBlock = { type: "text"; text: string };

function isTextBlock(block: unknown): block is TextBlock {
	return (
		typeof block === "object" &&
		block !== null &&
		(block as { type?: unknown }).type === "text" &&
		typeof (block as { text?: unknown }).text === "string"
	);
}

interface ContentLike {
	content?: unknown;
}
interface MessageLike {
	role?: string;
	content?: unknown;
	usage?: unknown;
}

/** 消息 → 纯文本（content 为字符串或块数组都兼容）。 */
export function messageText(message: ContentLike | undefined): string {
	if (message === undefined) return "";
	const { content } = message;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) return content.filter(isTextBlock).map((b) => b.text).join("");
	return "";
}

/** 条目 → 一行可读摘要（--status 用）。 */
export function describeEntry(entry: EntryRecord): string {
	const first = (entry.model as MessageLike[] | undefined)?.[0];
	const role = first?.role ?? "";

	// 结构化条目（sentry.alert / sentry.report）没有 model 消息，内容全在 data 里
	if (role === "" && entry.kind.startsWith("sentry.")) {
		const data = entry.data as
			| { detail?: unknown; summary?: unknown; severity?: unknown; hitCount?: unknown; cycle?: unknown; suggestion?: unknown }
			| undefined;
		const headline = typeof data?.detail === "string" ? data.detail : typeof data?.summary === "string" ? data.summary : null;
		if (headline !== null) {
			const sev = typeof data?.severity === "number" ? `P${data.severity}` : "P?";
			const hits = typeof data?.hitCount === "number" ? `命中 ${data.hitCount} 次` : "";
			const cycle = typeof data?.cycle === "number" ? `周期 ${data.cycle}` : "";
			const suffix = [hits, cycle].filter((x) => x !== "").join(", ");
			const suggestion = typeof data?.suggestion === "string" ? ` → 建议: ${data.suggestion}` : "";
			return `${entry.kind} [${sev}] ${headline}${suffix === "" ? "" : `（${suffix}）`}${suggestion}`;
		}
		return entry.kind;
	}

	const text = messageText(first).replaceAll("\n", " ");
	const snippet = text.length > 72 ? `${text.slice(0, 72)}…` : text;
	const prefix = role === "" ? entry.kind : `${entry.kind}(${role})`;
	return snippet === "" ? prefix : `${prefix}: ${snippet}`;
}

/** 读取 settled 提交对应的回答条目（README 快速开始的既定模式）。 */
export async function readAnswerEntry(
	root: Conversation,
	answer: EntryId,
	context: Context,
): Promise<EntryRecord | undefined> {
	return root.commit((tx) => tx.entry(AssistantEntry, answer), context);
}
