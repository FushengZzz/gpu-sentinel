// config.ts 单测（M1-T2 验收：非法配置可读报错；必填/默认值覆盖）

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConfigError, loadConfig, parseConfig } from "../src/config.js";

const minimal = {
	model: { chat: "deepseek-flash", diagnostic: "deepseek-flash" },
	metrics: { source: "synthetic" },
};

test("最小合法配置 → 全部默认值生效", () => {
	const cfg = parseConfig(minimal);
	assert.equal(cfg.patrol.intervalMs, 60_000);
	assert.equal(cfg.patrol.aggregateWindowMs, 120_000);
	assert.equal(cfg.patrol.aggregateHits, 3);
	assert.equal(cfg.incident.maxTurns, 10, "诊断子代理默认 10 轮工具");
	assert.equal(cfg.lifecycle.recoveryQuietMs, 360_000, "默认 = 3 × aggregateWindowMs");
	assert.equal(cfg.lifecycle.dismissSuppressMs, 21_600_000, "默认抑制 6 小时");
	assert.equal(cfg.lifecycle.actionVerifyMs, 180_000, "默认动作后验证 = 3 × intervalMs");
	assert.equal(cfg.rules.diskFullPct, 90);
	assert.equal(cfg.rules.gpuLeakMinIdleMinutes, 60);
	assert.deepEqual(cfg.rules.watchProcesses, []);
	assert.deepEqual(cfg.rules.watchUnits, []);
	assert.equal(cfg.logs.errorScan.enabled, true);
	assert.equal(cfg.logs.errorScan.lines, 200);
	assert.equal(cfg.logs.errorScan.since, "-10min");
	assert.deepEqual(cfg.logs.errorScan.patterns, []);
	assert.equal(cfg.logs.errorScan.intervalMs, 300_000);
	assert.equal(cfg.approval.deadlineMs, 86_400_000);
	assert.deepEqual(cfg.approval.allowKillPatterns, []);
	assert.deepEqual(cfg.approval.cleanDirs, []);
	assert.deepEqual(cfg.services, [], "默认没有可重启服务");
	assert.equal(cfg.notify.webhookUrl, "");
	assert.equal(cfg.notify.localFallback, true);
	assert.equal(cfg.server.port, 4780);
});

test("watchUnits / logs.errorScan：显式值透传；非法 unit/since 报错", () => {
	const cfg = parseConfig({
		...minimal,
		rules: { watchUnits: ["redis-server.service"] },
		logs: {
			errorScan: { enabled: false, lines: 50, since: "-5min", patterns: ["CUDA out of memory"] },
		},
	});
	assert.deepEqual(cfg.rules.watchUnits, ["redis-server.service"]);
	assert.deepEqual(cfg.logs.errorScan, {
		enabled: false,
		lines: 50,
		since: "-5min",
		patterns: ["CUDA out of memory"],
		intervalMs: 300_000,
	});

	assert.throws(
		() => parseConfig({ ...minimal, rules: { watchUnits: ["bad;unit"] } }),
		(err: unknown) => err instanceof ConfigError && /watchUnits/.test(err.message),
	);
	assert.throws(
		() => parseConfig({ ...minimal, logs: { errorScan: { since: "5min" } } }),
		(err: unknown) => err instanceof ConfigError && /errorScan\.since/.test(err.message),
	);
});

test("services：默认值与显式值", () => {
	const cfg = parseConfig({
		...minimal,
		rules: { watchProcesses: ["^redis-server"] },
		services: [{ id: "redis", unit: "redis-server.service", watchPattern: "^redis-server" }],
	});
	assert.equal(cfg.services.length, 1);
	const service = cfg.services[0]!;
	assert.equal(service.id, "redis");
	assert.equal(service.scope, "system");
	assert.equal(service.restartable, true);
	assert.deepEqual(service.restartOn, ["failed"]);
	assert.equal(service.startupGraceMs, 5_000);
	assert.equal(service.health.kind, "systemd-active");
	assert.equal(service.maxAttemptsPerIncident, 1);
	assert.equal(service.cooldownMs, 1_800_000);
});

test("services：watchPattern 必须出现在 watchProcesses；重复 pattern 拒绝", () => {
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				rules: { watchProcesses: ["python.*train"] },
				services: [{ id: "redis", unit: "redis.service", watchPattern: "^redis-server" }],
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /watchPattern/);
			return true;
		},
	);

	assert.throws(
		() =>
			parseConfig({
				...minimal,
				rules: { watchProcesses: ["^redis-server"] },
				services: [
					{ id: "redis-a", unit: "redis-a.service", watchPattern: "^redis-server" },
					{ id: "redis-b", unit: "redis-b.service", watchPattern: "^redis-server" },
				],
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /共享 watchPattern/);
			return true;
		},
	);
});

