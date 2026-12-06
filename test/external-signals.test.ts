// 外部信号：日志错误 + systemd failed。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogDescriptor, LogResult, LogSource } from "../src/metrics/logs.js";
import { LogErrorScanner } from "../src/metrics/log-scan.js";
import { SystemdScanner } from "../src/metrics/systemd-scan.js";
import { evaluateExternal, type ExternalSignals } from "../src/rules/external.js";
import type { ServiceController } from "../src/tools/services.js";

function descriptor(name = "app"): LogDescriptor {
	return {
		name,
		kind: "files",
		label: `/data/${name}.log`,
		detail: null,
		path: `/data/${name}.log`,
		size: 100,
		mtime: 1,
		readable: true,
	};
}

function fakeLogs(text: string, options?: { name?: string; readable?: boolean }): LogSource {
	const name = options?.name ?? "test";
	return {
		name,
		list: async () => [descriptor()],
		tail: async (): Promise<LogResult> => ({
			text,
			sources: [{ ...descriptor(), readable: options?.readable ?? true }],
			truncated: false,
			lines: text.split("\n").length,
		}),
	};
}

const scanOptions = { enabled: true, lines: 100, since: "-10min", patterns: [] as string[] };

test("LogErrorScanner：CUDA OOM 命中稳定 pattern id，并记录 observable source", async () => {
	const scanner = new LogErrorScanner(
		fakeLogs("=== /data/app.log ===\n2026-12-05 CUDA out of memory. Tried to allocate\n"),
		scanOptions,
	);
	const result = await scanner.scan();
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0]?.pattern, "cuda_oom");
	assert.equal(result.errors[0]?.severity, 3);
	assert.deepEqual(result.observedSources, ["app"]);
});

test("LogErrorScanner：同一 source+pattern 只产出一条；标题行不匹配；自定义模式按固定子串", async () => {
	const scanner = new LogErrorScanner(
		fakeLogs("=== CUDA out of memory ===\nmy custom boom\nmy custom boom again\n"),
		{ ...scanOptions, patterns: ["custom boom"] },
	);
	const result = await scanner.scan();
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0]?.pattern, "custom boom");
	assert.equal(result.errors[0]?.severity, 2);
});

test("LogErrorScanner：游标吃掉旧错误行；新错误行才再次触发", async () => {
	let text = "2026-12-05T10:00:00Z CUDA out of memory. Tried to allocate\n";
	const logs: LogSource = {
		name: "test",
		list: async () => [descriptor()],
		tail: async () => ({
			text,
			sources: [descriptor()],
			truncated: false,
			lines: 1,
		}),
	};
	const scanner = new LogErrorScanner(logs, { ...scanOptions, intervalMs: 0 });
	const first = await scanner.scan();
	assert.equal(first.errors.length, 1);
	const second = await scanner.scan(first.logCursor);
	assert.deepEqual(second.errors, [], "旧错误行在游标里，不能反复命中");

	text += "2026-12-05T10:01:00Z CUDA out of memory. Tried to allocate\n";
	const third = await scanner.scan(second.logCursor);
	assert.equal(third.errors.length, 1, "新错误行仍应触发");
});

test("LogErrorScanner：节流期间不复用旧 errors，但仍保留 observable source", async () => {
	const scanner = new LogErrorScanner(fakeLogs("2026-12-05 CUDA out of memory"), {
		...scanOptions,
		intervalMs: 300_000,
	});
	const first = await scanner.scan();
	assert.equal(first.errors.length, 1);
	const second = await scanner.scan(first.logCursor);
	assert.deepEqual(second.errors, [], "节流期间不能把旧错误再报一次");
	assert.deepEqual(second.observedSources, ["app"]);
});

test("LogErrorScanner：synthetic 不扫描；禁用时返回空", async () => {
	const synthetic = await new LogErrorScanner(fakeLogs("CUDA out of memory", { name: "synthetic" }), scanOptions).scan();
	assert.deepEqual(synthetic.errors, []);
	assert.deepEqual(synthetic.observedSources, []);

	const disabled = await new LogErrorScanner(fakeLogs("CUDA out of memory"), { ...scanOptions, enabled: false }).scan();
	assert.deepEqual(disabled.errors, []);
});

test("SystemdScanner：failed 产出 signal，active 只算 observable，unknown 记录错误", async () => {
	const controller: ServiceController = {
		remote: false,
		inspect: async ({ unit }) =>
			unit === "bad.service"
				? { state: "failed", subState: "failed", result: "exit-code", checkedAt: 1 }
				: unit === "ok.service"
					? { state: "active", subState: "running", result: "success", checkedAt: 1 }
					: { state: "unknown", subState: "", result: "permission denied", checkedAt: 1 },
		restart: async () => ({ ok: true, detail: "x" }),
		health: async () => ({ ok: true, detail: "x" }),
	};
	const result = await new SystemdScanner(controller, ["bad.service", "ok.service", "missing.service"]).scan();
	assert.equal(result.signals.length, 2);
	assert.equal(result.signals[0]?.state, "failed");
	assert.deepEqual(result.observedUnits, ["bad.service", "ok.service"]);
	assert.match(result.errorsFromScan.join("\n"), /missing\.service/);
});

test("evaluateExternal：只把 failed unit 和日志命中转成 Finding", () => {
	const signals: ExternalSignals = {
		systemd: [
			{ unit: "bad.service", state: "failed", subState: "failed", result: "exit-code" },
			{ unit: "ok.service", state: "active", subState: "running", result: "success" },
		],
		logErrors: [{ source: "app", pattern: "cuda_oom", severity: 3, line: "CUDA out of memory" }],
		observedUnits: ["bad.service", "ok.service"],
		observedLogSources: ["app"],
		errors: [],
	};
	const findings = evaluateExternal(signals, { diskFullPct: 90, watchProcesses: [], watchUnits: ["bad.service"] });
	assert.equal(findings.length, 2);
	const systemd = findings.find((finding) => finding.kind === "systemd_failed");
	assert.equal(systemd?.fingerprint, "systemd_failed:bad.service");
	assert.equal(systemd?.target?.unit, "bad.service");
	const log = findings.find((finding) => finding.kind === "log_error");
	assert.equal(log?.fingerprint, "log_error:app:cuda_oom");
	assert.equal(log?.target?.logSource, "app");
});
