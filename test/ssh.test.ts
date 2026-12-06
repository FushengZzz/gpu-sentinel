// SSH 指标源测试（M2-T6）
//
// 不连真机：用注入的 runner 喂真实形态的命令输出，验证解析与失败语义。
// 这样"解析对不对"能在 CI 里测，"接得上真机"靠改 config 即可。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	parseDf,
	parseNvidiaSmi,
	parseOom,
	parsePs,
	SSH_COMMANDS,
	SshMetricsSource,
	type CommandResult,
	type CommandRunner,
} from "../src/metrics/ssh.js";

// ---------- df ----------

test("parseDf：POSIX 输出解析出挂载点与百分比（含长挂载点）", () => {
	const out = [
		"Filesystem     1-blocks      Used Available Capacity Mounted on",
		"/dev/sda1    500000000000 480000000000 20000000000      96% /",
		"/dev/sdb1   2000000000000 300000000000 1700000000000     15% /data",
		"tmpfs          64000000         0  64000000       0% /dev/shm",
	].join("\n");
	const disks = parseDf(out);
	assert.equal(disks.length, 3);
	assert.deepEqual(disks[0], { mount: "/", usedPct: 96 });
	assert.deepEqual(disks[1], { mount: "/data", usedPct: 15 });
	assert.deepEqual(disks[2], { mount: "/dev/shm", usedPct: 0 });
});

test("parseDf：坏行被跳过而不是产出垃圾数据", () => {
	assert.deepEqual(parseDf("garbage line\n\n"), []);
});

// ---------- nvidia-smi ----------

test("parseNvidiaSmi：CSV 无量纲输出解析出多卡", () => {
	const out = ["0, 23300, 24564, 2", "1, 21000, 24564, 88"].join("\n");
	const gpus = parseNvidiaSmi(out);
	assert.equal(gpus.length, 2);
	assert.deepEqual(gpus[0], { index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 });
	assert.deepEqual(gpus[1], { index: 1, memUsedMiB: 21000, memTotalMiB: 24564, utilPct: 88 });
});

test("parseNvidiaSmi：无 GPU 机器返回空数组（不报错）", () => {
	assert.deepEqual(parseNvidiaSmi(""), []);
});

// ---------- ps ----------

test("parsePs：pid/用户/状态/命令行，STAT 映射到四态", () => {
	const out = [
		" 4242 lab      R    python train.py --gpu 0",
		" 4411 lab      Z    [python] <defunct>",
		"  100 root     S    /usr/sbin/sshd -D",
	].join("\n");
	const procs = parsePs(out);
	assert.equal(procs.length, 3);
	assert.deepEqual(procs[0], { pid: 4242, user: "lab", state: "running", cmd: "python train.py --gpu 0" });
	assert.equal(procs[1]?.state, "zombie", "Z 状态映射为僵尸");
	assert.equal(procs[2]?.state, "sleeping");
});

// ---------- OOM ----------

test("parseOom：从内核日志里提取 pid 与进程名", () => {
	const out = "Out of memory: Killed process 4411 (python) total-vm:48213456kB, anon-rss:24000000kB";
	const events = parseOom(out, 1000);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.pid, 4411);
	assert.equal(events[0]?.cmd, "python");
});

test("parseOom：非 OOM 行被忽略", () => {
	assert.deepEqual(parseOom("random kernel message\nanother line", 1), []);
});

// ---------- 白名单与失败语义 ----------

test("白名单：全部是只读命令（不出现重定向写、rm、kill 等）", () => {
	// 去掉唯一允许的重定向（2>/dev/null 丢弃 stderr，无害），其余危险 shell 特性都应不存在
	const sanitized = Object.values(SSH_COMMANDS)
		.join(" ")
		.replaceAll("2>/dev/null", "");
	assert.doesNotMatch(sanitized, /\brm\b|\bkill\b|\bmv\b|>|\bsudo\b|\bdd\b|\bchmod\b/);
	assert.match(SSH_COMMANDS.df, /^df -P/);
	assert.match(SSH_COMMANDS.ps, /^ps -eo/);
});

function fakeRunner(responses: Partial<Record<string, CommandResult>>): CommandRunner {
	return {
		run: async (command) => {
			for (const [key, value] of Object.entries(responses)) {
				if (command.includes(key)) return value ?? { stdout: "", stderr: "", code: 0 };
			}
			return { stdout: "", stderr: "unknown command", code: 127 };
		},
	};
}

test("SshMetricsSource：并发执行四条命令并组装快照", async () => {
	const runner = fakeRunner({
		df: { stdout: "Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 1 960 0 96% /data", stderr: "", code: 0 },
		"nvidia-smi": { stdout: "0, 23300, 24564, 2", stderr: "", code: 0 },
		ps: { stdout: " 4242 lab R python train.py", stderr: "", code: 0 },
		journalctl: { stdout: "Out of memory: Killed process 99 (python)", stderr: "", code: 0 },
	});
	const source = new SshMetricsSource({ host: "h", user: "u", runner });
	const snapshot = await source.snapshot();
	assert.equal(snapshot.disks[0]?.usedPct, 96);
	assert.equal(snapshot.gpus[0]?.index, 0);
	assert.equal(snapshot.processes[0]?.pid, 4242);
	assert.equal(snapshot.oomEvents[0]?.pid, 99);
	assert.equal(source.last()?.tick, 0, "last() 可读到刚采集的快照");
});

test("SshMetricsSource：核心命令失败时抛错（不假装采集成功）", async () => {
	const runner = fakeRunner({
		df: { stdout: "", stderr: "Permission denied (publickey)", code: 255 },
		ps: { stdout: "", stderr: "", code: 0 },
	});
	const source = new SshMetricsSource({ host: "h", user: "u", runner });
	await assert.rejects(source.snapshot(), /SSH 采集失败.*Permission denied/);
});

test("SshMetricsSource：没有 nvidia-smi 的机器 GPU 为空但不影响其它维度", async () => {
	const runner = fakeRunner({
		df: { stdout: "Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 1 100 0 50% /", stderr: "", code: 0 },
		"nvidia-smi": { stdout: "", stderr: "command not found", code: 127 },
		ps: { stdout: " 1 root S init", stderr: "", code: 0 },
		journalctl: { stdout: "", stderr: "", code: 0 },
	});
	const snapshot = await new SshMetricsSource({ host: "h", user: "u", runner }).snapshot();
	assert.deepEqual(snapshot.gpus, []);
	assert.equal(snapshot.disks.length, 1);
});
