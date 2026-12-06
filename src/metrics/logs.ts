// 日志源（M2-T4 / P0 多源改造）。
//
// 为什么日志要独立成源？——指标快照只回答"现在是什么状态"，而"为什么变成这样"
// 藏在日志里。诊断子代理要能自己翻日志，才能给出可执行的建议（哪个文件在涨、谁在写）。
//
// P0 把接口从"tail 一个静态列表"升级为"命名源 + 查询"：
//   · 一台服务器有很多程序/很多日志，配置按 name 组织；
//   · read_logs 可以选 source、限定 lines/since；
//   · 返回结果带每个源的来源、状态（ok/empty/denied/truncated）与总预算。
//
// 实现被抽象成接口：合成实现（演示/测试）与 SSH 实现（真实服务器）可互换。

export type LogKind = "files" | "journal" | "pid" | "synthetic";

/** 一个可读的日志位置（文件、journal 选择器或合成日志）。 */
export type LogDescriptor = {
	name: string;
	kind: LogKind;
	/** 给人看的位置/选择器，例如 `~/data/exp3/train.log` 或 `journalctl -k` */
	label: string;
	/** 附加说明：patterns、since、错误原因等 */
	detail: string | null;
	path: string | null;
	size: number | null;
	mtime: number | null;
	readable: boolean;
};

export type LogQuery = {
	/** 不填 = 所有源 */
	source?: string;
	/** 总行数预算（跨源分配） */
	lines?: number;
	/** 时间窗口，例如 -30min；journal 直接使用，files 近似为 mmin */
	since?: string;
	/** 进程号：自动找该进程打开的文件 + journalctl _PID */
	pid?: number;
	/** 在最近 N 行里做不区分大小写的固定子串过滤 */
	pattern?: string;
	/** journal 源的优先级覆盖（emerg..debug / 0..7） */
	priority?: string;
};

export type LogResult = {
	text: string;
	sources: LogDescriptor[];
	/** 是否因为行数/字节数/候选文件上限被截断 */
	truncated: boolean;
	lines: number;
};

export interface LogSource {
	readonly name: string;
	/** 只读发现：当前有哪些日志位置（files 源可能执行 find，pid 会读 /proc） */
	list(query?: { source?: string; pid?: number }): Promise<LogDescriptor[]>;
	/** 只读读取：把选中源的最新内容拼成有边界、有来源的文本 */
	tail(query?: LogQuery): Promise<LogResult>;
}

// ---------- 配置类型（config.ts 解析后填充默认值） ----------

export type LogSourceConfig = {
	name: string;
	kind: "files" | "journal";
	/** files：搜索根目录（支持 ~/） */
	roots: string[];
	/** files：显式文件路径（与 roots 二选一或并存） */
	paths: string[];
	/** files：文件名 glob，例如 *.log */
	patterns: string[];
	maxFiles: number;
	/** files：只读最近 N 分钟修改的文件；0 = 不限 */
	maxAgeMinutes: number;
	maxDepth: number;
	/** journal：systemd unit */
	unit: string | null;
	/** journal：内核日志（journalctl -k） */
	kernel: boolean;
	/** journal：优先级（emerg..debug 或 0..7） */
	priority: string | null;
	/** journal：默认时间窗口 */
	since: string | null;
};

// ---------- 安全校验（config 与 ssh 源共用） ----------

/** 日志路径白名单：绝对路径或 ~/ 开头，只含安全字符，且不允许 .. 段。 */
const SAFE_LOG_PATH = /^(?:~\/|\/)[A-Za-z0-9._/-]+$/;

export function isSafeLogPath(path: string): boolean {
	if (!SAFE_LOG_PATH.test(path)) return false;
	return !path.split("/").includes("..");
}

/** files 源的文件名 glob：只允许字母数字与 . _ - * ?，不允许路径分隔符。 */
export function isSafeLogPattern(pattern: string): boolean {
	return /^[A-Za-z0-9._*?-]+$/.test(pattern) && !pattern.includes("..") && !pattern.includes("/");
}

/** journal unit 名。 */
export function isSafeJournalUnit(unit: string): boolean {
	return /^[A-Za-z0-9@._:-]+$/.test(unit);
}

export const JOURNAL_PRIORITIES = [
	"emerg",
	"alert",
	"crit",
	"err",
	"warning",
	"notice",
	"info",
	"debug",
	"0",
	"1",
	"2",
	"3",
	"4",
	"5",
	"6",
	"7",
] as const;

/** journalctl --since 的相对时间：-30s / -30min / -2h / -1day。 */
export function isSafeJournalSince(since: string): boolean {
	return /^-\d+(s|min|m|hour|h|day|d)$/.test(since);
}

/**
 * grep 过滤模式会放进单引号里，因此只需拒绝单引号/换行/NUL。
 * 使用 `grep -F`（固定字符串），其余 shell 元字符不会生效。
 */
