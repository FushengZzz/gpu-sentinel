// SSH 远端 clean 清单测试（不连接服务器，注入 runner）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { planRemoteClean } from "../src/tools/clean-ssh.js";
import type { CleanDir } from "../src/config.js";
import type { CommandResult, CommandRunner } from "../src/metrics/ssh.js";

function queuedRunner(outputs: CommandResult[]): CommandRunner & { commands: string[] } {
	const commands: string[] = [];
	let index = 0;
	return {
		commands,
		run: async (command) => {
			commands.push(command);
			const output = outputs[index] ?? { stdout: "", stderr: "", code: 0 };
			index += 1;
			return output;
		},
	};
}

const policy: CleanDir = {
	path: "/home/lab/data",
	minAgeDays: 0,
	keepNewest: 1,
	maxFiles: 10,
	maxDepth: 6,
};

function ok(stdout: string): CommandResult {
	return { stdout, stderr: "", code: 0 };
}

const resolveOk = ok("TARGET\n/home/lab/data/exp3\nROOT\n/home/lab/data\n");

test("planRemoteClean：只扫描提议路径，生成 remote 清单与 posix 隔离区", async () => {
	const runner = queuedRunner([
		resolveOk,
		ok("DIR\n"),
		ok(
			[
				"1796300000.0\t100\t111\t222\t/home/lab/data/exp3/ckpt-1.pt",
				"1796300500.0\t200\t112\t222\t/home/lab/data/exp3/ckpt-2.pt",
				"1796400000.0\t300\t113\t222\t/home/lab/data/exp3/ckpt-3.pt",
			].join("\n"),
		),
	]);
	const result = await planRemoteClean("/home/lab/data/exp3", policy, runner, 1796400000_000);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	const plan = result.plan;
	assert.equal(plan.remote, true);
	assert.equal(plan.requested, "/home/lab/data/exp3");
	assert.equal(plan.allowedRoot, "/home/lab/data");
	assert.deepEqual(
		plan.files.map((file) => file.relPath),
		["exp3/ckpt-1.pt", "exp3/ckpt-2.pt"],
		"keepNewest 保护最新 ckpt-3",
	);
	assert.equal(plan.skipped.protectedNewest, 1);
	assert.match(plan.quarantineDir, /^\/home\/lab\/data\/\.sentry-trash\/[0-9a-f]{16}$/);
	assert.equal(runner.commands.length, 3);
	assert.match(runner.commands[1] ?? "", /-d \/home\/lab\/data\/exp3/);
	assert.match(runner.commands[2] ?? "", /find -H \/home\/lab\/data\/exp3 -maxdepth 6 -type f/);
	assert.match(runner.commands[2] ?? "", /%T@.*%s.*%i.*%D/, "device 必须用 find 的 %D，不能用目录深度 %d");
});

test("planRemoteClean：目标在允许根之外 → 拒绝", async () => {
	const runner = queuedRunner([ok("TARGET\n/home/lab/other\nROOT\n/home/lab/data\n")]);
	const result = await planRemoteClean("/home/lab/other", policy, runner);
	assert.equal(result.ok, false);
	assert.match(result.ok ? "" : result.reason, /不在允许的清理根/);
});

test("planRemoteClean：符号链接目标 → 拒绝", async () => {
	const runner = queuedRunner([resolveOk, ok("SYMLINK\n")]);
	const result = await planRemoteClean("/home/lab/data/exp3", policy, runner);
	assert.equal(result.ok, false);
	assert.match(result.ok ? "" : result.reason, /符号链接/);
});

test("planRemoteClean：不安全路径在发命令前就被拒绝", async () => {
	const runner = queuedRunner([]);
	const result = await planRemoteClean("/home/lab/data/a b", policy, runner);
	assert.equal(result.ok, false);
	assert.equal(runner.commands.length, 0, "不安全的路径不应进入远端命令");
});

test("planRemoteClean：find 权限错误且没有文件 → 返回原因", async () => {
	const runner = queuedRunner([resolveOk, ok("DIR\n"), ok("find: '/home/lab/data/exp3': Permission denied\n")]);
	const result = await planRemoteClean("/home/lab/data/exp3", policy, runner);
	assert.equal(result.ok, false);
	assert.match(result.ok ? "" : result.reason, /Permission denied/);
});

test("planRemoteClean：文件目标不受 keepNewest 保护", async () => {
	const runner = queuedRunner([
		ok("TARGET\n/home/lab/data/ckpt-1.pt\nROOT\n/home/lab/data\n"),
		ok("FILE\n"),
		ok("1796400000.0\t100\t111\t222\t/home/lab/data/ckpt-1.pt\n"),
	]);
	const result = await planRemoteClean("/home/lab/data/ckpt-1.pt", policy, runner, 1796400000_000);
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.plan.files.length, 1);
	assert.equal(result.plan.scannedDir, "/home/lab/data");
	assert.equal(result.plan.skipped.protectedNewest, 0);
	assert.match(runner.commands[2] ?? "", /-maxdepth 0/);
});
