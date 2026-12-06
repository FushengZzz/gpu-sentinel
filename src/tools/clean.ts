// clean_disk 的清单规划与隔离执行（M5/P0）。
//
// 设计要点（见 docs/design.md §5.11）：
//   1. **审批绑定清单，而不是目录字符串**——人批准的是"这几个文件、共多少 GB"，
//      执行也只动这几个文件；目录只是意图的表达方式。
//   2. **扫描提议的路径而不是配置根**——模型说 /data/scratch/exp3 就只清 exp3，
//      不会因为它是 /data/scratch 的子目录而被放大到整个根。
//   3. **rename 到隔离区而不是 unlink**——同文件系统内是元数据操作，可人工移回；
//      真正的清除留给后续的 purge（P1）。
//   4. 只读扫描 + 执行前逐个重核身份（size/mtime/ino/dev），防审批后被替换（TOCTOU）。

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CleanDir } from "../config.js";

const DAY_MS = 86_400_000;

export const DEFAULT_KEEP_NEWEST = 1;
export const DEFAULT_MAX_FILES = 200;
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024 * 1024; // 64 GiB
/** 隔离区固定放在允许根下：保证 rename 不跨文件系统，且永远不会被下一次扫描当成待清理文件 */
export const QUARANTINE_DIR_NAME = ".sentry-trash";

export type CleanFile = {
	/** 绝对路径 */
	path: string;
	/** 相对于允许根的 posix 路径（隔离区里保持同样的相对结构） */
	relPath: string;
	size: number;
	mtimeMs: number;
	ino: number;
	dev: number;
};

export type CleanSkipped = {
	/** 未达到 minAgeDays */
	tooYoung: number;
	/** 被 include/exclude 过滤 */
	excluded: number;
	/** 符号链接/设备/目录等非普通文件 */
	nonRegular: number;
	/** 无权限读取 */
	unreadable: number;
	/** 超过 maxFiles/maxBytes，未纳入本次清单 */
	overLimit: number;
	/** 被 keepNewest 保护 */
	protectedNewest: number;
};

export type CleanPlan = {
	/** 模型/人提议的路径（目录或文件） */
	requested: string;
	/** true = 清单来自远端 SSH；本地执行器必须拒绝它（只能 dry-run） */
	remote?: boolean;
	/** 实际扫描的目录（目标是文件时为其所在目录） */
	scannedDir: string;
	/** 命中的配置根（隔离区与相对路径的基准） */
	allowedRoot: string;
	files: CleanFile[];
	totalBytes: number;
	/** 清单内容的稳定摘要：审批键绑定它；文件集合一变就要重新审批 */
	digest: string;
	quarantineDir: string;
	skipped: CleanSkipped;
	/** 远端扫描时的非致命错误（权限/消失的文件），进卡片提示 */
	scanErrors?: string[];
};

export type CleanPlanResult = { ok: true; plan: CleanPlan } | { ok: false; reason: string };

export type QuarantineResult = {
	ok: boolean;
	applied: boolean;
	detail: string;
	moved: number;
	bytes: number;
};

function emptySkipped(): CleanSkipped {
	return { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 };
}

/** child 是否等于 parent 或位于其下（按路径段，不是字符串前缀）。 */
export function isInside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

function escapeRegExpChar(ch: string): string {
	return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** 简化 glob：* 不跨目录、** 跨目录、? 单字符。 */
function globToRegExp(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i] ?? "";
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				out += ".*";
				i += 1;
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else {
			out += escapeRegExpChar(ch);
		}
	}
	return new RegExp(`${out}$`);
}

/**
 * 匹配 include/exclude。含 "/" 的 pattern 匹配相对路径，否则只匹配文件名
 * （这样 `ckpt-*.pt` 能命中任意子目录里的 checkpoint，不必写跨目录前缀）。
 */
export function matchesCleanPattern(relPath: string, pattern: string): boolean {
	const target = pattern.includes("/") ? relPath : relPath.slice(relPath.lastIndexOf("/") + 1);
	return globToRegExp(pattern).test(target);
}

function matchesAny(relPath: string, patterns: readonly string[]): boolean {
	return patterns.some((pattern) => matchesCleanPattern(relPath, pattern));
}

/** 清单摘要：允许根 + 排序后的 (相对路径, 大小, mtime, inode, dev)。 */
export function manifestDigest(allowedRoot: string, files: readonly CleanFile[]): string {
	const lines = files
		.map((file) => `${file.relPath}\0${file.size}\0${Math.trunc(file.mtimeMs)}\0${file.ino}\0${file.dev}`)
		.sort();
	return createHash("sha256").update(`${allowedRoot}\n${lines.join("\n")}`).digest("hex");
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit += 1;
	}
	return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** 审批卡片里的一行清单摘要：只放前几个文件名，完整清单在审批页。 */
