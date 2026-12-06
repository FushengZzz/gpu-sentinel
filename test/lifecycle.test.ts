// 单据生命周期纯函数测试（M4）：自动结案规划 + 人工驳回/释放。
//
// 不启动 Harness：这些函数只读写台账 Draft，正是把它们抽成纯函数的收益。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activeSuppression,
	emptyState,
	getIncident,
	openIncident,
	transitionIncident,
	type LedgerState,
} from "../src/ledger.js";
import {
	dismissInLedger,
	isDimensionObservable,
	planRecoveries,
	planVerificationFailures,
	releaseInLedger,
	retryInLedger,
} from "../src/lifecycle.js";
import type { MetricsSnapshot } from "../src/metrics/types.js";
import type { Finding } from "../src/rules/types.js";

const QUIET = 50_000;

function snap(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
	return {
		at: 100_000,
		tick: 1,
		disks: [{ mount: "/data", usedPct: 50 }],
		gpus: [{ index: 0, memUsedMiB: 1000, memTotalMiB: 20_000, utilPct: 50 }],
		processes: [{ pid: 100, user: "lab", cmd: "python train.py", state: "running" }],
		oomEvents: [],
		...overrides,
	};
}

function diskIncident(ledger: LedgerState, openedAt = 0, lastSeenAt = openedAt): string {
	const inc = openIncident(ledger, {
		finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%", target: { mount: "/data" } },
		openedAt,
	});
	inc.lastSeenAt = lastSeenAt;
	return inc.id;
}

function findingOf(kind: Finding["kind"], fingerprint: string): Finding {
	return { kind, fingerprint, severity: 2, detail: "x" };
}

// ---------- 可观测性 ----------

test("isDimensionObservable：disk/gpu 必须看到对应维度，proc 要求进程表非空，oom 恒可观测", () => {
	const ledger = emptyState();
	const id = diskIncident(ledger);
	const incident = getIncident(ledger, id);
	assert.equal(isDimensionObservable(incident, snap()), true);
	assert.equal(isDimensionObservable(incident, snap({ disks: [{ mount: "/", usedPct: 10 }] })), false, "挂载点消失=观测缺失");

	const gpu = { ...incident, kind: "gpu_leak" as const, fingerprint: "gpu_leak:gpu0" };
	assert.equal(isDimensionObservable(gpu, snap()), true);
	assert.equal(isDimensionObservable(gpu, snap({ gpus: [] })), false, "没有 GPU 数据不能当作恢复");

	const proc = { ...incident, kind: "proc_dead" as const, fingerprint: "proc_dead:python.*train" };
	assert.equal(isDimensionObservable(proc, snap()), true);
	assert.equal(isDimensionObservable(proc, snap({ processes: [] })), false, "进程表为空说明采集异常");

	const oom = { ...incident, kind: "oom" as const, fingerprint: "oom:python train.py" };
	assert.equal(isDimensionObservable(oom, snap({ processes: [], gpus: [] })), true);
});

// ---------- 自动结案规划 ----------

test("planRecoveries：systemd/log 维度必须本拍真的探测到才允许结案", () => {
	const ledger = emptyState();
	const systemd = openIncident(ledger, {
		finding: {
			kind: "systemd_failed",
			fingerprint: "systemd_failed:app.service",
			severity: 3,
			detail: "failed",
			target: { unit: "app.service" },
		},
		openedAt: 0,
	});
	systemd.lastSeenAt = 1_000;
	const log = openIncident(ledger, {
		finding: {
			kind: "log_error",
			fingerprint: "log_error:app:cuda_oom",
			severity: 3,
			detail: "CUDA OOM",
			target: { logSource: "app", logPattern: "cuda_oom" },
		},
		openedAt: 0,
	});
	log.lastSeenAt = 1_000;

	const now = 1_000 + QUIET;
	const snapshot = snap({ at: now });
	assert.deepEqual(planRecoveries(ledger, [], snapshot, now, QUIET), [], "没有探测到该维度不能结案");

	const observed = {
		systemdUnits: new Set(["app.service"]),
		logSources: new Set(["app"]),
	};
	const recovered = planRecoveries(ledger, [], snapshot, now, QUIET, observed);
	assert.deepEqual(
		recovered.map((item) => item.incidentId),
		[systemd.id, log.id],
		"探测到且静默足够才结案",
	);
});

