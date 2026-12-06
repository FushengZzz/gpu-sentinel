// 配置加载（M1-T2）。
// 职责：读取 config.json（CONFIG_PATH 可覆盖）→ pi-schema 校验（可读错误）→ 应用默认值。
// 设计约定见 docs/design.md §7：阈值、白名单、周期全部在配置里，改配置不改代码。

import { readFileSync } from "node:fs";
import {
	arr,
	bool,
	compile,
	num,
	int,
	obj,
	oneOf,
	opt,
	str,
	type Static,
} from "@earendil-works/pi-schema";
import type { NotifyKind } from "./notify.js";
import {
	DEFAULT_FILES_MAX_DEPTH,
	DEFAULT_FILES_MAX_FILES,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_TOTAL_LINES,
	JOURNAL_PRIORITIES,
	isSafeJournalSince,
	isSafeJournalUnit,
	isSafeLogPath,
	isSafeLogPattern,
	type LogSourceConfig,
} from "./metrics/logs.js";

// ---------- 校验前形状（来自 pi-schema 的 Static 推导） ----------

const cleanDirSchema = obj({
	path: str(),
	minAgeDays: num({ minimum: 0 }),
	/** 每个目录保留最新的 N 个文件（默认 1；0 = 不保护） */
	keepNewest: opt(int({ minimum: 0 })),
	/** 只清匹配的 glob（文件名或相对路径）；空 = 全部 */
	include: opt(arr(str())),
	exclude: opt(arr(str())),
	/** 单次清单上限（防止一次清掉整个盘） */
	maxFiles: opt(int({ minimum: 1 })),
	maxBytes: opt(int({ minimum: 0 })),
	/** 远端 clean 扫描的最大目录深度（默认 6） */
	maxDepth: opt(int({ minimum: 1, maximum: 20 })),
});

const serviceSchema = obj({
	/** 模型可引用的唯一名字；不能是任意 unit/命令 */
	id: str(),
	/** systemd unit 名（精确身份） */
	unit: str(),
	scope: opt(oneOf(["system", "user"])),
	/** 必须与 rules.watchProcesses 中的某一项完全相同；否则不会触发 */
	watchPattern: str(),
	restartable: opt(bool()),
	/** 只在这些 systemd 状态下重启；默认只重启 failed，正常结束不重启 */
	restartOn: opt(arr(oneOf(["failed", "inactive"]))),
	/** system scope 下是否需要 `sudo -n systemctl restart`（需配置免密 sudo） */
	sudo: opt(bool()),
	/** 重启后等待多久再检查健康 */
	startupGraceMs: opt(int({ minimum: 0, maximum: 300_000 })),
	health: opt(
		obj({
			kind: opt(oneOf(["systemd-active"])),
			timeoutMs: opt(int({ minimum: 1000, maximum: 120_000 })),
		}),
	),
	/** 同一张单最多尝试几次（默认 1） */
	maxAttemptsPerIncident: opt(int({ minimum: 1, maximum: 5 })),
	/** 同一服务两次重启之间的最小间隔（默认 30 分钟） */
	cooldownMs: opt(int({ minimum: 0 })),
});

const logSourceSchema = obj({
	name: str(),
	kind: oneOf(["files", "journal"]),
	/** files：搜索根目录 */
	roots: opt(arr(str())),
	/** files：显式文件 */
	paths: opt(arr(str())),
	/** files：文件名 glob */
	patterns: opt(arr(str())),
	maxFiles: opt(int({ minimum: 1, maximum: 100 })),
	maxAgeMinutes: opt(int({ minimum: 0 })),
	maxDepth: opt(int({ minimum: 1, maximum: 10 })),
	/** journal：unit 或 kernel */
	unit: opt(str()),
	kernel: opt(bool()),
	priority: opt(str()),
	since: opt(str()),
});

const logErrorScanSchema = obj({
	enabled: opt(bool()),
	/** 每个源扫描最近 N 行 */
	lines: opt(int({ minimum: 1, maximum: 1000 })),
	since: opt(str()),
	/** 自定义固定子串模式；空 = 使用内置高信号模式 */
	patterns: opt(arr(str())),
	/** 实际扫描间隔；默认 5 分钟，避免每拍扫描大目录 */
	intervalMs: opt(int({ minimum: 0 })),
});