test("services：unit/id 不安全字符拒绝", () => {
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				rules: { watchProcesses: ["^redis-server"] },
				services: [{ id: "redis", unit: "redis; rm -rf /", watchPattern: "^redis-server" }],
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /unit/);
			return true;
		},
	);
});

test("完整配置 → 逐字透传", () => {
	const cfg = parseConfig({
		model: { chat: "deepseek-v4-pro", diagnostic: "deepseek-flash" },
		patrol: { intervalMs: 30_000, aggregateWindowMs: 60_000, aggregateHits: 5 },
		rules: { diskFullPct: 85, watchProcesses: ["python.*train", "java.*spark"] },
		approval: { deadlineMs: 3_600_000, allowKillPatterns: ["^python"], cleanDirs: [{ path: "/tmp/x", minAgeDays: 1 }] },
		metrics: { source: "ssh", ssh: { host: "gpu01", user: "sentry", port: 2222 } },
		notify: { webhookUrl: "https://example/hook", localFallback: false },
		server: { port: 8080 },
	});
	assert.equal(cfg.model.chat, "deepseek-v4-pro");
	assert.equal(cfg.patrol.intervalMs, 30_000);
	assert.equal(cfg.rules.diskFullPct, 85);
	assert.deepEqual(cfg.rules.watchProcesses, ["python.*train", "java.*spark"]);
	assert.equal(cfg.approval.deadlineMs, 3_600_000);
	assert.deepEqual(cfg.approval.cleanDirs, [{ path: "/tmp/x", minAgeDays: 1 }]);
	assert.equal(cfg.metrics.source, "ssh");
	assert.equal(cfg.metrics.ssh?.port, 2222);
	assert.equal(cfg.notify.localFallback, false);
	assert.equal(cfg.server.port, 8080);
});

test("ssh：alias 模式 + 日志路径（真实服务器推荐写法）", () => {
	const cfg = parseConfig({
		...minimal,
		metrics: {
			source: "ssh",
			ssh: { alias: "cv2026", logPaths: ["~/data/exp3/train.log"], includeKernelLog: false },
		},
	});
	assert.equal(cfg.metrics.ssh?.alias, "cv2026");
	assert.deepEqual(cfg.metrics.ssh?.logPaths, ["~/data/exp3/train.log"]);
	assert.equal(cfg.metrics.ssh?.includeKernelLog, false);
	assert.equal(cfg.metrics.ssh?.port, 22);
});

test("ssh：host/user 模式默认读取内核日志、无日志文件", () => {
	const cfg = parseConfig({
		...minimal,
		metrics: { source: "ssh", ssh: { host: "gpu01.lab", user: "labuser" } },
	});
	assert.deepEqual(cfg.metrics.ssh?.logPaths, []);
	assert.equal(cfg.metrics.ssh?.includeKernelLog, true);
});

test("越界阈值 → 可读错误且指明字段路径", () => {
	assert.throws(() => parseConfig({ ...minimal, rules: { diskFullPct: 150 } }), (err: unknown) => {
		assert.ok(err instanceof ConfigError);
		assert.match(err.message, /diskFullPct/);
		return true;
	});
});

test("缺必填字段 model.chat → 报错指明字段", () => {
	assert.throws(() => parseConfig({ model: { diagnostic: "x" }, metrics: { source: "synthetic" } }), (err: unknown) => {
		assert.ok(err instanceof ConfigError);
		assert.match(err.message, /chat/);
		return true;
	});
});

test("非法 source 枚举 → 报错指明字段", () => {
	assert.throws(() => parseConfig({ model: { chat: "a", diagnostic: "b" }, metrics: { source: "kafka" } }), (err: unknown) => {
		assert.ok(err instanceof ConfigError);
		assert.match(err.message, /source/);
		return true;
	});
});

