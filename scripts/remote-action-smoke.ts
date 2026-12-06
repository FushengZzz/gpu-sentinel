// 远端动作冒烟测试（只测 kill_pid / clean_disk / restart_service，不启动巡检/分诊）。
//
// 安全约束：
//   · 只在 ~/data/ghx_code/yzc_code 下创建测试子目录；
//   · 默认只打印计划，必须显式 --execute 才连接服务器；
//   · 所有测试对象都在唯一子目录内，结束时 rm -rf 该子目录；
//   · restart 使用 systemd-run 的临时 unit，WorkingDirectory 指向测试子目录，不写其他用户数据。
//
// 用法：
//   npx tsx scripts/remote-action-smoke.ts --plan
//   npx tsx scripts/remote-action-smoke.ts --execute [--alias cv2026]

import { posix } from "node:path";
import type { CleanDir } from "../src/config.js";
import { SshCommandRunner } from "../src/metrics/ssh.js";
import { planRemoteClean } from "../src/tools/clean-ssh.js";
import { RemoteActionRunner } from "../src/tools/remote-actions.js";
import { SshSystemdServiceController, type RestartPlan } from "../src/tools/services.js";

const ROOT_INPUT = "~/data/ghx_code/yzc_code";
const ALIAS = process.env.SENTRY_SSH_ALIAS ?? "cv2026";
const EXECUTE = process.argv.includes("--execute");
const TEST_ID = `sentry-smoke-${Date.now()}`;
const KILL_ALLOW = ["^sleep 600$"];

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function log(line: string): void {
	console.log(`[smoke] ${line}`);
}

function requireOk(result: { code: number; stdout: string; stderr: string }, what: string): string {
	if (result.code !== 0) {
		throw new Error(`${what} 失败（exit ${result.code}）：${(result.stderr || result.stdout).trim().slice(0, 500)}`);
	}
	return result.stdout;
}

