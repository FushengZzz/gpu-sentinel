// SSH 日志源测试（P0 多源版）。
//
// 不连接服务器：用注入 runner 断言"发出去的远端命令"和"输出处理"，
// 覆盖 find 发现、files/journal 读取、路径白名单、状态与预算。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildFindCommand,
	buildJournalCommand,
	buildJournalPidCommand,
	buildPidFilesCommand,
	buildTailFilesCommand,
	parsePidFiles,
	SshLogSource,
} from "../src/metrics/ssh-logs.js";
import type { LogSourceConfig } from "../src/metrics/logs.js";
import type { CommandResult, CommandRunner } from "../src/metrics/ssh.js";

function filesSource(over: Partial<LogSourceConfig> = {}): LogSourceConfig {
	return {
		name: "own_train",
		kind: "files",
		roots: ["/var/log"],
		paths: [],
		patterns: ["*.log"],
		maxFiles: 3,
		maxAgeMinutes: 0,
		maxDepth: 4,
		unit: null,
		kernel: false,
		priority: null,
		since: null,
		...over,
	};
}

function journalSource(over: Partial<LogSourceConfig> = {}): LogSourceConfig {
	return {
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
		...over,
	};
}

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

// ---------- 命令构造 ----------

test("buildFindCommand：根目录 + glob + 年龄 + 数量上限", () => {
	const command = buildFindCommand(filesSource(), 30);
	assert.ok(command !== null);
	assert.match(command, /find -H \/var\/log -maxdepth 4 -type f/);
	assert.match(command, /-name '\*\.log'/);
	assert.match(command, /-mmin -30/);
	assert.match(command, /head -3/);
	assert.match(command, /-printf '%T@\\t%s\\t%p\\n'/);
});

test("buildFindCommand：不安全根目录/glob 直接拒绝", () => {
	assert.equal(buildFindCommand(filesSource({ roots: ["/var/log; rm -rf /"] }), 0), null);
	assert.equal(buildFindCommand(filesSource({ roots: [] }), 0), null);
	assert.equal(buildFindCommand(filesSource({ patterns: ["../*.log"] }), 0), null);
});

test("buildTailFilesCommand：逐文件标题 + 行数 + 过滤不安全路径", () => {
	const command = buildTailFilesCommand(["/var/log/a.log", "~/data/b.log", "/tmp/x; rm -rf /"], 20);
	assert.match(command, /=== \/var\/log\/a\.log ===/);
	assert.match(command, /tail -n 20 -- \/var\/log\/a\.log/);
	assert.match(command, /=== ~\/data\/b\.log ===/);
	assert.doesNotMatch(command, /rm -rf/);
});

test("buildJournalCommand：kernel / unit + priority + since", () => {
	const kernel = buildJournalCommand(journalSource(), 30, "-30min");
	assert.match(kernel ?? "", /journalctl -k/);
	assert.match(kernel ?? "", /--since '-30min'/);
	assert.match(kernel ?? "", /-n 30 -o short-iso/);

	const unit = buildJournalCommand(
		journalSource({ kernel: false, unit: "train.service", priority: "err" }),
		10,
		null,
	);
	assert.match(unit ?? "", /journalctl -u train\.service -p err/);

	assert.equal(buildJournalCommand(journalSource({ kernel: false, unit: null }), 10, null), null);
	assert.equal(buildJournalCommand(journalSource({ kernel: false, unit: "bad;unit" }), 10, null), null);
});

// ---------- list / tail ----------

test("list：files 源执行 find 并返回文件描述符；journal 源返回选择器", async () => {
	const runner = queuedRunner([
		{
			stdout: "1796368000\t123\t/var/log/a.log\n1796367900\t45\t/var/log/b.log\n",
			stderr: "",
			code: 0,
		},
	]);
	const source = new SshLogSource({
		alias: "cv2026",
		sources: [filesSource(), journalSource()],
		runner,
	});
	const descriptors = await source.list();
	assert.equal(descriptors.length, 3);
	assert.equal(descriptors[0]?.path, "/var/log/a.log");
	assert.equal(descriptors[0]?.size, 123);
	assert.equal(descriptors[0]?.mtime, 1796368000_000);
	assert.equal(descriptors[2]?.kind, "journal");
	assert.equal(descriptors[2]?.label, "journalctl -k");
});

