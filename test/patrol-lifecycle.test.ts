// 巡检生命周期集成测试（M4）：自动结案、抑制窗口、释放、持续命中不误关。
//
// 用真实的 patrol 任务 + MemoryStorage + 短周期（20ms），分诊任务替换成立即完成的桩：
// 本测试只验证巡检/台账的生命周期，不关心诊断内容。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	createRegistry,
	defineExtension,
	defineTask,
	Harness,
	MemoryStorage,
	type Task,
} from "@earendil-works/pi-durable";
import { Ledger, openIncident, summarize, transitionIncident, type LedgerState } from "../src/ledger.js";
import { dismissInLedger, releaseInLedger, retryInLedger } from "../src/lifecycle.js";
import type { MetricsSnapshot, MetricsSource } from "../src/metrics/types.js";
import type { ExternalSignals } from "../src/rules/external.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";
import { createPatrolTask } from "../src/tasks/patrol.js";
import type { IncidentInput, IncidentResult, IncidentState } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;
const INTERVAL_MS = 20;
const QUIET_MS = 50;

/** 可手动改磁盘读数的指标源：比剧本文件更直接地控制"故障出现/消失"。 */
function manualSource(): { source: MetricsSource; setDisk(pct: number): void } {
	let usedPct = 96;
	let tick = 0;
	let last: MetricsSnapshot | null = null;
	return {
		source: {
			name: "test-manual",
			async snapshot() {
				last = {
					at: Date.now(),
					tick: tick++,
					disks: [{ mount: "/data", usedPct }],
					gpus: [{ index: 0, memUsedMiB: 1000, memTotalMiB: 20_000, utilPct: 50 }],
					processes: [{ pid: 100, user: "lab", cmd: "python train.py", state: "running" }],
					oomEvents: [],
				};
				return last;
			},
			last: () => last,
		},
		setDisk: (pct: number) => {
			usedPct = pct;
		},
	};
}

function recordingNotifier(): { notifier: Notifier; events: NotifyEvent[] } {
	const events: NotifyEvent[] = [];
	return {
		events,
		notifier: {
			send: async (event) => {
				events.push(event);
				return { delivered: true, note: "test" };
			},
		},
	};
}

/** 分诊桩：立刻完成，避免测试依赖真实模型。 */
const NoopIncident = defineTask<IncidentInput, { phase: "done" }, null>({
	name: "test.noop-incident",
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: async (_task, runtime, ctx) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
		},
	},
	abort: async (_task, runtime, ctx) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
	},
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (await condition()) return;
		await sleep(10);
	}
	throw new Error("waitFor 超时");
}