const logsSchema = obj({
	maxTotalLines: opt(int({ minimum: 1, maximum: 1000 })),
	maxBytes: opt(int({ minimum: 1024, maximum: 1048576 })),
	sources: opt(arr(logSourceSchema)),
	errorScan: opt(logErrorScanSchema),
});

const configSchema = obj({
	// 必填：模型选择是显式决策，不给默认值（防止悄悄跑错模型）
	model: obj({ chat: str(), diagnostic: str() }),
	patrol: opt(
		obj({
			intervalMs: opt(num({ minimum: 1000 })),
			aggregateWindowMs: opt(num({ minimum: 1000 })),
			aggregateHits: opt(int({ minimum: 1 })),
		}),
	),
	rules: opt(
		obj({
			diskFullPct: opt(num({ minimum: 1, maximum: 100 })),
			gpuLeakMinIdleMinutes: opt(int({ minimum: 1 })),
			watchProcesses: opt(arr(str())),
			/** 监控 ActiveState=failed 的 systemd unit（system scope） */
			watchUnits: opt(arr(str())),
		}),
	),
	approval: opt(
		obj({
			deadlineMs: opt(num({ minimum: 1000 })),
			allowKillPatterns: opt(arr(str())),
			cleanDirs: opt(arr(cleanDirSchema)),
		}),
	),
	metrics: obj({
		source: oneOf(["synthetic", "ssh", "local"]),
		ssh: opt(
			obj({
				/** ~/.ssh/config 别名（推荐；ProxyJump/IdentityFile 由 ssh 配置负责） */
				alias: opt(str()),
				host: opt(str()),
				user: opt(str()),
				port: opt(int({ minimum: 1, maximum: 65535 })),
				/** read_logs 读取的远端日志文件（精确路径，支持 ~/xxx） */
				logPaths: opt(arr(str())),
				/** 是否附带 journalctl -k 内核日志，默认 true */
				includeKernelLog: opt(bool()),
			}),
		),
		// 可选：外部剧本文件路径（合成源）。不配则用内置 diskClimbScenario。
		synthetic: opt(obj({ scriptPath: opt(str()) })),
	}),
	/** 日志源（files / journal）；不配时按 metrics.ssh.logPaths 生成兼容源 */
	logs: opt(logsSchema),
	incident: opt(
		obj({
			diagnosisTimeoutMs: opt(int({ minimum: 1000 })),
			/** 诊断子代理一次 run 最多几轮工具；默认 10 */
			maxTurns: opt(int({ minimum: 1, maximum: 50 })),
		}),
	),
	/** 单据生命周期：自动结案静默期 / dismiss 后的指纹抑制窗口 */
	lifecycle: opt(
		obj({
			recoveryQuietMs: opt(int({ minimum: 1000 })),
			dismissSuppressMs: opt(int({ minimum: 0 })),
			/** 动作执行后等多久验证故障是否真的消失；默认 3 × intervalMs */
			actionVerifyMs: opt(int({ minimum: 1000 })),
		}),
	),
	actions: opt(obj({ dryRun: opt(bool()) })),
	/** 可重启服务白名单；没有声明的服务，模型不能建议 restart_service */
	services: opt(arr(serviceSchema)),
	notify: opt(
		obj({
			webhookUrl: opt(str()),
			localFallback: opt(bool()),
			/** 只投递这些 kind（缺省 = 全部）；飞书建议 ["approval", "escalation", "system"] */
			kinds: opt(arr(oneOf(["alert", "report", "resolved", "approval", "escalation", "system"]))),
		}),
	),
	server: opt(
		obj({
			port: opt(int({ minimum: 1, maximum: 65535 })),
			/** 监听地址；默认 127.0.0.1。手机审批需 0.0.0.0（并注意防火墙） */
			host: opt(str()),
			/** 审批卡片里的地址前缀；默认 http://127.0.0.1:<port>。手机/隧道审批时改成可达地址 */
			publicUrl: opt(str()),
			/** 审批通道的 Bearer token；不配则本机免密（仅适合单人环境） */
			token: opt(str()),
		}),
	),
});

type RawConfig = Static<typeof configSchema>;

// ---------- 解析后形状（默认值已填满，业务代码不再判空） ----------

