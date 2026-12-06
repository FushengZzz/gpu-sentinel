// 远端动作执行器（SSH）。
//
// 与 LocalActionRunner 的分工：
//   · 本地/合成源 → LocalActionRunner（本机 process.kill / rename / systemctl）
//   · SSH 源     → RemoteActionRunner（远端 kill / mv / systemctl）
//
// 安全边界：
//   · kill：先 `ps -p` 重核命令行仍在 allowKillPatterns 内，再发 SIGTERM；pid 必须是正整数。
//   · clean：只接受 remote:true 的清单；路径必须仍在 allowedRoot 下；执行前逐个 stat 重核
//     size/mtime/ino/dev，再用 `mv` 移到同一文件系统内的隔离区；不 unlink。
//   · restart：只接受 remote:true 的计划；只走配置声明的 unit；可选用 `sudo -n`（不弹密码）。

import { posix } from "node:path";
import type { CommandRunner } from "../metrics/ssh.js";
import { matchesAllowList, type ActionRunner, type ActionResult } from "./actions.js";
import type { CleanPlan } from "./clean.js";
import type { QuarantineResult } from "./clean.js";
import type { RestartPlan, ServiceController } from "./services.js";

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isInsidePosix(child: string, parent: string): boolean {
	const rel = posix.relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith("../") && !posix.isAbsolute(rel));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type RemoteStat = { size: number; mtimeSec: number; ino: number; dev: number };

/** 解析 `stat -c '%s|%Y|%i|%d|%n'` 的输出；无法匹配的行（例如 stat 报错）忽略。 */
export function parseRemoteStat(stdout: string): Map<string, RemoteStat> {
	const out = new Map<string, RemoteStat>();
	for (const line of stdout.split(/\r?\n/)) {
		const match = line.match(/^(\d+)\|(\d+)\|(\d+)\|(\d+)\|(.+)$/);
		if (match === null) continue;
		const path = match[5] ?? "";
		out.set(path, {
			size: Number(match[1]),
			mtimeSec: Number(match[2]),
			ino: Number(match[3]),
			dev: Number(match[4]),
		});
	}
	return out;
}

/**
 * 远端隔离执行（move，不删除）。
 * 只移动身份与审批清单一致的文件；目标已存在则跳过，绝不覆盖。
 */
export async function quarantineRemote(plan: CleanPlan, runner: CommandRunner): Promise<QuarantineResult> {
	if (plan.remote !== true) {
		return { ok: false, applied: false, detail: "远端执行器只接受 remote:true 的清理清单", moved: 0, bytes: 0 };
	}
	if (!isInsidePosix(plan.quarantineDir, plan.allowedRoot)) {
		return {
			ok: false,
			applied: false,
			detail: `隔离区 ${plan.quarantineDir} 不在允许根 ${plan.allowedRoot} 内`,
			moved: 0,
			bytes: 0,
		};
	}
	for (const file of plan.files) {
		if (!isInsidePosix(file.path, plan.allowedRoot)) {
			return { ok: false, applied: false, detail: `清单文件 ${file.path} 不在允许根内`, moved: 0, bytes: 0 };
		}
	}

	const paths = plan.files.map((file) => file.path);
	const stat = await runner.run(
		`stat -c '%s|%Y|%i|%d|%n' -- ${paths.map(shQuote).join(" ")} 2>&1`,
	);
	const actual = parseRemoteStat(stat.stdout);
	const verified = plan.files.filter((file) => {
		const got = actual.get(file.path);
		return (
			got !== undefined &&
			got.size === file.size &&
			got.mtimeSec === Math.trunc(file.mtimeMs / 1000) &&
			got.ino === file.ino &&
			got.dev === file.dev
		);
	});
	if (verified.length === 0) {
		return {
			ok: false,
			applied: false,
			detail: "审批清单中的文件都已不存在或身份已变化，未移动任何文件",
			moved: 0,
			bytes: 0,
		};
	}

	const destinations = verified.map((file) => {
		const dest = posix.join(plan.quarantineDir, file.relPath);
		return { file, dest };
	});
	for (const item of destinations) {
		if (!isInsidePosix(item.dest, plan.quarantineDir)) {
			return { ok: false, applied: false, detail: `隔离目标 ${item.dest} 逃逸出隔离区`, moved: 0, bytes: 0 };
		}
	}
	const dirs = [...new Set(destinations.map((item) => posix.dirname(item.dest)))];
	const commands: string[] = ["set -u"];
	for (const dir of dirs) commands.push(`mkdir -p -- ${shQuote(dir)} || exit 3`);
	for (const item of destinations) {
		commands.push(
			`if [ -e ${shQuote(item.dest)} ]; then echo ${shQuote(`SKIP|${item.file.relPath}`)}; ` +
				`elif mv -- ${shQuote(item.file.path)} ${shQuote(item.dest)}; then echo ${shQuote(`MOVED|${item.file.relPath}`)}; ` +
				`else echo ${shQuote(`FAIL|${item.file.relPath}`)}; fi`,
		);
	}
	const moved = await runner.run(commands.join("\n"));
	if (moved.code !== 0) {
		return {
			ok: false,
			applied: false,
			detail: `远端隔离命令失败（exit ${moved.code}）：${moved.stderr.trim().slice(0, 300)}`,
			moved: 0,
			bytes: 0,
		};
	}

	let movedCount = 0;
	let bytes = 0;
	const skipped: string[] = [];
	const failed: string[] = [];
	const byRel = new Map(verified.map((file) => [file.relPath, file]));
	for (const line of moved.stdout.split(/\r?\n/)) {
		const [kind, rel] = line.split("|", 2);
		if (kind === "MOVED" && rel !== undefined) {
			movedCount += 1;
			bytes += byRel.get(rel)?.size ?? 0;
		} else if (kind === "SKIP" && rel !== undefined) {
			skipped.push(rel);
		} else if (kind === "FAIL" && rel !== undefined) {
			failed.push(rel);
		}
	}
	const detail = [
		`远端隔离：移动 ${movedCount} 个 / ${bytes} bytes 到 ${plan.quarantineDir}`,
		skipped.length > 0 ? `目标已存在跳过 ${skipped.length} 个` : "",
		failed.length > 0 ? `失败 ${failed.length} 个` : "",
	]
		.filter((line) => line !== "")
		.join("；");
	return {
		ok: failed.length === 0 && skipped.length === 0 && movedCount > 0,
		applied: movedCount > 0,
		detail,
		moved: movedCount,
		bytes,
	};
}

