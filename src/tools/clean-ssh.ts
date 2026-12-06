// clean_disk 的远端清单规划（SSH）。
//
// 与本地 planClean 的区别：文件枚举来自远端只读命令（realpath / test / find），
// 过滤、keepNewest、上限、digest 仍复用 clean.ts 的纯函数，保证"同样的文件集合
// 得到同样的清单与审批摘要"。
//
// 只做规划：生成的 CleanPlan 带 remote: true。执行仍由 dry-run 模拟；
// 若配置 dryRun=false，LocalActionRunner 会拒绝远程清单（不会在本地误 move 远端路径）。

import { posix } from "node:path";
import type { CleanDir } from "../config.js";
import { isSafeLogPath } from "../metrics/logs.js";
import type { CommandRunner, SshOptions } from "../metrics/ssh.js";
import { SshCommandRunner } from "../metrics/ssh.js";
import { buildCleanPlan, type CleanFile, type CleanPlanResult } from "./clean.js";

export type RemoteCleanPlanner = (target: string, allowed: CleanDir) => Promise<CleanPlanResult>;

const QUARANTINE_DIR_NAME = ".sentry-trash";
const MAX_SCAN_FILES = 5000;

function isInsidePosix(child: string, parent: string): boolean {
	const rel = posix.relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
}

function parseResolveOutput(stdout: string): { target: string | null; root: string | null; errors: string[] } {
	let mode: "target" | "root" | null = null;
	const result: { target: string | null; root: string | null; errors: string[] } = {
		target: null,
		root: null,
		errors: [],
	};
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "") continue;
		if (line === "TARGET") {
			mode = "target";
			continue;
		}
		if (line === "ROOT") {
			mode = "root";
			continue;
		}
		if (line.startsWith("realpath:")) {
			result.errors.push(line.slice(0, 300));
			continue;
		}
		if (mode === "target" && result.target === null) result.target = line;
		else if (mode === "root" && result.root === null) result.root = line;
		else result.errors.push(line.slice(0, 300));
	}
	return result;
}

function parseFindOutput(
	stdout: string,
	realRoot: string,
): { files: CleanFile[]; errors: string[] } {
	const files: CleanFile[] = [];
	const errors: string[] = [];
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (line === "") continue;
		const match = line.match(/^(\d+(?:\.\d+)?)\t(\d+)\t(\d+)\t(\d+)\t(.+)$/);
		if (match === null) {
			errors.push(line.slice(0, 300));
			continue;
		}
		const path = match[5] ?? "";
		if (!isSafeLogPath(path)) {
			errors.push(`忽略含不支持字符的路径：${path.slice(0, 200)}`);
			continue;
		}
		if (!isInsidePosix(path, realRoot)) {
			errors.push(`忽略根目录之外的路径：${path.slice(0, 200)}`);
			continue;
		}
		files.push({
			path,
			relPath: posix.relative(realRoot, path),
			size: Number(match[2]),
			mtimeMs: Number(match[1]) * 1000,
			ino: Number(match[3]),
			dev: Number(match[4]),
		});
	}
	return { files, errors };
}

export function createSshCleanPlanner(options: SshOptions, runner?: CommandRunner): RemoteCleanPlanner {
	const commandRunner = runner ?? new SshCommandRunner(options);
	return async (target, allowed) => planRemoteClean(target, allowed, commandRunner);
}

/** 只读生成远端清理清单。导出便于注入 runner 的离线测试。 */
export async function planRemoteClean(
	target: string,
	policy: CleanDir,
	runner: CommandRunner,
	now = Date.now(),
): Promise<CleanPlanResult> {
	const requested = target.trim();
	if (requested === "") return { ok: false, reason: "缺少清理目标路径" };
	if (!isSafeLogPath(requested)) {
		return { ok: false, reason: `目标路径含不支持字符：${requested}（只允许绝对路径或 ~/，字符限 A-Za-z0-9._/-）` };
	}
	if (!isSafeLogPath(policy.path)) {
		return { ok: false, reason: `配置的清理根路径含不支持字符：${policy.path}` };
	}

	// 1) 远端 realpath：目标与允许根的"真实路径"
	const resolve = await runner.run(
		`printf 'TARGET\\n'; realpath -- ${requested} 2>&1; printf 'ROOT\\n'; realpath -- ${policy.path} 2>&1`,
	);
	const resolved = parseResolveOutput(resolve.stdout);
	if (resolved.target === null) {
		return { ok: false, reason: `无法解析目标真实路径：${resolved.errors[0] ?? "realpath 无输出"}` };
	}
	if (resolved.root === null) {
		return { ok: false, reason: `无法解析清理根真实路径：${resolved.errors[0] ?? "realpath 无输出"}` };
	}
	const realTarget = resolved.target;
	const realRoot = resolved.root;
	if (!isSafeLogPath(realTarget) || !isSafeLogPath(realRoot)) {
		return { ok: false, reason: "真实路径含空格或特殊字符，远端 clean 规划暂不支持" };
	}
	if (!isInsidePosix(realTarget, realRoot)) {
		return { ok: false, reason: `目标 ${realTarget} 不在允许的清理根 ${realRoot} 下（或通过软链逃逸）` };
	}

	// 2) 类型与符号链接检查（-- 之后是安全字符路径）
	const typeRun = await runner.run(
		`if [ -L ${requested} ]; then echo SYMLINK; elif [ -d ${realTarget} ]; then echo DIR; elif [ -f ${realTarget} ]; then echo FILE; else echo OTHER; fi 2>&1`,
	);
	const kind = (typeRun.stdout.trim().split(/\r?\n/)[0] ?? "").trim();
	if (kind === "SYMLINK") return { ok: false, reason: "不接受符号链接目标：请指向真实文件或目录" };
	if (kind !== "DIR" && kind !== "FILE") return { ok: false, reason: `目标不存在或不是普通文件/目录：${realTarget}` };
	const isDirectory = kind === "DIR";

	// 3) 只读 find：-H 跟随命令行软链；minAgeDays 用 -mmin 预过滤降低扫描量
	const maxDepth = isDirectory ? Math.max(1, Math.min(20, policy.maxDepth ?? 6)) : 0;
	const ageMinutes = Math.max(0, Math.floor(policy.minAgeDays * 24 * 60));
	const age = ageMinutes > 0 ? ` -mmin +${ageMinutes}` : "";
	const find = await runner.run(
		`find -H ${realTarget} -maxdepth ${maxDepth} -type f${age} ` +
			// %D = device number；%d 是目录深度（曾把 depth 当 dev，导致远端执行前身份重核必然失败）。
			`-printf '%T@\\t%s\\t%i\\t%D\\t%p\\n' 2>&1 | head -n ${MAX_SCAN_FILES}`,
	);
	const parsed = parseFindOutput(find.stdout, realRoot);
	if (parsed.files.length === 0) {
		if (parsed.errors.length > 0) {
			return { ok: false, reason: `远端扫描失败：${parsed.errors[0]}` };
		}
		// 空清单也返回 plan：apply 会走 nothing_to_clean，不发审批卡片
	}

	const plan = buildCleanPlan({
		requested: realTarget,
		scannedDir: isDirectory ? realTarget : posix.dirname(realTarget),
		allowedRoot: realRoot,
		files: parsed.files,
		policy,
		now,
		isDirectory,
		remote: true,
		scanErrors: parsed.errors,
		joinQuarantine: (root, digest) => posix.join(root, QUARANTINE_DIR_NAME, digest.slice(0, 16)),
	});
	return { ok: true, plan };
}