export interface CleanDir {
	path: string;
	minAgeDays: number;
	/** 每个目录保留最新的 N 个文件（缺省 1，保护最新 checkpoint） */
	keepNewest?: number;
	/** 只清匹配的 glob；缺省 = 全部 */
	include?: string[];
	exclude?: string[];
	/** 单次清理清单上限；缺省 200 个 / 64 GiB */
	maxFiles?: number;
	maxBytes?: number;
	/** 远端扫描最大目录深度；缺省 6（本地扫描忽略） */
	maxDepth?: number;
}

export interface ServiceConfig {
	id: string;
	unit: string;
	scope: "system" | "user";
	watchPattern: string;
	restartable: boolean;
	restartOn: ("failed" | "inactive")[];
	/** 远端 system scope 是否用 `sudo -n`；默认 false（失败即拒绝，不弹密码） */
	sudo?: boolean;
	startupGraceMs: number;
	health: { kind: "systemd-active"; timeoutMs: number };
	maxAttemptsPerIncident: number;
	cooldownMs: number;
}

export interface SentryConfig {
	model: { chat: string; diagnostic: string };
	patrol: { intervalMs: number; aggregateWindowMs: number; aggregateHits: number };
	rules: {
		diskFullPct: number;
		gpuLeakMinIdleMinutes: number;
		watchProcesses: string[];
		watchUnits: string[];
	};
	approval: { deadlineMs: number; allowKillPatterns: string[]; cleanDirs: CleanDir[] };
	/** 可重启服务（systemd only；远端执行尚未实现） */
	services: ServiceConfig[];
	metrics: {
		source: "synthetic" | "ssh" | "local";
		ssh?: {
			alias?: string;
			host?: string;
			user?: string;
			port: number;
			logPaths: string[];
			includeKernelLog: boolean;
		};
		synthetic?: { scriptPath?: string };
	};
	logs: {
		maxTotalLines: number;
		maxBytes: number;
		sources: LogSourceConfig[];
		errorScan: {
			enabled: boolean;
			lines: number;
			since: string;
			patterns: string[];
			intervalMs: number;
		};
	};
	incident: { diagnosisTimeoutMs: number; maxTurns: number };
	lifecycle: {
		/** 连续多久无命中才自动结案 */
		recoveryQuietMs: number;
		/** dismiss 后同指纹不再开单的时长 */
		dismissSuppressMs: number;
		/** 动作执行后等待验证的时长 */
		actionVerifyMs: number;
	};
	/** 高危动作执行策略；dryRun 默认 true（不显式关闭就只做模拟） */
	actions: { dryRun: boolean };
	notify: { webhookUrl: string; localFallback: boolean; kinds?: NotifyKind[] };
	server: { port: number; host?: string; publicUrl?: string; token?: string };
}

// ---------- 错误与格式化 ----------

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConfigError";
	}
}

function formatErrors(errors: readonly { path: string; message: string }[]): string {
	return errors.map((e) => `  - ${e.path === "" ? "<根>" : e.path}: ${e.message}`).join("\n");
}

// ---------- 校验 + 默认值 ----------

const validator = compile(configSchema, { coerce: true });

/**
 * 归一化日志源：
 *   · 显式 logs.sources 优先（空数组 = 不读任何源）；
 *   · 未配置时，SSH 模式按旧的 metrics.ssh.logPaths / includeKernelLog 生成兼容源。
 */