/** SSH 真实执行器。 */
export class RemoteActionRunner implements ActionRunner {
	#runner: CommandRunner;
	#serviceController: ServiceController | null;
	#allowKillPatterns: readonly string[];

	constructor(
		runner: CommandRunner,
		serviceController: ServiceController | null,
		allowKillPatterns: readonly string[],
	) {
		this.#runner = runner;
		this.#serviceController = serviceController;
		this.#allowKillPatterns = allowKillPatterns;
	}

	async kill(pid: number): Promise<ActionResult> {
		if (!Number.isInteger(pid) || pid <= 0) {
			return { ok: false, applied: false, detail: `pid ${pid} 不合法` };
		}
		// 执行前重核目标身份：批准到执行之间 pid 可能被复用。
		const ps = await this.#runner.run(`ps -p ${pid} -o user=,args=`);
		const line = ps.stdout
			.split(/\r?\n/)
			.map((item) => item.trim())
			.find((item) => item !== "") ?? "";
		if (ps.code !== 0 || line === "") {
			return { ok: false, applied: false, detail: `远端不存在 pid ${pid}（可能已退出）` };
		}
		const cmd = line.replace(/^\S+\s+/, "");
		if (!matchesAllowList(cmd, this.#allowKillPatterns)) {
			return {
				ok: false,
				applied: false,
				detail: `pid ${pid} 的远端命令行不在白名单内（当前：${cmd}）`,
			};
		}
		const result = await this.#runner.run(`kill -TERM ${pid}`);
		if (result.code !== 0) {
			return {
				ok: false,
				applied: false,
				detail: `远端 kill ${pid} 失败（exit ${result.code}）：${result.stderr.trim().slice(0, 300)}`,
			};
		}
		return { ok: true, applied: true, detail: `已向远端 pid ${pid} 发送 SIGTERM（${cmd}）` };
	}

	async clean(plan: CleanPlan): Promise<ActionResult> {
		const result = await quarantineRemote(plan, this.#runner);
		return { ok: result.ok, applied: result.applied, detail: result.detail };
	}

	async restart(plan: RestartPlan): Promise<ActionResult> {
		if (!plan.remote) {
			return { ok: false, applied: false, detail: "远端执行器只接受 remote:true 的重启计划" };
		}
		if (this.#serviceController === null || !this.#serviceController.remote) {
			return { ok: false, applied: false, detail: "未配置远端服务控制器，无法执行重启" };
		}
		const current = await this.#serviceController.inspect(plan);
		if (current.state === "active") {
			return { ok: false, applied: false, detail: `服务 ${plan.serviceId} 已处于 active，跳过重启` };
		}
		if (current.state === "unknown") {
			return { ok: false, applied: false, detail: `无法确认服务 ${plan.serviceId} 当前状态，拒绝执行` };
		}
		const restarted = await this.#serviceController.restart(plan);
		if (!restarted.ok) {
			return { ok: false, applied: false, detail: restarted.detail, needsHuman: true };
		}
		if (plan.startupGraceMs > 0) await sleep(plan.startupGraceMs);
		const health = await this.#serviceController.health(plan);
		return {
			ok: health.ok,
			applied: true,
			needsHuman: !health.ok,
			detail: health.ok ? `${restarted.detail}；${health.detail}` : `${restarted.detail}；健康检查失败：${health.detail}`,
		};
	}
}