test("planRecoveries：静默达到 quiet → 结案候选", () => {
	const ledger = emptyState();
	const id = diskIncident(ledger, 0, 10_000);
	const result = planRecoveries(ledger, [], snap({ at: 10_000 + QUIET }), 10_000 + QUIET, QUIET);
	assert.deepEqual(result, [{ incidentId: id, fingerprint: "disk_full:/data" }]);
});

test("planRecoveries：静默不足 → 不结案（边界严格 >=）", () => {
	const ledger = emptyState();
	diskIncident(ledger, 0, 10_000);
	assert.deepEqual(planRecoveries(ledger, [], snap(), 10_000 + QUIET - 1, QUIET), []);
});

test("planRecoveries：本拍仍命中 → 不结案（即使很旧）", () => {
	const ledger = emptyState();
	diskIncident(ledger, 0, 10_000);
	const findings = [findingOf("disk_full", "disk_full:/data")];
	assert.deepEqual(planRecoveries(ledger, findings, snap(), 999_999, QUIET), []);
});

test("planRecoveries：open/reported/applied 都可自动结案；终态不参与", () => {
	for (const status of ["open", "reported", "applied"] as const) {
		const ledger = emptyState();
		const id = diskIncident(ledger, 0, 10_000);
		if (status !== "open") transitionIncident(ledger, id, status);
		const result = planRecoveries(ledger, [], snap(), 10_000 + QUIET, QUIET);
		assert.equal(result.length, 1, `${status} 应可结案`);
	}
	for (const status of ["closed", "dismissed"] as const) {
		const ledger = emptyState();
		const id = diskIncident(ledger, 0, 10_000);
		transitionIncident(ledger, id, status);
		assert.deepEqual(planRecoveries(ledger, [], snap(), 10_000 + QUIET, QUIET), [], `${status} 是终态`);
	}
});

test("planRecoveries：维度不可观测 → 不结案（防止把采集缺失当恢复）", () => {
	const ledger = emptyState();
	const gpu = openIncident(ledger, {
		finding: { kind: "gpu_leak", fingerprint: "gpu_leak:gpu0", severity: 2, detail: "占卡" },
		openedAt: 0,
	});
	gpu.lastSeenAt = 10_000;
	const result = planRecoveries(ledger, [], snap({ gpus: [], at: 10_000 + QUIET }), 10_000 + QUIET, QUIET);
	assert.deepEqual(result, []);
});

// ---------- 处置后验证 ----------

test("planVerificationFailures：验证时间未到不触发；到点仍命中才触发", () => {
	const ledger = emptyState();
	const id = diskIncident(ledger, 1_000, 2_000);
	transitionIncident(ledger, id, "reported", { reportSummary: "x", at: 2_000 });
	transitionIncident(ledger, id, "applied", { at: 3_000, lastActionAt: 3_000, verifyAt: 10_000 });
	const findings = [findingOf("disk_full", "disk_full:/data")];

	assert.deepEqual(planVerificationFailures(ledger, findings, 9_999), []);
	const due = planVerificationFailures(ledger, findings, 10_000);
	assert.equal(due.length, 1);
	assert.equal(due[0]?.incidentId, id);

	assert.deepEqual(planVerificationFailures(ledger, [], 10_000), [], "故障已消失不应判失败");
});

