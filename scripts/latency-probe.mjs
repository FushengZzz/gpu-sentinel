// 单次「巡检升级 → 诊断报告落账」时延探针。
//
// 用法（每个样本一个独立进程/独立 STORAGE_PATH）：
//   CONFIG_PATH=... STORAGE_PATH=... node scripts/latency-probe.mjs
//
// 指标严格取自台账：reportedAt - openedAt，和 --status 的 avgTimeToReportMs 同口径。
// 脚本不启动 HTTP 审批通道；诊断报告一旦落账就退出，避免等待后续人工审批。

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dist = process.env.SENTRY_DIST ?? "./dist";
const load = (name) => import(pathToFileURL(resolve(dist, name)).href);

const { loadConfig } = await load("config.js");
const { loadEnvFile } = await load("env.js");
const { openSentryHarness } = await load("harness.js");
const { createSentryModels } = await load("models.js");
const { Ledger } = await load("ledger.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const timeoutMs = Number.parseInt(process.env.LATENCY_TIMEOUT_MS ?? "90000", 10);
const pollMs = 200;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

try {
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const notifier = {
		async send() {
			return { delivered: false, note: "latency-probe" };
		},
	};

	const stack = await openSentryHarness(config, models, BACKGROUND_CONTEXT, { notifier });
	const { harness, root, patrol } = stack;
	harness.resume();
	await patrol.ensureStarted(harness, root, config, BACKGROUND_CONTEXT);

	const deadline = Date.now() + timeoutMs;
	let ledger;
	let incident;
	while (Date.now() < deadline) {
		ledger = await harness.snapshot(Ledger, root.id, BACKGROUND_CONTEXT);
		incident = ledger?.incidents.find((item) => item.reportedAt !== null);
		if (incident !== undefined) break;
		await sleep(pollMs);
	}

	if (incident === undefined) {
		const current = ledger?.incidents.map((item) => ({
			id: item.id,
			fingerprint: item.fingerprint,
			status: item.status,
			openedAt: item.openedAt,
			reportedAt: item.reportedAt,
		})) ?? [];
		console.log(`LATENCY_RESULT ${JSON.stringify({ ok: false, timeoutMs, incidents: current })}`);
		process.exit(1);
	}

	const result = {
		ok: true,
		storage: process.env.STORAGE_PATH,
		incidentId: incident.id,
		fingerprint: incident.fingerprint,
		status: incident.status,
		openedAt: incident.openedAt,
		reportedAt: incident.reportedAt,
		durationMs: incident.reportedAt - incident.openedAt,
		degraded: (incident.reportSummary ?? "").includes("[降级诊断"),
	};
	console.log(`LATENCY_RESULT ${JSON.stringify(result)}`);
	await Promise.race([harness.close(BACKGROUND_CONTEXT), sleep(3000)]);
	process.exit(0);
} catch (error) {
	console.error("LATENCY_ERROR", error);
	process.exit(1);
}