function normalizeLogSources(raw2: RawConfig): LogSourceConfig[] {
	const configured = raw2.logs?.sources;
	const sources: LogSourceConfig[] = [];

	if (configured !== undefined) {
		const names = new Set<string>();
		for (const raw of configured) {
			if (names.has(raw.name)) throw new ConfigError(`logs.sources 名称重复：${raw.name}`);
			names.add(raw.name);
			if (raw.kind === "files") {
				const roots = raw.roots ?? [];
				const paths = raw.paths ?? [];
				if (roots.length === 0 && paths.length === 0) {
					throw new ConfigError(`logs.sources["${raw.name}"] 是 files 源，但 roots/paths 都为空`);
				}
				for (const path of [...roots, ...paths]) {
					if (!isSafeLogPath(path)) {
						throw new ConfigError(
							`logs.sources["${raw.name}"] 含不安全路径 "${path}"（只允许绝对路径或 ~/，字符限 A-Za-z0-9._/-）`,
						);
					}
				}
				for (const pattern of raw.patterns ?? []) {
					if (!isSafeLogPattern(pattern)) {
						throw new ConfigError(`logs.sources["${raw.name}"] 含非法 glob "${pattern}"（只允许 A-Za-z0-9._-*?）`);
					}
				}
				sources.push({
					name: raw.name,
					kind: "files",
					roots,
					paths,
					patterns: raw.patterns ?? [],
					maxFiles: raw.maxFiles ?? DEFAULT_FILES_MAX_FILES,
					maxAgeMinutes: raw.maxAgeMinutes ?? 0,
					maxDepth: raw.maxDepth ?? DEFAULT_FILES_MAX_DEPTH,
					unit: null,
					kernel: false,
					priority: null,
					since: null,
				});
				continue;
			}

			if (raw.kernel !== true && (raw.unit === undefined || raw.unit === "")) {
				throw new ConfigError(`logs.sources["${raw.name}"] 是 journal 源，但既没有 kernel:true 也没有 unit`);
			}
			if (raw.unit !== undefined && raw.unit !== "" && !isSafeJournalUnit(raw.unit)) {
				throw new ConfigError(`logs.sources["${raw.name}"] 的 unit 非法：${raw.unit}`);
			}
			if (raw.priority !== undefined && !(JOURNAL_PRIORITIES as readonly string[]).includes(raw.priority)) {
				throw new ConfigError(`logs.sources["${raw.name}"] 的 priority 非法：${raw.priority}`);
			}
			if (raw.since !== undefined && !isSafeJournalSince(raw.since)) {
				throw new ConfigError(`logs.sources["${raw.name}"] 的 since 非法：${raw.since}（示例 -30min）`);
			}
			sources.push({
				name: raw.name,
				kind: "journal",
				roots: [],
				paths: [],
				patterns: [],
				maxFiles: 0,
				maxAgeMinutes: 0,
				maxDepth: 0,
				unit: raw.unit ?? null,
				kernel: raw.kernel ?? false,
				priority: raw.priority ?? null,
				since: raw.since ?? null,
			});
		}
		return sources;
	}

	// 本地部署：没显式配置日志源时默认读内核日志；文件源需要用户给 roots/paths。
	if (raw2.metrics.source === "local") {
		return [
			{
				name: "kernel",
				kind: "journal",
				roots: [],
				paths: [],
				patterns: [],
				maxFiles: 0,
				maxAgeMinutes: 0,
				maxDepth: 0,
				unit: null,
				kernel: true,
				priority: null,
				since: null,
			},
		];
	}
	// 兼容旧配置（只对 SSH 源有意义）
	if (raw2.metrics.source !== "ssh") return [];
	const ssh = raw2.metrics.ssh;
	if (ssh === undefined) return [];
	const paths = ssh.logPaths ?? [];
	for (const path of paths) {
		if (!isSafeLogPath(path)) {
			throw new ConfigError(`metrics.ssh.logPaths 含不安全路径 "${path}"（只允许绝对路径或 ~/，字符限 A-Za-z0-9._/-）`);
		}
	}
	if (paths.length > 0) {
		sources.push({
			name: "files",
			kind: "files",
			roots: [],
			paths: [...paths],
			patterns: [],
			maxFiles: paths.length,
			maxAgeMinutes: 0,
			maxDepth: DEFAULT_FILES_MAX_DEPTH,
			unit: null,
			kernel: false,
			priority: null,
			since: null,
		});
	}
	if (ssh.includeKernelLog !== false) {
		sources.push({
			name: "kernel",
			kind: "journal",
			roots: [],
			paths: [],
			patterns: [],
			maxFiles: 0,
			maxAgeMinutes: 0,
			maxDepth: 0,
			unit: null,
			kernel: true,
			priority: null,
			since: null,
		});
	}
	return sources;
}

