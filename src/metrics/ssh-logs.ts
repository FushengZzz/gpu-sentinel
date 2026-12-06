// SSH 日志源（真实服务器，P0 多源版）。
//
// 与 SyntheticLogSource 实现同一个 LogSource 接口，切换 metrics.source=ssh 后
// 诊断子代理的 read_logs 读到的就是服务器上的真实日志。
//
// P0 能力：
//   · 配置里声明多个命名源：files（按根目录/glob 找最新文件）或 journal（-k / -u）；
//   · read_logs 可按 source 选择、按 lines/since 限制；
//   · list 只读发现最近文件；tail 输出带来源/状态/截断标记；
//   · 跨源有总行数/总字节预算，避免一次读爆上下文。
//
// 安全约束：
//   1. 只执行 `find` / `tail` / `journalctl` 三类只读命令，模板硬编码；
//   2. 路径、glob、unit、since 全部经过白名单校验；
//   3. 本地 execFile 不经过 shell；远端命令中的路径只含安全字符。

import type { CommandRunner, CommandResult, SshOptions } from "./ssh.js";
import { SshCommandRunner } from "./ssh.js";
import {
	DEFAULT_FILES_MAX_DEPTH,
	DEFAULT_FILES_MAX_FILES,
	DEFAULT_FILES_PATTERNS,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_TOTAL_LINES,
	JOURNAL_PRIORITIES,
	MAX_LINES_PER_SOURCE,
	isSafeJournalSince,
	isSafeJournalUnit,
	isSafeLogPath,
	isSafeLogPattern,
	isSafeSearchPattern,
	sinceToMinutes,
	type LogDescriptor,
	type LogQuery,
	type LogResult,
	type LogSource,
	type LogSourceConfig,
} from "./logs.js";

export interface SshLogOptions extends SshOptions {
	/** 命名源；为空时使用下面的 legacy 字段 */
	sources?: readonly LogSourceConfig[];
	/** 旧配置：等价于一个 files 源 */
	paths?: readonly string[];
	includeKernelLog?: boolean;
	maxTotalLines?: number;
	maxBytes?: number;
}

type DiscoveredFile = { path: string; size: number; mtime: number };

type Discovery = {
	files: DiscoveredFile[];
	descriptors: LogDescriptor[];
	errors: string[];
};