export function isSafeSearchPattern(pattern: string): boolean {
	if (pattern.length === 0 || pattern.length > 200) return false;
	return !pattern.includes("'") && !/[\r\n\0]/.test(pattern);
}

export const DEFAULT_MAX_TOTAL_LINES = 120;
export const DEFAULT_MAX_BYTES = 64 * 1024;
export const DEFAULT_FILES_MAX_FILES = 3;
export const DEFAULT_FILES_PATTERNS = ["*.log", "*.out"];
export const DEFAULT_FILES_MAX_DEPTH = 4;
export const MAX_LINES_PER_SOURCE = 200;

/** 把查询的 since（-30min）换算成 mmin 分钟数；无法识别返回 null。 */
export function sinceToMinutes(since: string): number | null {
	const match = since.match(/^-(\d+)(s|min|m|hour|h|day|d)$/);
	if (match === null) return null;
	const value = Number(match[1] ?? "0");
	const unit = match[2] ?? "min";
	if (unit === "s") return Math.max(1, Math.ceil(value / 60));
	if (unit === "min" || unit === "m") return Math.max(1, value);
	if (unit === "hour" || unit === "h") return Math.max(1, value * 60);
	return Math.max(1, value * 24 * 60);
}

// ---------- 合成日志源 ----------

/**
 * 合成日志源：预置一段"看起来像真的"的训练服务器日志。
 *
 * 里面的线索是刻意设计的——每 40 秒写一个 2.1GB 的 checkpoint 到 /data/runs/exp3，
 * 这样模型能据此给出"确认 /data/runs/exp3 的 checkpoint 占用、配置轮转"这类具体建议，
 * 而不是泛泛地说"磁盘满了要清理"。
 */
export class SyntheticLogSource implements LogSource {
	readonly name = "synthetic" as const;

	#lines: readonly string[];

	constructor(lines?: readonly string[]) {
		this.#lines =
			lines ?? [
				"2026-12-01T09:57:40Z [train.py pid=4242] step=11700 loss=0.423 lr=1.2e-4",
				"2026-12-01T09:58:12Z [train.py pid=4242] step=11800 loss=0.421 lr=1.2e-4",
				"2026-12-01T09:58:40Z [train.py pid=4242] saving checkpoint -> /data/runs/exp3/ckpt-11800.pt (2.1 GB)",
				"2026-12-01T09:59:15Z [train.py pid=4242] step=11900 loss=0.419 lr=1.2e-4",
				"2026-12-01T09:59:52Z [train.py pid=4242] saving checkpoint -> /data/runs/exp3/ckpt-11900.pt (2.1 GB)",
				"2026-12-01T10:00:30Z [kernel] Out of memory: Killed process 4411 (python) total-vm:48213456kB",
				"2026-12-01T10:00:31Z [sentry] disk usage on /data reached 96.0%",
			];
	}

	#descriptor(): LogDescriptor {
		return {
			name: "synthetic",
			kind: "synthetic",
			label: "预置训练日志（演示）",
			detail: `${this.#lines.length} 行`,
			path: null,
			size: null,
			mtime: null,
			readable: true,
		};
	}

	async list(query: { source?: string; pid?: number } = {}): Promise<LogDescriptor[]> {
		if (query.pid !== undefined) {
			return [
				{
					name: "synthetic",
					kind: "synthetic",
					label: "合成日志源不支持 pid 查询（仅 SSH 源支持）",
					detail: null,
					path: null,
					size: null,
					mtime: null,
					readable: false,
				},
			];
		}
		return [this.#descriptor()];
	}

	async tail(query: LogQuery = {}): Promise<LogResult> {
		if (query.pid !== undefined) {
			const text = "[empty] 合成日志源不支持 pid 查询（仅 SSH 源支持；用 ps 找到路径后按 source 读取）";
			return { text, sources: [], truncated: false, lines: 1 };
		}
		if (query.source !== undefined && query.source !== "" && query.source !== "synthetic") {
			const text = `[empty] 没有名为 "${query.source}" 的日志源（可用：synthetic）`;
			return { text, sources: [], truncated: false, lines: 1 };
		}
		const requested = Math.max(1, Math.min(MAX_LINES_PER_SOURCE, Math.trunc(query.lines ?? 40)));
		const sliced = this.#lines.slice(-requested);
		const pattern = query.pattern ?? "";
		const lines = pattern === "" ? sliced : sliced.filter((line) => line.toLowerCase().includes(pattern.toLowerCase()));
		return {
			text:
				lines.length === 0
					? pattern === ""
						? "日志为空。"
						: `[empty] 最近 ${sliced.length} 行里没有匹配 "${pattern}" 的日志`
					: lines.join("\n"),
			sources: [this.#descriptor()],
			truncated: requested < this.#lines.length,
			lines: lines.length,
		};
	}
}
