// local 数据源测试（不依赖本机 df/systemd；注入 runner 验证复用逻辑）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.js";
import { createLogSource, createMetricsSource } from "../src/metrics/index.js";
import { LocalLogSource, LocalMetricsSource } from "../src/metrics/local.js";
import type { CommandResult, CommandRunner } from "../src/metrics/ssh.js";
import type { LogSourceConfig } from "../src/metrics/logs.js";

function ok(stdout: string): CommandResult {
	return { stdout, stderr: "", code: 0 };
}

function fakeRunner(outputs: Record<string, CommandResult>): CommandRunner {
	return {
		async run(command) {
			for (const [prefix, output] of Object.entries(outputs)) {
				if (command.includes(prefix)) return output;
			}
			return { stdout: "", stderr: "", code: 1 };
		},
	};
}

const kernelSource: LogSourceConfig = {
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
};

test("LocalMetricsSource：复用 SSH 命令/解析，name=local", async () => {
	const runner = fakeRunner({
		"df -P -B1": ok("Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 1000 900 100 90% /\n"),
		"nvidia-smi": ok("0, 1000, 2000, 50\n"),
		"ps -eo": ok("123 lab S python train.py --gpu 0\n"),
		"journalctl -k": ok("Out of memory: Killed process 55 (python)\n"),
	});
	const source = new LocalMetricsSource({ runner });
	const snapshot = await source.snapshot();
	assert.equal(source.name, "local");
	assert.equal(snapshot.disks[0]?.mount, "/");
	assert.equal(snapshot.disks[0]?.usedPct, 90);
	assert.equal(snapshot.gpus[0]?.index, 0);
	assert.equal(snapshot.processes[0]?.pid, 123);
	assert.equal(snapshot.oomEvents.length, 1);
});

test("LocalMetricsSource：核心命令失败时报“本地采集失败”", async () => {
	const runner = fakeRunner({
		"df -P -B1": { stdout: "", stderr: "df failed", code: 1 },
		"ps -eo": ok(""),
	});
	const source = new LocalMetricsSource({ runner });
	await assert.rejects(() => source.snapshot(), /本地采集失败/);
});

test("LocalLogSource：journal 源走本地 runner，name=local", async () => {
	const runner = fakeRunner({
		"journalctl -k": ok("2026-12-04T00:00:00Z kernel: test line\n"),
	});
	const logs = new LocalLogSource({ sources: [kernelSource], maxTotalLines: 20, maxBytes: 8192, runner });
	assert.equal(logs.name, "local");
	const result = await logs.tail({ source: "kernel", lines: 5 });
	assert.match(result.text, /test line/);
	assert.equal(result.sources[0]?.name, "kernel");
});

test("config：metrics.source=local 不需要 ssh；默认日志源是 kernel", () => {
	const cfg = parseConfig({
		model: { chat: "deepseek-flash", diagnostic: "deepseek-flash" },
		metrics: { source: "local" },
	});
	assert.equal(cfg.metrics.source, "local");
	assert.equal(cfg.metrics.ssh, undefined);
	assert.deepEqual(
		cfg.logs.sources.map((source) => ({ name: source.name, kernel: source.kernel })),
		[{ name: "kernel", kernel: true }],
	);
	assert.equal(createMetricsSource(cfg).name, "local");
	assert.equal(createLogSource(cfg).name, "local");
});