/** 解析并解析默认值；测试与 loadConfig 共用。 */
export function parseConfig(raw: unknown): SentryConfig {
	const result = validator.parse(raw);
	if (!result.ok) {
		throw new ConfigError(`配置校验失败（${result.errors.length} 处）：\n${formatErrors(result.errors)}`);
	}
	const raw2: RawConfig = result.value;
	if (raw2.metrics.source === "ssh") {
		const ssh = raw2.metrics.ssh;
		const hasAlias = ssh?.alias !== undefined && ssh.alias.trim() !== "";
		const hasHostUser =
			ssh?.host !== undefined && ssh.host.trim() !== "" && ssh.user !== undefined && ssh.user.trim() !== "";
		if (!hasAlias && !hasHostUser) {
			throw new ConfigError(
				'配置校验失败：metrics.source 为 "ssh" 时必须提供 metrics.ssh.alias（~/.ssh/config 别名），或 host + user',
			);
		}
	}
	const patrol = {
		intervalMs: raw2.patrol?.intervalMs ?? 60_000,
		aggregateWindowMs: raw2.patrol?.aggregateWindowMs ?? 120_000,
		aggregateHits: raw2.patrol?.aggregateHits ?? 3,
	};
	// 自动结案静默期默认 = 3 个聚合窗口：故障要连续 3 个窗口不再命中才算恢复，
	// 与"3 次命中才升级"保持同一量级，避免阈值边界抖动造成开单/结案翻转。
	const lifecycle = {
		recoveryQuietMs: raw2.lifecycle?.recoveryQuietMs ?? patrol.aggregateWindowMs * 3,
		dismissSuppressMs: raw2.lifecycle?.dismissSuppressMs ?? 6 * 60 * 60 * 1000,
		// 动作后至少留 3 个巡检周期再判定"没解决"，避免把正常延迟当失败。
		actionVerifyMs: raw2.lifecycle?.actionVerifyMs ?? patrol.intervalMs * 3,
	};
	const errorScan = {
		enabled: raw2.logs?.errorScan?.enabled ?? true,
		lines: raw2.logs?.errorScan?.lines ?? 200,
		since: raw2.logs?.errorScan?.since ?? "-10min",
		patterns: raw2.logs?.errorScan?.patterns ?? [],
		intervalMs: raw2.logs?.errorScan?.intervalMs ?? 5 * 60 * 1000,
	};
	if (!isSafeJournalSince(errorScan.since)) {
		throw new ConfigError(`logs.errorScan.since 非法：${errorScan.since}（示例 -10min）`);
	}
	const logs = {
		maxTotalLines: raw2.logs?.maxTotalLines ?? DEFAULT_MAX_TOTAL_LINES,
		maxBytes: raw2.logs?.maxBytes ?? DEFAULT_MAX_BYTES,
		sources: normalizeLogSources(raw2),
		errorScan,
	};
	const rules = {
		diskFullPct: raw2.rules?.diskFullPct ?? 90,
		gpuLeakMinIdleMinutes: raw2.rules?.gpuLeakMinIdleMinutes ?? 60,
		watchProcesses: raw2.rules?.watchProcesses ?? [],
		watchUnits: raw2.rules?.watchUnits ?? [],
	};
	// unit 名会进入 systemctl 命令；配置层先挡住 shell 元字符。
	for (const unit of rules.watchUnits) {
		if (!isSafeJournalUnit(unit)) {
			throw new ConfigError(`rules.watchUnits 含非法 unit：${unit}（只允许 A-Za-z0-9@._:-）`);
		}
	}
	const services: ServiceConfig[] = (raw2.services ?? []).map((service) => ({
		id: service.id,
		unit: service.unit,
		scope: service.scope ?? "system",
		watchPattern: service.watchPattern,
		restartable: service.restartable ?? true,
		restartOn: service.restartOn ?? ["failed"],
		sudo: service.sudo ?? false,
		startupGraceMs: service.startupGraceMs ?? 5_000,
		health: {
			kind: service.health?.kind ?? "systemd-active",
			timeoutMs: service.health?.timeoutMs ?? 10_000,
		},
		maxAttemptsPerIncident: service.maxAttemptsPerIncident ?? 1,
		cooldownMs: service.cooldownMs ?? 30 * 60 * 1000,
	}));
	// 服务白名单是 restart_service 的唯一身份来源。这里 fail fast：
	// 配置错了就不启动，绝不留下“看起来能重启、实际永远匹配不到”的半残状态。
	const serviceIds = new Set<string>();
	const servicePatterns = new Set<string>();
	for (const service of services) {
		if (!/^[A-Za-z0-9_.-]+$/.test(service.id)) {
			throw new ConfigError(`配置校验失败：services[].id "${service.id}" 只能包含字母、数字、_ . -`);
		}
		if (!/^[A-Za-z0-9_.@-]+$/.test(service.unit)) {
			throw new ConfigError(`配置校验失败：services[].unit "${service.unit}" 包含不安全字符`);
		}
		if (serviceIds.has(service.id)) {
			throw new ConfigError(`配置校验失败：services[].id "${service.id}" 重复`);
		}
		serviceIds.add(service.id);
		if (!rules.watchProcesses.includes(service.watchPattern)) {
			throw new ConfigError(
				`配置校验失败：services[${service.id}].watchPattern "${service.watchPattern}" 不在 rules.watchProcesses 中；` +
					`它永远不会被巡检命中。`,
			);
		}
		try {
			new RegExp(service.watchPattern);
		} catch (cause) {
			throw new ConfigError(
				`配置校验失败：services[${service.id}].watchPattern 非法正则：${cause instanceof Error ? cause.message : String(cause)}`,
			);
		}
		if (service.restartable && servicePatterns.has(service.watchPattern)) {
			throw new ConfigError(
				`配置校验失败：多个可重启服务共享 watchPattern "${service.watchPattern}"，无法精确判断该重启哪一个`,
			);
		}
		if (service.restartable) servicePatterns.add(service.watchPattern);
	}
	if (lifecycle.actionVerifyMs < patrol.intervalMs) {
		throw new ConfigError(
			`配置校验失败：lifecycle.actionVerifyMs (${lifecycle.actionVerifyMs}) 不能小于 patrol.intervalMs (${patrol.intervalMs})，` +
				`否则动作刚执行就可能在下一拍被判为失败。`,
		);
	}
	if (lifecycle.recoveryQuietMs < patrol.intervalMs) {
		throw new ConfigError(
			`配置校验失败：lifecycle.recoveryQuietMs (${lifecycle.recoveryQuietMs}) 不能小于 patrol.intervalMs (${patrol.intervalMs})，` +
				`否则相邻两拍之间就可能误判为恢复。`,
		);
	}
	return {
		model: { chat: raw2.model.chat, diagnostic: raw2.model.diagnostic },
		patrol,
		rules,
		services,
		approval: {
			deadlineMs: raw2.approval?.deadlineMs ?? 86_400_000,
			allowKillPatterns: raw2.approval?.allowKillPatterns ?? [],
			cleanDirs: raw2.approval?.cleanDirs ?? [],
		},
		metrics: {
			source: raw2.metrics.source,
			ssh: raw2.metrics.ssh
				? {
						alias: raw2.metrics.ssh.alias,
						host: raw2.metrics.ssh.host,
						user: raw2.metrics.ssh.user,
						port: raw2.metrics.ssh.port ?? 22,
						logPaths: raw2.metrics.ssh.logPaths ?? [],
						includeKernelLog: raw2.metrics.ssh.includeKernelLog ?? true,
					}
				: undefined,
			synthetic: raw2.metrics.synthetic,
		},
		logs,
		incident: {
			diagnosisTimeoutMs: raw2.incident?.diagnosisTimeoutMs ?? 600_000,
			maxTurns: raw2.incident?.maxTurns ?? 10,
		},
		lifecycle,
		actions: { dryRun: raw2.actions?.dryRun ?? true },
		notify: {
			webhookUrl: raw2.notify?.webhookUrl ?? "",
			localFallback: raw2.notify?.localFallback ?? true,
			kinds: raw2.notify?.kinds as NotifyKind[] | undefined,
		},
		server: {
			port: raw2.server?.port ?? 4780,
			host: raw2.server?.host,
			publicUrl: raw2.server?.publicUrl,
			token: raw2.server?.token,
		},
	};
}

/** 读取配置文件并解析。路径默认 config.json，可用 CONFIG_PATH 环境变量覆盖。 */
export function loadConfig(path?: string): SentryConfig {
	const file = path ?? process.env.CONFIG_PATH ?? "config.json";
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (cause) {
		throw new ConfigError(
			`配置文件读取失败：${file}（${cause instanceof Error ? cause.message : String(cause)}）。` +
				`可复制 config.example.json 为 config.json，或用 CONFIG_PATH 指定路径。`,
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (cause) {
		throw new ConfigError(`配置文件不是合法 JSON：${file}（${cause instanceof Error ? cause.message : String(cause)}）`);
	}
	return parseConfig(raw);
}