test("巡检采集失败：退避重试、不 faulted、连续失败发 system 通知", async () => {
	const base = manualSource();
	let remainingFailures = 3;
	const flaky: MetricsSource = {
		name: "test-flaky",
		async snapshot() {
			if (remainingFailures > 0) {
				remainingFailures -= 1;
				throw new Error("simulated SSH down");
			}
			return await base.source.snapshot();
		},
		last: () => base.source.last(),
	};

	const { notifier, events } = recordingNotifier();
	const patrol = createPatrolTask({
		getMetrics: () => flaky,
		incidentTask: NoopIncident as unknown as Task<IncidentInput, IncidentState, IncidentResult, object>,
		notifier,
		rules: { diskFullPct: 90, watchProcesses: [] },
		aggregation: { windowMs: 80, hitsNeeded: 2 },
		recoveryQuietMs: QUIET_MS,
	});

	const registry = createRegistry();
	registry.install(patrol.extension);
	registry.install(defineExtension({ name: "test-noop", tasks: [NoopIncident] }));

	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		await root.commit(
			(tx) =>
				tx.createTask(
					patrol.task,
					{ intervalMs: INTERVAL_MS },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();

		// 3 次失败后恢复；巡检应继续跑并开单，而不是 faulted
		await waitFor(async () => {
			const ledger = await harness.snapshot(Ledger, root.id, context);
			return (ledger?.incidents.length ?? 0) === 1;
		});

		assert.ok(
			events.some((event) => event.kind === "system" && event.title.includes("巡检采集连续失败")),
			"连续失败应发 system 通知",
		);

		const inspection = await harness.inspect(context);
		const task = inspection.tasks.find((candidate) => candidate.record.kind === "sentry.patrol");
		assert.ok(task !== undefined);
		assert.notEqual(task.record.state.status, "terminal", "采集失败不应让巡检进入终态");
		const checkpoint = (task.record.state as { checkpoint?: { failures?: number } }).checkpoint;
		assert.equal(checkpoint?.failures ?? 0, 0, "成功后失败计数应清零");
	} finally {
		await harness.close(context);
	}
});

test("外部信号：systemd failed 开单；探测到 active 后按 quiet 自动结案", async () => {
	const { source, setDisk } = manualSource();
	setDisk(50); // 只让 systemd 信号产生 finding
	const { notifier } = recordingNotifier();
	let systemdState: "failed" | "active" = "failed";
	const scanExternal = async (): Promise<ExternalSignals> => ({
		systemd: [
			{ unit: "app.test.service", state: systemdState, subState: systemdState, result: systemdState === "failed" ? "exit-code" : "success" },
		],
		logErrors: [],
		observedUnits: ["app.test.service"],
		observedLogSources: [],
		errors: [],
	});
	const patrol = createPatrolTask({
		getMetrics: () => source,
		incidentTask: NoopIncident as unknown as Task<IncidentInput, IncidentState, IncidentResult, object>,
		notifier,
		rules: { diskFullPct: 90, watchProcesses: [], watchUnits: ["app.test.service"] },
		aggregation: { windowMs: 80, hitsNeeded: 2 },
		recoveryQuietMs: QUIET_MS,
		scanExternal,
	});
	const registry = createRegistry();
	registry.install(patrol.extension);
	registry.install(defineExtension({ name: "test-noop", tasks: [NoopIncident] }));
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		await root.commit(
			(tx) =>
				tx.createTask(
					patrol.task,
					{ intervalMs: INTERVAL_MS },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();
		const snapshot = async (): Promise<LedgerState> =>
			(await harness.snapshot(Ledger, root.id, context)) ?? { incidents: [], suppressions: [] };

		await waitFor(async () => (await snapshot()).incidents.length === 1);
		const incident = (await snapshot()).incidents[0];
		assert.equal(incident?.kind, "systemd_failed");
		assert.equal(incident?.unit, "app.test.service");
		assert.equal(incident?.status, "open");

		systemdState = "active";
		await waitFor(async () => (await snapshot()).incidents[0]?.status === "closed");
	} finally {
		await harness.close(context);
	}
});

test("处置后验证：applied 到期仍命中 → unresolved + escalation → retry 后下一拍开新单", async () => {
	const { source } = manualSource(); // 磁盘持续 96%
	const { notifier, events } = recordingNotifier();
	const patrol = createPatrolTask({
		getMetrics: () => source,
		incidentTask: NoopIncident as unknown as Task<IncidentInput, IncidentState, IncidentResult, object>,
		notifier,
		rules: { diskFullPct: 90, watchProcesses: [] },
		aggregation: { windowMs: 80, hitsNeeded: 2 },
		recoveryQuietMs: QUIET_MS,
	});
	const registry = createRegistry();
	registry.install(patrol.extension);
	registry.install(defineExtension({ name: "test-noop", tasks: [NoopIncident] }));
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	const root = await harness.root(context);
	const snapshot = async (): Promise<LedgerState> =>
		(await harness.snapshot(Ledger, root.id, context)) ?? { incidents: [], suppressions: [] };

	try {
		// 预置一张"动作已执行、验证时间已到"的单；现场仍在命中。
		const now = Date.now();
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			const incident = openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: now - 1_000,
			});
			transitionIncident(ledger, incident.id, "reported", { reportSummary: "x", at: now - 900 });
			transitionIncident(ledger, incident.id, "applied", {
				at: now - 800,
				lastActionAt: now - 800,
				verifyAt: now - 1,
			});
		}, context);
		await root.commit(
			(tx) =>
				tx.createTask(
					patrol.task,
					{ intervalMs: INTERVAL_MS },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();

		await waitFor(async () => (await snapshot()).incidents[0]?.status === "unresolved");
		assert.ok(
			events.some((event) => event.kind === "escalation" && event.title.includes("处置后未恢复")),
			"验证失败应发 escalation",
		);
		await sleep(80);
		assert.equal((await snapshot()).incidents.length, 1, "unresolved 期间不得自动重开/重复动作");

		// 人确认后 retry：关掉旧单，下一拍允许重新开单。
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			retryInLedger(ledger, "inc-1", Date.now());
		}, context);
		await waitFor(async () => (await snapshot()).incidents.length === 2);
		assert.equal((await snapshot()).incidents[1]?.status, "open");
		assert.equal((await snapshot()).incidents[0]?.status, "closed");
	} finally {
		await harness.close(context);
	}
});