test("tail：files + journal 合并输出，带来源标题", async () => {
	const runner = queuedRunner([
		{ stdout: "1796368000\t123\t/var/log/a.log\n", stderr: "", code: 0 }, // find
		{ stdout: "=== /var/log/a.log ===\nline-1\nline-2\n", stderr: "", code: 0 }, // tail
		{ stdout: "2026-12-04T07:00:00Z kernel: Out of memory\n", stderr: "", code: 0 }, // journal
	]);
	const source = new SshLogSource({
		alias: "cv2026",
		sources: [filesSource(), journalSource()],
		maxTotalLines: 40,
		runner,
	});
	const result = await source.tail({ lines: 40 });
	assert.match(result.text, /=== \[own_train\] files \/var\/log ===/);
	assert.match(result.text, /=== \/var\/log\/a\.log ===/);
	assert.match(result.text, /line-2/);
	assert.match(result.text, /=== \[kernel\] journalctl -k ===/);
	assert.match(result.text, /Out of memory/);
	assert.equal(result.lines, 4, "文件头 1 + 2 行 + journal 1 行");
	assert.equal(result.truncated, false);
});

test("tail：按 source 只读 journal；since 透传", async () => {
	const runner = queuedRunner([{ stdout: "kernel-line\n", stderr: "", code: 0 }]);
	const source = new SshLogSource({
		alias: "cv2026",
		sources: [filesSource(), journalSource()],
		runner,
	});
	const result = await source.tail({ source: "kernel", lines: 20, since: "-30min" });
	assert.equal(runner.commands.length, 1, "只应执行 journal 命令");
	assert.match(runner.commands[0] ?? "", /journalctl -k/);
	assert.match(runner.commands[0] ?? "", /--since '-30min'/);
	assert.match(result.text, /kernel-line/);
});

test("tail：files 源没有匹配文件 → 明确的 empty 状态，不抛异常", async () => {
	const runner = queuedRunner([{ stdout: "", stderr: "", code: 0 }]);
	const source = new SshLogSource({ alias: "cv2026", sources: [filesSource()], runner });
	const result = await source.tail({ lines: 20 });
	assert.match(result.text, /\[empty\] 没有匹配的日志文件/);
});

test("tail：非法 since 被忽略并给出提示", async () => {
	const runner = queuedRunner([{ stdout: "kernel-line\n", stderr: "", code: 0 }]);
	const source = new SshLogSource({ alias: "cv2026", sources: [journalSource()], runner });
	const result = await source.tail({ lines: 10, since: "-30min; rm -rf /" });
	assert.match(result.text, /since="-30min; rm -rf \/" 无法识别/);
	assert.doesNotMatch(runner.commands[0] ?? "", /rm -rf/);
});

test("tail：字节预算触发截断标记", async () => {
	const huge = "x".repeat(3000);
	const runner = queuedRunner([{ stdout: huge, stderr: "", code: 0 }]);
	const source = new SshLogSource({
		alias: "cv2026",
		sources: [journalSource()],
		maxBytes: 1024,
		runner,
	});
	const result = await source.tail({ lines: 10 });
	assert.equal(result.truncated, true);
	assert.match(result.text, /\[truncated\] 输出超过/);
});

test("buildTailFilesCommand / buildJournalCommand：pattern 用 grep -F 固定串过滤", () => {
	const tail = buildTailFilesCommand(["/var/log/a.log"], 20, "OOM");
	assert.match(tail, /\| grep -i -F -- 'OOM' \|\| true/);

	const journal = buildJournalCommand(journalSource(), 20, null, "err", "CUDA");
	assert.match(journal ?? "", /-p err/);
	assert.match(journal ?? "", /\| grep -i -F -- 'CUDA' \|\| true/);

	const unsafe = buildTailFilesCommand(["/var/log/a.log"], 20, "x' ; rm -rf /");
	assert.doesNotMatch(unsafe, /rm -rf/);

	const pidJournal = buildJournalPidCommand(4242, 20, "-30min", "warning", "CUDA");
	assert.match(pidJournal, /journalctl _PID=4242/);
	assert.match(pidJournal, /-p warning/);
	assert.match(pidJournal, /--since '-30min'/);
	assert.match(pidJournal, /\| grep -i -F -- 'CUDA' \|\| true/);
});

