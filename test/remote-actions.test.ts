// 远端动作执行器测试（不连真实服务器）。
//
// 验证重点不是“SSH 能连”，而是执行前重核、命令白名单、清单身份校验和远端 restart 命令拼装。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandResult, CommandRunner } from "../src/metrics/ssh.js";
import { parseRemoteStat, quarantineRemote, RemoteActionRunner } from "../src/tools/remote-actions.js";
import { SshSystemdServiceController, type RestartPlan } from "../src/tools/services.js";
import type { CleanPlan } from "../src/tools/clean.js";

function result(stdout = "", code = 0, stderr = ""): CommandResult {
	return { stdout, stderr, code };
}

function scriptedRunner(handler: (command: string) => CommandResult): CommandRunner & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		async run(command) {
			calls.push(command);
			return handler(command);
		},
	};
}

function remotePlan(): CleanPlan {
	return {
		requested: "/data/test",
		remote: true,
		scannedDir: "/data/test",
		allowedRoot: "/data/test",
		files: [
			{
				path: "/data/test/old.log",
				relPath: "old.log",
				size: 100,
				mtimeMs: 1_000_000,
				ino: 7,
				dev: 1,
			},
		],
		totalBytes: 100,
		digest: "d".repeat(64),
		quarantineDir: "/data/test/.sentry-trash/dddddddddddddddd",
		skipped: { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 },
	};
}

const restartPlan: RestartPlan = {
	serviceId: "smoke",
	unit: "sentry-smoke.service",
	scope: "system",
	state: "failed",
	subState: "failed",
	result: "exit-code",
	recipeDigest: "abc",
	sudo: true,
	startupGraceMs: 0,
	remote: true,
};

test("parseRemoteStat：解析 stat 的五列，错误行忽略", () => {
	const parsed = parseRemoteStat("100|1000|7|1|/data/test/old.log\nstat: cannot stat '/x'\n");
	assert.deepEqual(parsed.get("/data/test/old.log"), { size: 100, mtimeSec: 1000, ino: 7, dev: 1 });
	assert.equal(parsed.size, 1);
});

test("RemoteActionRunner.kill：重核 ps 输出与白名单后才 kill", async () => {
	const runner = scriptedRunner((command) => {
		if (command.startsWith("ps -p 4242")) return result("lab      python train.py --gpu 0\n");
		if (command.startsWith("kill -TERM 4242")) return result();
		return result("", 1, "unexpected");
	});
	const remote = new RemoteActionRunner(runner, null, ["^python .*train"]);
	const killed = await remote.kill(4242);
	assert.equal(killed.ok, true);
	assert.equal(killed.applied, true);
	assert.deepEqual(runner.calls, ["ps -p 4242 -o user=,args=", "kill -TERM 4242"]);
});

test("RemoteActionRunner.kill：进程不在白名单时不发 kill", async () => {
	const runner = scriptedRunner((command) => {
		if (command.startsWith("ps -p 4242")) return result("root     /usr/sbin/sshd -D\n");
		return result();
	});
	const remote = new RemoteActionRunner(runner, null, ["^python .*train"]);
	const killed = await remote.kill(4242);
	assert.equal(killed.ok, false);
	assert.match(killed.detail, /不在白名单/);
	assert.equal(runner.calls.some((command) => command.startsWith("kill ")), false);
});

test("quarantineRemote：身份一致才 mv；目标存在则跳过（不覆盖）", async () => {
	const runner = scriptedRunner((command) => {
		if (command.startsWith("stat -c")) return result("100|1000|7|1|/data/test/old.log\n");
		if (command.includes("mv --")) return result("MOVED|old.log\n");
		return result();
	});
	const outcome = await quarantineRemote(remotePlan(), runner);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.applied, true);
	assert.equal(outcome.moved, 1);
	assert.equal(outcome.bytes, 100);
	assert.ok(runner.calls.some((command) => command.includes("mkdir -p")));
	assert.ok(runner.calls.some((command) => command.includes("mv --")));
});

test("quarantineRemote：清单身份变化时整体拒绝", async () => {
	const runner = scriptedRunner((command) => {
		if (command.startsWith("stat -c")) return result("999|1000|7|1|/data/test/old.log\n");
		return result();
	});
	const outcome = await quarantineRemote(remotePlan(), runner);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.applied, false);
	assert.match(outcome.detail, /身份已变化/);
});

test("SshSystemdServiceController.restart：system scope + sudo 拼装固定命令", async () => {
	const runner = scriptedRunner(() => result());
	const controller = new SshSystemdServiceController(runner);
	const restarted = await controller.restart(restartPlan);
	assert.equal(restarted.ok, true);
	assert.equal(runner.calls[0], "sudo -n systemctl restart sentry-smoke.service");
});