test("lifecycle：显式值透传；recoveryQuietMs 不能小于巡检间隔", () => {
	const cfg = parseConfig({
		...minimal,
		patrol: { intervalMs: 30_000, aggregateWindowMs: 60_000, aggregateHits: 3 },
		lifecycle: { recoveryQuietMs: 90_000, dismissSuppressMs: 3_600_000, actionVerifyMs: 45_000 },
	});
	assert.equal(cfg.lifecycle.recoveryQuietMs, 90_000);
	assert.equal(cfg.lifecycle.dismissSuppressMs, 3_600_000);
	assert.equal(cfg.lifecycle.actionVerifyMs, 45_000);

	assert.throws(
		() =>
			parseConfig({
				...minimal,
				patrol: { intervalMs: 60_000 },
				lifecycle: { recoveryQuietMs: 30_000 },
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /recoveryQuietMs/);
			return true;
		},
	);
});

test("lifecycle：actionVerifyMs 不能小于巡检间隔", () => {
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				patrol: { intervalMs: 60_000 },
				lifecycle: { actionVerifyMs: 30_000 },
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /actionVerifyMs/);
			return true;
		},
	);
});

test("logs：命名源解析与默认值", () => {
	const cfg = parseConfig({
		...minimal,
		metrics: { source: "ssh", ssh: { alias: "cv2026" } },
		logs: {
			maxTotalLines: 80,
			sources: [
				{ name: "train", kind: "files", roots: ["~/data"], patterns: ["*.log"], maxFiles: 2 },
				{ name: "kernel", kind: "journal", kernel: true, since: "-30min" },
			],
		},
	});
	assert.equal(cfg.logs.maxTotalLines, 80);
	assert.equal(cfg.logs.sources.length, 2);
	const files = cfg.logs.sources[0];
	assert.equal(files?.name, "train");
	assert.equal(files?.maxDepth, 4, "默认 maxDepth");
	assert.equal(files?.maxAgeMinutes, 0);
	const kernel = cfg.logs.sources[1];
	assert.equal(kernel?.kernel, true);
	assert.equal(kernel?.since, "-30min");
});

test("logs：旧 metrics.ssh.logPaths 自动生成兼容源", () => {
	const cfg = parseConfig({
		...minimal,
		metrics: {
			source: "ssh",
			ssh: { alias: "cv2026", logPaths: ["~/data/a.log"], includeKernelLog: true },
		},
	});
	assert.deepEqual(
		cfg.logs.sources.map((source) => source.name),
		["files", "kernel"],
	);
	assert.deepEqual(cfg.logs.sources[0]?.paths, ["~/data/a.log"]);
});

test("logs：非法配置在启动时报错（重复名 / 不安全路径 / journal 缺选择器）", () => {
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				metrics: { source: "ssh", ssh: { alias: "cv2026" } },
				logs: {
					sources: [
						{ name: "a", kind: "files", roots: ["~/data"] },
						{ name: "a", kind: "journal", kernel: true },
					],
				},
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /名称重复/);
			return true;
		},
	);
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				metrics: { source: "ssh", ssh: { alias: "cv2026" } },
				logs: { sources: [{ name: "a", kind: "files", roots: ["/data; rm -rf /"] }] },
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /不安全路径/);
			return true;
		},
	);
	assert.throws(
		() =>
			parseConfig({
				...minimal,
				metrics: { source: "ssh", ssh: { alias: "cv2026" } },
				logs: { sources: [{ name: "j", kind: "journal" }] },
			}),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /kernel:true|unit/);
			return true;
		},
	);
});

test("source=ssh 但缺 ssh 连接信息 → 报错", () => {
	assert.throws(
		() => parseConfig({ model: { chat: "a", diagnostic: "b" }, metrics: { source: "ssh" } }),
		(err: unknown) => {
			assert.ok(err instanceof ConfigError);
			assert.match(err.message, /metrics\.ssh/);
			return true;
		},
	);
});

test("loadConfig：临时文件可读；坏 JSON 报可读错误；CONFIG_PATH 生效", () => {
	const dir = mkdtempSync(join(tmpdir(), "sentinel-config-"));
	const goodPath = join(dir, "good.json");
	writeFileSync(goodPath, JSON.stringify(minimal), "utf8");
	const cfg = loadConfig(goodPath);
	assert.equal(cfg.patrol.intervalMs, 60_000);

	const badPath = join(dir, "bad.json");
	writeFileSync(badPath, "{ not json", "utf8");
	assert.throws(() => loadConfig(badPath), (err: unknown) => {
		assert.ok(err instanceof ConfigError);
		assert.match(err.message, /JSON/);
		return true;
	});

	const envPath = join(dir, "via-env.json");
	writeFileSync(envPath, JSON.stringify(minimal), "utf8");
	process.env.CONFIG_PATH = envPath;
	try {
		assert.equal(loadConfig().server.port, 4780);
	} finally {
		delete process.env.CONFIG_PATH;
	}
});