test("retryInLedger：unresolved → closed(manual)，下一拍可重新开单；非 unresolved 拒绝", () => {
	const ledger = emptyState();
	const id = diskIncident(ledger, 1_000, 2_000);
	transitionIncident(ledger, id, "reported", { reportSummary: "x", at: 2_000 });
	transitionIncident(ledger, id, "applied", { at: 3_000, lastActionAt: 3_000, verifyAt: 4_000 });
	transitionIncident(ledger, id, "unresolved", { at: 5_000, unresolvedAt: 5_000 });

	const retried = retryInLedger(ledger, id, 6_000);
	assert.equal(retried.kind, "retried");
	const incident = getIncident(ledger, id);
	assert.equal(incident.status, "closed");
	assert.equal(incident.closeReason, "manual");
	assert.equal(incident.closedAt, 6_000);

	assert.equal(retryInLedger(ledger, id, 7_000).kind, "not_unresolved");
	assert.equal(retryInLedger(ledger, "inc-999", 7_000).kind, "not_found");
});

// ---------- 人工驳回 ----------

function reportedIncident(ledger: LedgerState): string {
	const id = diskIncident(ledger, 1_000, 2_000);
	transitionIncident(ledger, id, "reported", { reportSummary: "x", at: 1_500 });
	return id;
}

test("dismissInLedger：reported → dismissed 并写抑制窗口；重复驳回不延长", () => {
	const ledger = emptyState();
	const id = reportedIncident(ledger);
	const first = dismissInLedger(ledger, id, { now: 10_000, suppressMs: 60_000, reason: "主动腾卡" });
	assert.equal(first.kind, "dismissed");
	const incident = getIncident(ledger, id);
	assert.equal(incident.status, "dismissed");
	assert.equal(incident.dismissedAt, 10_000);
	assert.equal(incident.dismissReason, "主动腾卡");

	const until = first.kind === "dismissed" ? first.until : 0;
	assert.equal(until, 70_000);
	assert.equal(activeSuppression(ledger, "disk_full:/data", 20_000)?.until, 70_000);

	// 10 分钟后重复驳回：幂等，窗口仍是原来的 until
	const again = dismissInLedger(ledger, id, { now: 610_000, suppressMs: 60_000, reason: null });
	assert.equal(again.kind, "duplicate");
	assert.equal(again.kind === "duplicate" ? again.until : 0, 70_000, "重复驳回不得延长抑制");
	assert.equal(ledger.suppressions.length, 1, "不重复写抑制记录");
});

test("dismissInLedger：applied 可驳回；closed 不行；未知单返回 not_found", () => {
	const ledger = emptyState();
	const id = reportedIncident(ledger);
	transitionIncident(ledger, id, "applied");
	assert.equal(dismissInLedger(ledger, id, { now: 10_000, suppressMs: 1_000, reason: null }).kind, "dismissed");

	const closedLedger = emptyState();
	const closedId = reportedIncident(closedLedger);
	transitionIncident(closedLedger, closedId, "closed", { closedAt: 5_000 });
	assert.equal(dismissInLedger(closedLedger, closedId, { now: 10_000, suppressMs: 1_000, reason: null }).kind, "closed");

	assert.equal(dismissInLedger(emptyState(), "inc-99", { now: 1, suppressMs: 1, reason: null }).kind, "not_found");
});

// ---------- 释放 ----------

test("releaseInLedger：解除抑制但不改单据状态；重复释放幂等；非驳回单拒绝", () => {
	const ledger = emptyState();
	const id = reportedIncident(ledger);
	dismissInLedger(ledger, id, { now: 10_000, suppressMs: 60_000, reason: null });

	const released = releaseInLedger(ledger, id, 20_000);
	assert.equal(released.kind, "released");
	assert.equal(getIncident(ledger, id).status, "dismissed", "状态保持终态");
	assert.equal(activeSuppression(ledger, "disk_full:/data", 25_000), null, "释放后立即不再抑制");

	assert.equal(releaseInLedger(ledger, id, 30_000).kind, "already");
	assert.equal(releaseInLedger(ledger, "inc-99", 30_000).kind, "not_found");

	const other = emptyState();
	const reportedId = reportedIncident(other);
	assert.equal(releaseInLedger(other, reportedId, 1).kind, "not_dismissed");
});