export function manifestSummary(plan: CleanPlan, max = 5): string {
	const names = plan.files.slice(0, max).map((file) => file.relPath).join("、");
	const more = plan.files.length > max ? `…另有 ${plan.files.length - max} 个` : "";
	return `${names || "无文件"}${more}（共 ${plan.files.length} 个 / ${formatBytes(plan.totalBytes)}）`;
}

/** 卡片/日志用的清单摘要（前 max 条 + 合计 + 隔离区）。 */
export function manifestLines(plan: CleanPlan, max = 12): string[] {
	const lines = plan.files
		.slice(0, max)
		.map((file) => `  · ${file.relPath}  ${formatBytes(file.size)}  ${new Date(file.mtimeMs).toISOString()}`);
	if (plan.files.length > max) lines.push(`  · …另有 ${plan.files.length - max} 个文件`);
	lines.push(`合计 ${plan.files.length} 个文件 / ${formatBytes(plan.totalBytes)}`);
	lines.push(`隔离到 ${plan.quarantineDir}（同文件系统 rename，可人工移回）`);
	const skipped = plan.skipped;
	const notes: string[] = [];
	if (skipped.protectedNewest > 0) notes.push(`保留最新 ${skipped.protectedNewest} 个`);
	if (skipped.tooYoung > 0) notes.push(`未到期 ${skipped.tooYoung} 个`);
	if (skipped.overLimit > 0) notes.push(`超出单次上限 ${skipped.overLimit} 个`);
	if (notes.length > 0) lines.push(`（${notes.join("；")}）`);
	for (const error of plan.scanErrors?.slice(0, 2) ?? []) lines.push(`（扫描警告：${error}）`);
	return lines;
}

type RawFile = { path: string; stat: Stats };

async function readdirSafe(dir: string, skipped: CleanSkipped): Promise<RawFile[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		skipped.unreadable += 1;
		return [];
	}
	const files: RawFile[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isSymbolicLink()) {
			skipped.nonRegular += 1;
			continue;
		}
		if (entry.isDirectory()) {
			// 隔离区自身永远不参与扫描（否则会把隔离的文件再清一次）
			if (entry.name === QUARANTINE_DIR_NAME) continue;
			files.push(...(await readdirSafe(full, skipped)));
			continue;
		}
		if (!entry.isFile()) {
			skipped.nonRegular += 1;
			continue;
		}
		try {
			files.push({ path: full, stat: await fs.lstat(full) });
		} catch {
			skipped.unreadable += 1;
		}
	}
	return files;
}

/**
 * 生成清理清单（只读）。
 *
 * 关键行为：**扫描 requested 指向的路径**，而不是配置根。模型提议
 * `/data/scratch/exp3` 时，清单只包含 exp3 下的文件；配置根仅用于范围校验、
 * 相对路径和隔离区位置。
 */
export interface BuildCleanPlanInput {
	requested: string;
	scannedDir: string;
	allowedRoot: string;
	/** 所有普通文件（已带相对根的 posix relPath）；过滤在这里统一做 */
	files: readonly CleanFile[];
	policy: CleanDir;
	now: number;
	isDirectory: boolean;
	/** 走文件系统时已统计的 nonRegular/unreadable */
	skipped?: Partial<CleanSkipped>;
	remote?: boolean;
	scanErrors?: string[];
	/** 隔离区路径拼接（本地用 path.join，远端用 posix.join） */
	joinQuarantine?: (allowedRoot: string, digest: string) => string;
}

/**
 * 纯规划：include/exclude → keepNewest（按 relPath 的父目录分组）→ 年龄 → 上限 → digest。
 * 本地 planClean 与远端 SshCleanPlanner 共用，保证"同样的文件集合得到同样的清单/摘要"。
 */