test("buildPidFilesCommand / parsePidFiles：只保留日志类普通文件，丢弃 pipe/socket", () => {
	assert.equal(buildPidFilesCommand(4242), "ls -l /proc/4242/fd/ 2>&1");
	const parsed = parsePidFiles(
		[
			"total 0",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 0 -> /dev/pts/1",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 1 -> /home/lab/data/exp3/train.log",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 2 -> /home/lab/data/exp3/ckpt-100.pt (deleted)",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 3 -> /home/lab/data/exp3/run.out",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 4 -> pipe:[123]",
			"lrwx------ 1 lab lab 64 Dec  4 07:00 5 -> /home/lab/data/exp3/model.pt",
			"ls: cannot open directory '/proc/999/fd/': Permission denied",
		].join("\n"),
	);
	assert.deepEqual(parsed.files, ["/home/lab/data/exp3/train.log", "/home/lab/data/exp3/run.out"]);
	assert.match(parsed.errors[0] ?? "", /Permission denied/);
});

test("tail(pid)：/proc/<pid>/fd + journalctl _PID，按选择器输出", async () => {
	const runner = queuedRunner([
		{
			stdout:
				"lrwx------ 1 lab lab 64 Dec  4 07:00 1 -> /home/lab/data/exp3/train.log\n" +
				"lrwx------ 1 lab lab 64 Dec  4 07:00 2 -> /home/lab/data/exp3/model.pt\n",
			stderr: "",
			code: 0,
		},
		{ stdout: "=== /home/lab/data/exp3/train.log ===\nstep=100 loss=0.4\n", stderr: "", code: 0 },
		{ stdout: "2026-12-04T07:00:00Z train[4242]: started\n", stderr: "", code: 0 },
	]);
	const source = new SshLogSource({ alias: "cv2026", sources: [filesSource()], runner });
	const result = await source.tail({ pid: 4242, lines: 40 });
	assert.match(result.text, /=== \[pid:4242\] \/proc\/4242\/fd ===/);
	assert.match(result.text, /step=100/);
	assert.match(result.text, /=== \[pid:4242\] journalctl _PID=4242 ===/);
	assert.match(result.text, /train\[4242\]: started/);
	assert.equal(runner.commands[1]?.includes("/home/lab/data/exp3/train.log"), true);
	assert.doesNotMatch(runner.commands[1] ?? "", /model\.pt/, "checkpoint 不应被 tail");
});

test("list(pid)：返回打开的文件与 journal 选择器", async () => {
	const runner = queuedRunner([
		{
			stdout: "lrwx------ 1 lab lab 64 Dec  4 07:00 1 -> /home/lab/data/exp3/train.log\n",
			stderr: "",
			code: 0,
		},
	]);
	const source = new SshLogSource({ alias: "cv2026", sources: [filesSource()], runner });
	const descriptors = await source.list({ pid: 4242 });
	assert.equal(descriptors[0]?.kind, "pid");
	assert.equal(descriptors[0]?.path, "/home/lab/data/exp3/train.log");
	assert.equal(descriptors[1]?.label, "journalctl _PID=4242");
});

test("limit：pid 查询路径权限错误会作为 error 文本返回", async () => {
	const runner = queuedRunner([
		{ stdout: "ls: cannot open directory '/proc/999/fd/': Permission denied\n", stderr: "", code: 2 },
		{ stdout: "", stderr: "journalctl: no entries", code: 0 },
	]);
	// journal 命令会被执行；上一个 runner 队列只有两项，第三个返回空
	const source = new SshLogSource({ alias: "cv2026", sources: [filesSource()], runner });
	const result = await source.tail({ pid: 999, lines: 20 });
	assert.match(result.text, /Permission denied/);
	assert.match(result.text, /没有可读的日志文件/);
});

test("兼容旧配置：paths + includeKernelLog 等价于 files + kernel 源", async () => {
	const runner = queuedRunner([
		{ stdout: "=== ~/data/a.log ===\nold-line\n", stderr: "", code: 0 },
	]);
	const source = new SshLogSource({
		alias: "cv2026",
		paths: ["~/data/a.log"],
		includeKernelLog: false,
		runner,
	});
	const result = await source.tail({ lines: 20 });
	assert.match(result.text, /=== \[files\] files ~\/data\/a\.log ===/);
	assert.match(result.text, /old-line/);
	assert.equal(runner.commands.length, 1, "不应执行 find/journal");
});