test("巡检生命周期：开单 → 持续命中不误关 → dismiss 抑制 → release 再开单 → 恢复自动结案", async () => {
	const { source, setDisk } = manualSource();
	const { notifier, events } = recordingNotifier();

	const patrol = createPatrolTask({
		getMetrics: () => source,
		incidentTask: NoopIncident as unknown as Task<IncidentInput, IncidentState, IncidentResult, object>,
		notifier,
		rules: { diskFullPct: 90, watchProcesses: [] },
		aggregation: { windowMs: 80, hitsNeeded: 2 },
		recoveryQuietMs: QUIET_MS,
	});

	const registry = createRegistry();
	registry.install(patrol.extension);
	registry.install(defineExtension({ name: "test-noop", tasks: [NoopIncident] }));

	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	const snapshot = async (): Promise<LedgerState> =>
		(await harness.snapshot(Ledger, (await harness.root(context)).id, context)) ?? { incidents: [], suppressions: [] };

	try {
		const root = await harness.root(context);
		await root.commit(
			(tx) =>
				tx.createTask(
					patrol.task,
					{ intervalMs: INTERVAL_MS },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();

		// ① 连续命中 → 开单
		await waitFor(async () => (await snapshot()).incidents.length === 1);
		const opened = (await snapshot()).incidents[0];
		assert.equal(opened?.status, "open");

		// ② 故障持续 200ms（远超 quiet=50ms）：绝不能因"没升级"被误关
		await sleep(200);
		const stillOpen = (await snapshot()).incidents[0];
		assert.equal(stillOpen?.status, "open", "持续故障不得自动结案");
		assert.ok((stillOpen?.lastSeenAt ?? 0) > (stillOpen?.openedAt ?? 0), "每拍命中都要刷新 lastSeenAt");

		// ③ 人工驳回 + 抑制：故障仍在，也不能开新单
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			dismissInLedger(ledger, "inc-1", { now: Date.now(), suppressMs: 10_000, reason: "主动腾卡" });
		}, context);
		await sleep(150);
		const afterDismiss = await snapshot();
		assert.equal(afterDismiss.incidents.length, 1, "抑制期内不得开新单");
		assert.equal(afterDismiss.incidents[0]?.status, "dismissed");

		// ④ 释放抑制：下一拍若仍命中 → 开新单
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			releaseInLedger(ledger, "inc-1", Date.now());
		}, context);
		await waitFor(async () => (await snapshot()).incidents.length === 2);
		assert.equal((await snapshot()).incidents[1]?.status, "open");

		// ⑤ 故障消失 → 自动结案 + resolved 通知 + MTTR 可测
		setDisk(50);
		await waitFor(async () => (await snapshot()).incidents[1]?.status === "closed");
		const final = await snapshot();
		assert.equal(final.incidents[1]?.closeReason, "recovered");
		assert.ok(final.incidents[1]?.closedAt !== null);
		const mttr = summarize(final).avgMttrMs;
		assert.ok(mttr !== null && mttr > 0, `MTTR 应有值，实际 ${mttr}`);
		assert.equal(final.incidents[0]?.status, "dismissed", "已驳回的单保持终态");
		assert.ok(
			events.some((event) => event.kind === "resolved" && event.incidentId === "inc-2"),
			"自动结案应发 resolved 通知",
		);
	} finally {
		await harness.close(context);
	}
});