async function main(): Promise<void> {
	log(`目标: ${ALIAS}`);
	log(`测试目录: ${ROOT_INPUT}/.${TEST_ID}`);
	log(`kill 白名单: ${KILL_ALLOW.join(", ")}`);
	log("步骤:");
	log("  0. 只读预检：确认目录存在、systemd-run/user manager 可用、sudo -n 可用性");
	log("  1. kill_pid：在测试目录启动 `sleep 600`，用远端 ps 重核后 kill，验证进程消失");
	log("  2. clean_disk：在测试目录创建 3 天前的 old-*.log，planRemoteClean → 远端 mv 到 .sentry-trash，验证 old 消失/keep-new 保留");
	log("  3. restart_service：systemd-run 临时 unit（WorkingDirectory=测试目录）→ 首次失败 → 创建 go 标记 → 远端 restart → is-active");
	log("  4. 清理：停止临时 unit、rm -rf 测试目录");
	if (!EXECUTE) {
		log("当前是 --plan 模式，不会连接服务器。确认后加 --execute。");
		return;
	}

	const runner = new SshCommandRunner({ alias: ALIAS });
	const actions = new RemoteActionRunner(runner, null, KILL_ALLOW);
	let testDir: string | null = null;
	let unit: string | null = null;
	let unitScope: "user" | "system" = "user";
	let unitSudo = false;

	try {
		// ---------- 0. 预检 ----------
		// 先解析成绝对路径：后续命令里的路径会被 shQuote 包住，~ 不会再被 shell 展开。
		requireOk(await runner.run(`test -d ${ROOT_INPUT}`), "确认允许目录存在");
		const rootReal = requireOk(await runner.run(`realpath -- ${ROOT_INPUT}`), "realpath").trim();
		const testDirPath = posix.join(rootReal, `.${TEST_ID}`);
		testDir = testDirPath;
		log(`realpath: ${rootReal}`);
		log(`用户: ${requireOk(await runner.run("id -un"), "id").trim()}`);
		const userSystemd = (await runner.run("systemctl --user is-system-running")).code === 0;
		const sudo = (await runner.run("sudo -n true")).code === 0;
		log(`systemd --user: ${userSystemd ? "可用" : "不可用"}；sudo -n: ${sudo ? "可用" : "不可用"}`);
		if (!userSystemd && !sudo) {
			throw new Error("既没有可用的 systemd --user，也没有 sudo -n；restart 测试无法安全执行");
		}
		const cleanDir = posix.join(testDirPath, "clean");
		requireOk(await runner.run(`mkdir -p -- ${shQuote(testDirPath)}`), "创建测试目录");

		// ---------- 1. kill_pid ----------
		const started = requireOk(
			// 用分号让 $! 精确指向 sleep，而不是整个 cd && nohup 子 shell。
			await runner.run(`cd ${shQuote(testDirPath)}; nohup sleep 600 >/dev/null 2>&1 & echo $!`),
			"启动 kill 测试进程",
		);
		const pid = Number.parseInt(started.trim().split(/\s+/).pop() ?? "", 10);
		if (!Number.isInteger(pid) || pid <= 0) throw new Error(`无法解析测试 pid：${started}`);
		await new Promise((resolve) => setTimeout(resolve, 300));
		const killResult = await actions.kill(pid);
		log(`kill(${pid}): ok=${killResult.ok} ${killResult.detail}`);
		if (!killResult.ok) throw new Error(`kill_pid 失败：${killResult.detail}`);
		const afterKill = await runner.run(`ps -p ${pid} -o pid=`);
		if (afterKill.code === 0 && afterKill.stdout.trim() !== "") throw new Error(`pid ${pid} 仍然存在`);
		log(`kill_pid 验证通过：pid ${pid} 已消失`);

		// ---------- 2. clean_disk ----------
		requireOk(await runner.run(`mkdir -p -- ${shQuote(cleanDir)}`), "创建 clean 测试目录");
		requireOk(
			await runner.run(
				`cd ${shQuote(cleanDir)} && printf old1 > old-1.log && printf old2 > old-2.log && printf keep > keep-new.log && ` +
					`touch -d '3 days ago' old-1.log old-2.log`,
			),
			"创建 clean 测试文件",
		);
		const policy: CleanDir = {
			path: cleanDir,
			minAgeDays: 1,
			keepNewest: 0,
			maxFiles: 10,
			maxBytes: 1_000_000,
			maxDepth: 2,
		};
		const planned = await planRemoteClean(cleanDir, policy, runner);
		if (!planned.ok) throw new Error(`clean 规划失败：${planned.reason}`);
		log(`clean 清单: ${planned.plan.files.map((file) => file.relPath).join(", ") || "（空）"}`);
		if (planned.plan.files.length !== 2) throw new Error(`期望 2 个 old 文件，实际 ${planned.plan.files.length}`);
		const cleanResult = await actions.clean(planned.plan);
		log(`clean: ok=${cleanResult.ok} applied=${cleanResult.applied} ${cleanResult.detail}`);
		if (!cleanResult.ok) throw new Error(`clean 执行失败：${cleanResult.detail}`);
		const check = requireOk(
			await runner.run(
				`test ! -e ${shQuote(posix.join(cleanDir, "old-1.log"))} && ` +
					`test ! -e ${shQuote(posix.join(cleanDir, "old-2.log"))} && ` +
					`test -e ${shQuote(posix.join(cleanDir, "keep-new.log"))} && echo CLEAN_OK`,
			),
			"验证 clean 结果",
		);
		if (!check.includes("CLEAN_OK")) throw new Error("clean 结果不符合预期");
		log("clean_disk 验证通过：old 文件已隔离，keep-new 保留");

		// ---------- 3. restart_service ----------
		// 先尝试 user manager；不可用时用 sudo + system manager。
		unitScope = userSystemd ? "user" : "system";
		unitSudo = unitScope === "system";
		unit = `${TEST_ID}.service`;
		const marker = posix.join(testDirPath, "go");
		const unitCommand =
			`if [ -f ${shQuote(marker)} ]; then exec sleep 600; else exit 1; fi`;
		const runArgs =
			`--unit=${shQuote(TEST_ID)} --working-directory=${shQuote(testDirPath)} ` +
			`/bin/bash -c ${shQuote(unitCommand)}`;
		const startUnitCommand =
			unitScope === "user" ? `systemd-run --user ${runArgs}` : `sudo -n systemd-run ${runArgs}`;
		await runner.run(startUnitCommand);
		// 第一次没有 marker，预期 failed；给 systemd 一点时间落状态。
		await new Promise((resolve) => setTimeout(resolve, 500));
		const controller = new SshSystemdServiceController(runner);
		const before = await controller.inspect({ unit, scope: unitScope });
		log(`restart 前置状态: ${before.state}/${before.result}`);
		if (before.state !== "failed") throw new Error(`期望临时 unit failed，实际 ${before.state}/${before.result}`);
		requireOk(await runner.run(`touch -- ${shQuote(marker)}`), "创建 restart 标记");
		const plan: RestartPlan = {
			serviceId: TEST_ID,
			unit,
			scope: unitScope,
			state: before.state,
			subState: before.subState,
			result: before.result,
			recipeDigest: "smoke",
			sudo: unitSudo,
			startupGraceMs: 500,
			remote: true,
		};
		const remote = new RemoteActionRunner(runner, controller, []);
		const restartResult = await remote.restart(plan);
		log(`restart: ok=${restartResult.ok} applied=${restartResult.applied} ${restartResult.detail}`);
		if (!restartResult.ok) throw new Error(`restart 执行失败：${restartResult.detail}`);
		const status = requireOk(
			await runner.run(`systemctl ${unitScope === "user" ? "--user " : ""}is-active ${shQuote(unit)}`),
			"restart 后 is-active",
		).trim();
		if (status !== "active") throw new Error(`restart 后状态不是 active：${status}`);
		log("restart_service 验证通过：临时 unit 已重新拉起并 active");
	} finally {
		// ---------- 4. 清理（只碰测试 unit / 测试目录） ----------
		if (unit !== null) {
			const stop = unitScope === "user" ? `systemctl --user stop ${shQuote(unit)}` : `sudo -n systemctl stop ${shQuote(unit)}`;
			await runner.run(stop);
			const reset = unitScope === "user" ? `systemctl --user reset-failed ${shQuote(unit)}` : `sudo -n systemctl reset-failed ${shQuote(unit)}`;
			await runner.run(reset);
			log(`已停止临时 unit ${unit}`);
		}
		if (testDir !== null) {
			const removed = await runner.run(`rm -rf -- ${shQuote(testDir)}`);
			if (removed.code === 0) log(`已删除测试目录 ${testDir}`);
			else log(`清理测试目录失败（需人工检查）：${(removed.stderr || removed.stdout).trim()}`);
		}
	}
}

main().catch((cause) => {
	console.error(`[smoke] 失败：${cause instanceof Error ? cause.message : String(cause)}`);
	process.exitCode = 1;
});