export function buildCleanPlan(input: BuildCleanPlanInput): CleanPlan {
	const skipped: CleanSkipped = { ...emptySkipped(), ...input.skipped };
	const include = input.policy.include ?? [];
	const exclude = input.policy.exclude ?? [];
	const minAgeMs = Math.max(0, input.policy.minAgeDays) * DAY_MS;

	const managed: CleanFile[] = [];
	for (const file of input.files) {
		if (exclude.length > 0 && matchesAny(file.relPath, exclude)) {
			skipped.excluded += 1;
			continue;
		}
		if (include.length > 0 && !matchesAny(file.relPath, include)) {
			skipped.excluded += 1;
			continue;
		}
		managed.push(file);
	}

	// keepNewest：按 relPath 的父目录分组，保留最新的 N 个（保护"最后一个 checkpoint"）。
	// 目标是单个文件时不适用——人/模型已经明确点名，只受 include/exclude/年龄约束。
	const protectedPaths = new Set<string>();
	if (input.isDirectory) {
		const keepNewest = Math.max(0, input.policy.keepNewest ?? DEFAULT_KEEP_NEWEST);
		if (keepNewest > 0) {
			const byDir = new Map<string, CleanFile[]>();
			for (const file of managed) {
				const slash = file.relPath.lastIndexOf("/");
				const parent = slash === -1 ? "" : file.relPath.slice(0, slash);
				const list = byDir.get(parent);
				if (list === undefined) byDir.set(parent, [file]);
				else list.push(file);
			}
			for (const list of byDir.values()) {
				list.sort((a, b) => b.mtimeMs - a.mtimeMs);
				for (const file of list.slice(0, keepNewest)) protectedPaths.add(file.path);
			}
			skipped.protectedNewest = protectedPaths.size;
		}
	}

	const remaining: CleanFile[] = [];
	for (const file of managed) {
		if (protectedPaths.has(file.path)) continue;
		if (input.now - file.mtimeMs < minAgeMs) {
			skipped.tooYoung += 1;
			continue;
		}
		remaining.push(file);
	}

	const maxFiles = Math.max(1, input.policy.maxFiles ?? DEFAULT_MAX_FILES);
	const maxBytes = Math.max(0, input.policy.maxBytes ?? DEFAULT_MAX_BYTES);
	remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
	const files: CleanFile[] = [];
	let totalBytes = 0;
	for (const file of remaining) {
		if (files.length >= maxFiles || totalBytes + file.size > maxBytes) {
			skipped.overLimit += 1;
			continue;
		}
		files.push(file);
		totalBytes += file.size;
	}

	const digest = manifestDigest(input.allowedRoot, files);
	const quarantineDir = input.joinQuarantine
		? input.joinQuarantine(input.allowedRoot, digest)
		: join(input.allowedRoot, QUARANTINE_DIR_NAME, digest.slice(0, 16));
	return {
		requested: input.requested,
		remote: input.remote === true ? true : undefined,
		scannedDir: input.scannedDir,
		allowedRoot: input.allowedRoot,
		files,
		totalBytes,
		digest,
		quarantineDir,
		skipped,
		scanErrors: input.scanErrors,
	};
}

export async function planClean(requested: string, policy: CleanDir, now = Date.now()): Promise<CleanPlanResult> {
	const trimmed = requested.trim();
	if (trimmed === "") return { ok: false, reason: "缺少清理目标路径" };

	const allowedRoot = resolve(policy.path);
	let rootReal: string;
	try {
		rootReal = await fs.realpath(allowedRoot);
	} catch {
		return { ok: false, reason: `配置的清理根目录不存在：${allowedRoot}` };
	}

	const target = resolve(trimmed);
	if (!isInside(target, allowedRoot)) {
		return { ok: false, reason: `目标 ${target} 不在允许的清理根 ${allowedRoot} 下` };
	}
	let targetStat: Stats;
	try {
		targetStat = await fs.lstat(target);
	} catch {
		return { ok: false, reason: `目标不存在或不可访问：${target}` };
	}
	if (targetStat.isSymbolicLink()) {
		return { ok: false, reason: "不接受符号链接目标：请指向真实文件或目录" };
	}
	let targetReal: string;
	try {
		targetReal = await fs.realpath(target);
	} catch {
		return { ok: false, reason: `无法解析目标的真实路径：${target}` };
	}
	if (!isInside(targetReal, rootReal)) {
		return { ok: false, reason: `目标的真实路径落在允许根之外：${targetReal}` };
	}
	if (!targetStat.isFile() && !targetStat.isDirectory()) {
		return { ok: false, reason: `目标既不是普通文件也不是目录：${target}` };
	}

	const skipped = emptySkipped();
	const raw: RawFile[] =
		targetStat.isFile() ? [{ path: targetReal, stat: targetStat }] : await readdirSafe(targetReal, skipped);

	const files: CleanFile[] = [];
	for (const file of raw) {
		if (!file.stat.isFile()) {
			skipped.nonRegular += 1;
			continue;
		}
		files.push({
			path: file.path,
			relPath: toPosix(relative(rootReal, file.path)),
			size: file.stat.size,
			mtimeMs: file.stat.mtimeMs,
			ino: file.stat.ino,
			dev: file.stat.dev,
		});
	}

	const plan = buildCleanPlan({
		requested: targetReal,
		scannedDir: targetStat.isDirectory() ? targetReal : dirname(targetReal),
		allowedRoot: rootReal,
		files,
		policy,
		now,
		isDirectory: targetStat.isDirectory(),
		skipped,
	});
	return { ok: true, plan };
}