function cleanLines(stdout: string): string[] {
	const lines = stdout.split(/\r?\n/);
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** 去掉我们自己的 `=== path ===` 标题后的内容行数（用于判断 grep 是否命中）。 */
function bodyLineCount(lines: readonly string[]): number {
	return lines.filter((line) => !line.startsWith("=== ")).length;
}

function formatSize(bytes: number | null): string {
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

/** 构造"找最新日志文件"的命令（只读）。导出便于单测。 */
export function buildFindCommand(source: LogSourceConfig, sinceMinutes: number): string | null {
	const roots = source.roots.filter(isSafeLogPath);
	if (roots.length === 0) return null;
	const patterns = (source.patterns.length > 0 ? source.patterns : DEFAULT_FILES_PATTERNS).filter(isSafeLogPattern);
	if (patterns.length === 0) return null;
	const nameExpr = patterns.map((pattern) => `-name '${pattern}'`).join(" -o ");
	const age = sinceMinutes > 0 ? ` -mmin -${sinceMinutes}` : "";
	const maxDepth = Math.max(1, Math.min(10, source.maxDepth || DEFAULT_FILES_MAX_DEPTH));
	const maxFiles = Math.max(1, Math.min(100, source.maxFiles || DEFAULT_FILES_MAX_FILES));
	// -H：只跟随命令行上的符号链接（课程机的 ~/data 就是指向 /mnt/data/... 的软链），
	// 子树内部的符号链接仍不跟随，避免越界扫描。
	return (
		`find -H ${roots.join(" ")} -maxdepth ${maxDepth} -type f \\( ${nameExpr} \\)${age} ` +
		`-printf '%T@\\t%s\\t%p\\n' 2>&1 | sort -nr | head -${maxFiles}`
	);
}

/** 构造"tail 多个文件"的命令；每个文件前打印来源标题。导出便于单测。 */
export function buildTailFilesCommand(
	paths: readonly string[],
	linesPerFile: number,
	pattern?: string | null,
): string {
	const filter =
		pattern !== undefined && pattern !== null && pattern !== "" && isSafeSearchPattern(pattern)
			? ` | grep -i -F -- '${pattern}' || true`
			: "";
	const chunks = paths
		.filter(isSafeLogPath)
		.map((path) => `printf '=== ${path} ===\\n'; tail -n ${linesPerFile} -- ${path} 2>&1${filter}`);
	return `${chunks.join("; ")}; true`;
}

/** /proc/<pid>/fd 的打开文件（ls -l 形式，能同时暴露权限错误）。 */
export function buildPidFilesCommand(pid: number): string {
	return `ls -l /proc/${pid}/fd/ 2>&1`;
}

/** 构造 journalctl 命令。导出便于单测。 */
export function buildJournalCommand(
	source: LogSourceConfig,
	lines: number,
	since: string | null,
	priorityOverride?: string | null,
	pattern?: string | null,
): string | null {
	const parts = ["journalctl"];
	if (source.kernel) {
		parts.push("-k");
	} else if (source.unit !== null && isSafeJournalUnit(source.unit)) {
		parts.push("-u", source.unit);
	} else {
		return null;
	}
	const priority =
		priorityOverride !== undefined && priorityOverride !== null && priorityOverride !== ""
			? priorityOverride
			: source.priority;
	if (priority !== null && priority !== "" && (JOURNAL_PRIORITIES as readonly string[]).includes(priority)) {
		parts.push("-p", priority);
	}
	if (since !== null && since !== "" && isSafeJournalSince(since)) parts.push("--since", `'${since}'`);
	// -q：抑制 "no entries"/权限提示这类非日志行，让空结果能走 [empty] 分支
	parts.push("-q", "-n", String(lines), "-o", "short-iso");
	const filter =
		pattern !== undefined && pattern !== null && pattern !== "" && isSafeSearchPattern(pattern)
			? ` | grep -i -F -- '${pattern}' || true`
			: "";
	return `${parts.join(" ")} 2>&1${filter}`;
}

/** 按 pid 查 journal：journalctl _PID=<pid>。导出便于单测。 */
export function buildJournalPidCommand(
	pid: number,
	lines: number,
	since: string | null,
	priority: string | null,
	pattern: string | null,
): string {
	const parts = ["journalctl", `_PID=${pid}`];
	if (priority !== null && priority !== "" && (JOURNAL_PRIORITIES as readonly string[]).includes(priority)) {
		parts.push("-p", priority);
	}
	if (since !== null && since !== "" && isSafeJournalSince(since)) parts.push("--since", `'${since}'`);
	parts.push("-q", "-n", String(lines), "-o", "short-iso");
	const filter =
		pattern !== null && pattern !== "" && isSafeSearchPattern(pattern)
			? ` | grep -i -F -- '${pattern}' || true`
			: "";
	return `${parts.join(" ")} 2>&1${filter}`;
}

const MAX_PID_FILES = 5;

function isLogLikePath(path: string): boolean {
	if (!isSafeLogPath(path)) return false;
	if (/(?:^|\/)logs?\//i.test(path)) return true;
	return /\.(log|out|err|txt|jsonl|csv)(\.\d+)?$/i.test(path);
}

/** 解析 `ls -l /proc/<pid>/fd/` 的输出：`... -> /path/to/file`。 */
export function parsePidFiles(stdout: string): { files: string[]; errors: string[] } {
	const files: string[] = [];
	const errors: string[] = [];
	for (const line of cleanLines(stdout)) {
		const index = line.indexOf(" -> ");
		if (index === -1) {
			if (/permission denied|no such file|not found/i.test(line)) errors.push(line.slice(0, 300));
			continue;
		}
		let target = line.slice(index + 4).trim();
		target = target.replace(/ \(deleted\)$/, "");
		if (!target.startsWith("/")) continue; // pipe:/socket:/anon_inode:
		if (isLogLikePath(target)) files.push(target);
	}
	return { files: [...new Set(files)], errors };
}

function journalDescriptor(source: LogSourceConfig, since: string | null): LogDescriptor {
	const selector = source.kernel ? "journalctl -k" : `journalctl -u ${source.unit ?? "?"}`;
	const detail = [source.priority === null ? null : `priority=${source.priority}`, since === null ? null : `since ${since}`]
		.filter((part): part is string => part !== null)
		.join(", ");
	return {
		name: source.name,
		kind: "journal",
		label: selector,
		detail: detail === "" ? null : detail,
		path: null,
		size: null,
		mtime: null,
		readable: true,
	};
}

function filesLabel(source: LogSourceConfig): string {
	if (source.roots.length > 0 && source.paths.length > 0) {
		return `${source.roots.join(", ")} + ${source.paths.length} 个显式文件`;
	}
	if (source.roots.length > 0) return source.roots.join(", ");
	return source.paths.join(", ");
}

function parseFindOutput(stdout: string): { files: DiscoveredFile[]; errors: string[] } {
	const files: DiscoveredFile[] = [];
	const errors: string[] = [];
	for (const line of cleanLines(stdout)) {
		const match = line.match(/^(\d+(?:\.\d+)?)\t(\d+)\t(.+)$/);
		if (match === null) {
			errors.push(line.slice(0, 300));
			continue;
		}
		const mtime = Number(match[1]) * 1000;
		const size = Number(match[2]);
		const path = match[3] ?? "";
		if (!isSafeLogPath(path)) {
			errors.push(`忽略不安全路径：${path.slice(0, 200)}`);
			continue;
		}
		files.push({ path, size, mtime });
	}
	return { files, errors };
}

export class SshLogSource implements LogSource {
	readonly name: "ssh" | "local";

	#runner: CommandRunner;
	#sources: readonly LogSourceConfig[];
	#maxTotalLines: number;
	#maxBytes: number;

	constructor(options: SshLogOptions) {
		this.name = options.name ?? "ssh";
		this.#runner = options.runner ?? new SshCommandRunner(options);
		this.#sources = options.sources !== undefined && options.sources.length > 0
			? options.sources
			: SshLogSource.#legacySources(options);
		this.#maxTotalLines = Math.max(1, Math.min(1000, options.maxTotalLines ?? DEFAULT_MAX_TOTAL_LINES));
		this.#maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
	}

	/** 兼容旧配置：metrics.ssh.logPaths + includeKernelLog。 */
	static #legacySources(options: SshLogOptions): LogSourceConfig[] {
		const sources: LogSourceConfig[] = [];
		const paths = (options.paths ?? []).filter(isSafeLogPath);
		if (paths.length > 0) {
			sources.push({
				name: "files",
				kind: "files",
				roots: [],
				paths,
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
		if (options.includeKernelLog !== false) {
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

	#select(source: string | undefined): readonly LogSourceConfig[] {
		if (source === undefined || source === "") return this.#sources;
		return this.#sources.filter((candidate) => candidate.name === source);
	}

	async list(query: { source?: string; pid?: number } = {}): Promise<LogDescriptor[]> {
		if (query.pid !== undefined) return await this.#listPid(query.pid);
		const selected = this.#select(query.source);
		const out: LogDescriptor[] = [];
		for (const source of selected) {
			if (source.kind === "journal") {
				out.push(journalDescriptor(source, source.since));
				continue;
			}
			const discovery = await this.#discover(source, source.maxAgeMinutes);
			if (discovery.files.length === 0) {
				out.push({
					name: source.name,
					kind: "files",
					label: filesLabel(source),
					detail: discovery.errors[0] ?? "没有匹配的文件",
					path: null,
					size: null,
					mtime: null,
					readable: false,
				});
			} else {
				out.push(...discovery.descriptors);
			}
		}
		return out;
	}

	async tail(query: LogQuery = {}): Promise<LogResult> {
		if (query.pid !== undefined) return await this.#tailPid(query);
		const selected = this.#select(query.source);
		if (selected.length === 0) {
			const text = `[empty] 没有名为 "${query.source ?? ""}" 的日志源（可用：${this.#sources.map((s) => s.name).join(", ") || "无"}）`;
			return { text, sources: [], truncated: false, lines: 1 };
		}

		const requested = Math.max(1, Math.min(this.#maxTotalLines, Math.min(MAX_LINES_PER_SOURCE, Math.trunc(query.lines ?? 40))));
		const perSource = Math.max(5, Math.floor(requested / selected.length));
		const chunks: string[] = [];
		const descriptors: LogDescriptor[] = [];
		let totalLines = 0;
		let truncated = false;

		if (query.since !== undefined && query.since !== "" && !isSafeJournalSince(query.since)) {
			chunks.push(`[warn] since="${query.since}" 无法识别，已忽略（示例：-30min）`);
		}
		const pattern =
			query.pattern !== undefined && query.pattern !== "" && isSafeSearchPattern(query.pattern)
				? query.pattern
				: null;
		if (query.pattern !== undefined && query.pattern !== "" && pattern === null) {
			chunks.push(`[warn] pattern 含非法字符或过长，已忽略（不允许单引号/换行）`);
		}
		const priority =
			query.priority !== undefined && (JOURNAL_PRIORITIES as readonly string[]).includes(query.priority)
				? query.priority
				: null;
		if (query.priority !== undefined && query.priority !== "" && priority === null) {
			chunks.push(`[warn] priority="${query.priority}" 非法，已忽略`);
		}

		for (const source of selected) {
			if (source.kind === "journal") {
				const since = query.since !== undefined && isSafeJournalSince(query.since) ? query.since : source.since;
				const command = buildJournalCommand(source, perSource, since, priority, pattern);
				descriptors.push(journalDescriptor(source, since));
				chunks.push(`=== [${source.name}] ${source.kernel ? "journalctl -k" : `journalctl -u ${source.unit ?? "?"}`} ===`);
				if (command === null) {
					chunks.push("[error] journal 源缺少 kernel 或合法 unit");
					continue;
				}
				const run = await this.#runner.run(command);
				const lines = cleanLines(run.stdout);
				if (lines.length === 0) {
					chunks.push(
						pattern === null
							? `[empty] ${run.stderr.trim() || "没有日志"}`
							: `[empty] 没有匹配 "${pattern}" 的日志`,
					);
				} else {
					chunks.push(...lines);
					totalLines += lines.length;
				}
				if (run.code !== 0 && run.stderr.trim() !== "") {
					chunks.push(`[error] exit ${run.code}: ${run.stderr.trim().slice(0, 300)}`);
				}
				continue;
			}

			const sinceMinutes =
				query.since !== undefined && isSafeJournalSince(query.since)
					? sinceToMinutes(query.since) ?? source.maxAgeMinutes
					: source.maxAgeMinutes;
			const discovery = await this.#discover(source, sinceMinutes);
			descriptors.push(...discovery.descriptors);
			chunks.push(`=== [${source.name}] files ${filesLabel(source)}${sinceMinutes > 0 ? `（近 ${sinceMinutes} 分钟）` : ""} ===`);
			for (const error of discovery.errors.slice(0, 3)) chunks.push(`[error] ${error}`);
			if (discovery.files.length === 0) {
				chunks.push("[empty] 没有匹配的日志文件");
				continue;
			}
			const perFile = Math.max(5, Math.floor(perSource / discovery.files.length));
			if (perFile * discovery.files.length < perSource) truncated = true;
			const command = buildTailFilesCommand(
				discovery.files.map((file) => file.path),
				perFile,
				pattern,
			);
			const run = await this.#runner.run(command);
			const lines = cleanLines(run.stdout);
			chunks.push(...lines);
			totalLines += lines.length;
			if (pattern !== null && bodyLineCount(lines) === 0) {
				chunks.push(`[empty] 没有匹配 "${pattern}" 的日志行`);
			}
			if (run.code !== 0 && run.stderr.trim() !== "") {
				chunks.push(`[error] exit ${run.code}: ${run.stderr.trim().slice(0, 300)}`);
			}
		}

		let text = chunks.join("\n");
		if (Buffer.byteLength(text, "utf8") > this.#maxBytes) {
			text = `${text.slice(0, this.#maxBytes)}\n[truncated] 输出超过 ${formatSize(this.#maxBytes)} 上限`;
			truncated = true;
		}
		if (totalLines > requested) truncated = true;
		return { text, sources: descriptors, truncated, lines: totalLines };
	}

	async #discoverPid(pid: number): Promise<{ files: string[]; errors: string[] }> {
		const run = await this.#runner.run(buildPidFilesCommand(pid));
		const parsed = parsePidFiles(run.stdout);
		const errors = [...parsed.errors];
		if (run.code !== 0 && run.stderr.trim() !== "" && errors.length === 0) {
			errors.push(run.stderr.trim().slice(0, 300));
		}
		return { files: parsed.files.slice(0, MAX_PID_FILES), errors };
	}

	async #listPid(pid: number): Promise<LogDescriptor[]> {
		if (!Number.isInteger(pid) || pid <= 0) {
			return [
				{
					name: `pid:${pid}`,
					kind: "pid",
					label: `非法 pid：${pid}`,
					detail: null,
					path: null,
					size: null,
					mtime: null,
					readable: false,
				},
			];
		}
		const discovery = await this.#discoverPid(pid);
		const out: LogDescriptor[] = discovery.files.map((path) => ({
			name: `pid:${pid}`,
			kind: "pid",
			label: path,
			detail: "进程打开的文件",
			path,
			size: null,
			mtime: null,
			readable: true,
		}));
		out.push({
			name: `pid:${pid}`,
			kind: "journal",
			label: `journalctl _PID=${pid}`,
			detail: null,
			path: null,
			size: null,
			mtime: null,
			readable: true,
		});
		if (discovery.files.length === 0) {
			out.push({
				name: `pid:${pid}`,
				kind: "pid",
				label: `/proc/${pid}/fd`,
				detail: discovery.errors[0] ?? "没有可读的日志文件",
				path: null,
				size: null,
				mtime: null,
				readable: false,
			});
		}
		return out;
	}

	async #tailPid(query: LogQuery): Promise<LogResult> {
		const pid = query.pid ?? 0;
		if (!Number.isInteger(pid) || pid <= 0) {
			return { text: `[error] pid 非法：${String(query.pid)}`, sources: [], truncated: false, lines: 1 };
		}
		const requested = Math.max(
			1,
			Math.min(this.#maxTotalLines, Math.min(MAX_LINES_PER_SOURCE, Math.trunc(query.lines ?? 40))),
		);
		const chunks: string[] = [];
		const descriptors: LogDescriptor[] = [];
		let totalLines = 0;
		let truncated = false;

		if (query.since !== undefined && query.since !== "" && !isSafeJournalSince(query.since)) {
			chunks.push(`[warn] since="${query.since}" 无法识别，已忽略（示例：-30min）`);
		}
		const since = query.since !== undefined && isSafeJournalSince(query.since) ? query.since : null;
		const pattern =
			query.pattern !== undefined && query.pattern !== "" && isSafeSearchPattern(query.pattern)
				? query.pattern
				: null;
		if (query.pattern !== undefined && query.pattern !== "" && pattern === null) {
			chunks.push(`[warn] pattern 含非法字符或过长，已忽略（不允许单引号/换行）`);
		}
		const priority =
			query.priority !== undefined && (JOURNAL_PRIORITIES as readonly string[]).includes(query.priority)
				? query.priority
				: null;
		if (query.priority !== undefined && query.priority !== "" && priority === null) {
			chunks.push(`[warn] priority="${query.priority}" 非法，已忽略`);
		}

		const discovery = await this.#discoverPid(pid);
		chunks.push(`=== [pid:${pid}] /proc/${pid}/fd ===`);
		for (const error of discovery.errors.slice(0, 3)) chunks.push(`[error] ${error}`);
		if (discovery.files.length === 0) {
			chunks.push("[empty] 没有可读的日志文件（可能进程已退出、权限不足或未打开普通日志）");
		} else {
			for (const path of discovery.files) {
				descriptors.push({
					name: `pid:${pid}`,
					kind: "pid",
					label: path,
					detail: "进程打开的文件",
					path,
					size: null,
					mtime: null,
					readable: true,
				});
			}
			const fileBudget = Math.max(5, Math.floor(requested / 2));
			const perFile = Math.max(5, Math.floor(fileBudget / discovery.files.length));
			const command = buildTailFilesCommand(discovery.files, perFile, pattern);
			const run = await this.#runner.run(command);
			const lines = cleanLines(run.stdout);
			chunks.push(...lines);
			totalLines += lines.length;
			if (pattern !== null && bodyLineCount(lines) === 0) {
				chunks.push(`[empty] 没有匹配 "${pattern}" 的日志行`);
			}
		}

		const journalLines = Math.max(5, Math.floor(requested / 2));
		const journalCommand = buildJournalPidCommand(pid, journalLines, since, priority, pattern);
		chunks.push(`=== [pid:${pid}] journalctl _PID=${pid} ===`);
		descriptors.push({
			name: `pid:${pid}`,
			kind: "journal",
			label: `journalctl _PID=${pid}`,
			detail: [priority === null ? null : `priority=${priority}`, since === null ? null : `since ${since}`]
				.filter((part): part is string => part !== null)
				.join(", ") || null,
			path: null,
			size: null,
			mtime: null,
			readable: true,
		});
		const journalRun = await this.#runner.run(journalCommand);
		const journalBody = cleanLines(journalRun.stdout);
		if (journalBody.length === 0) {
			chunks.push(
				pattern === null
					? `[empty] ${journalRun.stderr.trim() || "journal 没有该 pid 的日志"}`
					: `[empty] journal 没有匹配 "${pattern}" 的日志`,
			);
		} else {
			chunks.push(...journalBody);
			totalLines += journalBody.length;
		}

		let text = chunks.join("\n");
		if (Buffer.byteLength(text, "utf8") > this.#maxBytes) {
			text = `${text.slice(0, this.#maxBytes)}\n[truncated] 输出超过 ${formatSize(this.#maxBytes)} 上限`;
			truncated = true;
		}
		if (totalLines > requested) truncated = true;
		return { text, sources: descriptors, truncated, lines: totalLines };
	}

	async #discover(source: LogSourceConfig, sinceMinutes: number): Promise<Discovery> {
		const descriptors: LogDescriptor[] = [];
		const errors: string[] = [];
		const files: DiscoveredFile[] = [];

		// 显式文件：直接进入候选（仍然受 maxFiles 限制）
		for (const path of source.paths.filter(isSafeLogPath).slice(0, Math.max(1, source.maxFiles))) {
			files.push({ path, size: 0, mtime: 0 });
			descriptors.push({
				name: source.name,
				kind: "files",
				label: path,
				detail: "配置的显式文件",
				path,
				size: null,
				mtime: null,
				readable: true,
			});
		}

		const command = buildFindCommand(source, sinceMinutes);
		if (command !== null) {
			const run: CommandResult = await this.#runner.run(command);
			const parsed = parseFindOutput(run.stdout);
			errors.push(...parsed.errors);
			for (const file of parsed.files) {
				files.push(file);
				descriptors.push({
					name: source.name,
					kind: "files",
					label: file.path,
					detail: null,
					path: file.path,
					size: file.size,
					mtime: file.mtime,
					readable: true,
				});
			}
			if (run.code !== 0 && run.stderr.trim() !== "" && parsed.errors.length === 0) {
				errors.push(run.stderr.trim().slice(0, 300));
			}
		}

		// 同一路径可能在 roots 与 paths 中重复
		const seen = new Set<string>();
		const uniqueFiles = files.filter((file) => {
			if (seen.has(file.path)) return false;
			seen.add(file.path);
			return true;
		});
		return {
			files: uniqueFiles.slice(0, Math.max(1, source.maxFiles)),
			descriptors: descriptors.slice(0, Math.max(1, source.maxFiles)),
			errors,
		};
	}
}