function isEnoent(cause: unknown): boolean {
	return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "ENOENT";
}

/**
 * 执行隔离：先整体重核身份，再逐个 rename 到隔离区。
 *
 * 幂等性：源文件已不存在（上次崩溃前已移走）→ 跳过；隔离区已有同 inode 的文件 → 跳过。
 * 任何一个文件身份变化（size/mtime/ino/dev）→ 整体拒绝，要求重新审批。
 * 部分 rename 失败时返回已移动数量，重试会跳过已移动的文件。
 */
export async function quarantine(plan: CleanPlan, reason: string | null = null): Promise<QuarantineResult> {
	if (plan.files.length === 0) return { ok: false, applied: false, detail: "清理清单为空", moved: 0, bytes: 0 };

	const missing = new Set<string>();
	for (const file of plan.files) {
		let stat: Stats;
		try {
			stat = await fs.lstat(file.path);
		} catch (cause) {
			if (isEnoent(cause)) {
				missing.add(file.path);
				continue;
			}
			return { ok: false, applied: false, detail: `无法读取 ${file.path}：${String(cause)}`, moved: 0, bytes: 0 };
		}
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return { ok: false, applied: false, detail: `目标已不是普通文件：${file.path}`, moved: 0, bytes: 0 };
		}
		if (
			stat.size !== file.size ||
			Math.trunc(stat.mtimeMs) !== Math.trunc(file.mtimeMs) ||
			stat.ino !== file.ino ||
			stat.dev !== file.dev
		) {
			return { ok: false, applied: false, detail: `目标已变化，需重新审批：${file.path}`, moved: 0, bytes: 0 };
		}
	}

	const present = plan.files.filter((file) => !missing.has(file.path));
	await fs.mkdir(plan.quarantineDir, { recursive: true });

	let moved = 0;
	let bytes = 0;
	for (const file of present) {
		const destination = join(plan.quarantineDir, ...file.relPath.split("/"));
		await fs.mkdir(dirname(destination), { recursive: true });
		try {
			const existing = await fs.lstat(destination);
			// 同 inode = 上次已经移到这里（崩溃重试），跳过
			if (existing.ino === file.ino && existing.dev === file.dev) continue;
			return {
				ok: false,
				applied: moved > 0,
				detail: `隔离区已存在同名但不同 inode 的文件：${destination}`,
				moved,
				bytes,
			};
		} catch (cause) {
			if (!isEnoent(cause)) {
				return { ok: false, applied: moved > 0, detail: `无法检查隔离区：${destination}`, moved, bytes };
			}
		}
		try {
			await fs.rename(file.path, destination);
		} catch (cause) {
			return {
				ok: false,
				applied: moved > 0,
				detail: `隔离失败：${file.path}（${cause instanceof Error ? cause.message : String(cause)}）；已隔离 ${moved} 个`,
				moved,
				bytes,
			};
		}
		moved += 1;
		bytes += file.size;
	}

	// 留一份清单在隔离区：人恢复时知道原路径、大小与时间。
	const manifestPath = join(plan.quarantineDir, "manifest.json");
	try {
		await fs.writeFile(
			manifestPath,
			JSON.stringify(
				{
					requested: plan.requested,
					allowedRoot: plan.allowedRoot,
					createdAt: Date.now(),
					reason,
					totalBytes: plan.totalBytes,
					files: plan.files.map((file) => ({ path: file.path, size: file.size, mtimeMs: file.mtimeMs })),
					alreadyMoved: [...missing],
				},
				null,
				2,
			),
			"utf8",
		);
	} catch {
		// 清单写不进去不影响隔离本身；detail 里会给出隔离目录
	}

	const already = missing.size > 0 ? `（其中 ${missing.size} 个此前已移入/已不存在）` : "";
	return {
		ok: true,
		applied: moved > 0 || missing.size > 0,
		detail: `已隔离 ${moved} 个文件 / ${formatBytes(bytes)} 到 ${plan.quarantineDir}${already}`,
		moved,
		bytes,
	};
}
