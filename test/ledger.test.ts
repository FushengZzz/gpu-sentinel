// 台账纯函数单测（M2-T1 验收：迁移与非法迁移）
// 不需要 Harness —— 迁移逻辑与存储完全解耦，这是把纯函数抽出来的直接好处。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	activeSuppression,
	addSuppression,
	canTransition,
	emptyState,
	findActiveIncident,
	getIncident,
	INCIDENT_TRANSITIONS,
	Ledger,
	LedgerNotFoundError,
	LedgerTransitionError,
	openIncident,
	recordHit,
	releaseSuppressions,
	summarize,
	touchSeen,
	transitionIncident,
	type IncidentStatus,
	type LedgerState,
} from "../src/ledger.js";
import type { Finding } from "../src/rules/types.js";

function finding(fingerprint = "disk_full:/data"): Finding {
	return { kind: "disk_full", fingerprint, severity: 2, detail: "磁盘 /data 95%", target: { mount: "/data" } };
}

// ---------- 状态迁移表 ----------

test("迁移表：合法路径 open→reported→applied→closed 全通", () => {
	let ledger: LedgerState = emptyState();
	const { id } = openIncident(ledger, { finding: finding(), openedAt: 1000 });
	assert.equal(getIncident(ledger, id).status, "open");
	transitionIncident(ledger, id, "reported", { reportSummary: "元凶是 pid 12345" });
	assert.equal(getIncident(ledger, id).status, "reported");
	transitionIncident(ledger, id, "applied", { action: { tool: "kill_pid", digest: "abc", at: 2000, result: "已终止", approvedBy: "alice" } });
	assert.equal(getIncident(ledger, id).actions.length, 1);
	transitionIncident(ledger, id, "closed", { closedAt: 3000 });
	const closed = getIncident(ledger, id);
	assert.equal(closed.status, "closed");
	assert.equal(closed.closedAt, 3000);
	assert.equal(closed.reportSummary, "元凶是 pid 12345");
});

test("迁移表：open 可直接 close / dismiss（误报与人工处置不需要走全流程）", () => {
	for (const to of ["closed", "dismissed"] as const) {
		const ledger = emptyState();
		const { id } = openIncident(ledger, { finding: finding(), openedAt: 1 });
		transitionIncident(ledger, id, to);
		assert.equal(getIncident(ledger, id).status, to);
	}
});

test("迁移表：终态不可回退（closed/dismissed 是终点）", () => {
	for (const terminal of ["closed", "dismissed"] as const) {
		for (const target of ["open", "reported", "applied"] as const) {
			const ledger = emptyState();
			const { id } = openIncident(ledger, { finding: finding(), openedAt: 1 });
			transitionIncident(ledger, id, terminal);
			assert.throws(() => transitionIncident(ledger, id, target), LedgerTransitionError, `${terminal} → ${target} 应被拒绝`);
		}
	}
});

test("迁移表：不允许倒退与跳跃（applied 不能回 reported；reported 不能跳 applied 之外的状态）", () => {
	const ledger = emptyState();
	const { id } = openIncident(ledger, { finding: finding(), openedAt: 1 });
	transitionIncident(ledger, id, "reported");
	transitionIncident(ledger, id, "applied");
	assert.throws(() => transitionIncident(ledger, id, "reported"), LedgerTransitionError);
	assert.equal(INCIDENT_TRANSITIONS.applied.join(","), "unresolved,closed,dismissed");
});

test("applied 记录验证时间；转 unresolved 后清空 verifyAt", () => {
	const ledger = emptyState();
	const { id } = openIncident(ledger, { finding: finding(), openedAt: 1 });
	transitionIncident(ledger, id, "reported", { reportSummary: "x", at: 2 });
	const applied = transitionIncident(ledger, id, "applied", {
		at: 3,
		lastActionAt: 3,
		verifyAt: 103,
	});
	assert.equal(applied.lastActionAt, 3);
	assert.equal(applied.verifyAt, 103);
	const unresolved = transitionIncident(ledger, id, "unresolved", { at: 104, unresolvedAt: 104 });
	assert.equal(unresolved.unresolvedAt, 104);
	assert.equal(unresolved.verifyAt, null);
});

test("canTransition 与迁移表一致（穷举 36 种组合）", () => {
	const all: IncidentStatus[] = ["open", "reported", "applied", "unresolved", "closed", "dismissed"];
	for (const from of all) {
		for (const to of all) {
			assert.equal(canTransition(from, to), INCIDENT_TRANSITIONS[from].includes(to), `${from} → ${to}`);
		}
	}
});

// ---------- 去重与计数 ----------

test("findActiveIncident：进行中的单据能命中，已关闭/已驳回的不算", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding(), openedAt: 1 });
	assert.equal(findActiveIncident(ledger, "disk_full:/data")?.id, a.id);

	transitionIncident(ledger, a.id, "closed");
	assert.equal(findActiveIncident(ledger, "disk_full:/data"), null, "已关闭的单据不阻止新开单");

	const b = openIncident(ledger, { finding: finding("oom:python train.py"), openedAt: 2 });
	transitionIncident(ledger, b.id, "dismissed");
	assert.equal(findActiveIncident(ledger, "oom:python train.py"), null, "已驳回同样不算进行中");
});

test("recordHit：故障复发只累加计数，不改变状态、不新开单", () => {
	const ledger = emptyState();
	const inc = openIncident(ledger, { finding: finding(), openedAt: 1000 });
	recordHit(ledger, inc.id, 5000);
	recordHit(ledger, inc.id, 9000);
	const after = getIncident(ledger, inc.id);
	assert.equal(after.hits, 3);
	assert.equal(after.lastSeenAt, 9000);
	assert.equal(after.openedAt, 1000, "首次开启时刻不变");
	assert.equal(after.status, "open", "状态不变");
	assert.equal(ledger.incidents.length, 1, "不新开单");
});

test("单据号连续分配，不因关闭而重用", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding("f1"), openedAt: 1 });
	transitionIncident(ledger, a.id, "closed");
	const b = openIncident(ledger, { finding: finding("f2"), openedAt: 2 });
	assert.equal(a.id, "inc-1");
	assert.equal(b.id, "inc-2");
});

test("getIncident：不存在的单据号抛 LedgerNotFoundError", () => {
	assert.throws(() => getIncident(emptyState(), "inc-99"), LedgerNotFoundError);
});

// ---------- 统计（量化指标数据源） ----------

test("summarize：按状态计数 + MTTR + 复发数", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding("f1"), openedAt: 1000 });
	transitionIncident(ledger, a.id, "closed", { closedAt: 7000 }); // MTTR 6s
	const b = openIncident(ledger, { finding: finding("f2"), openedAt: 2000 });
	transitionIncident(ledger, b.id, "closed", { closedAt: 14000 }); // MTTR 12s
	openIncident(ledger, { finding: finding("f3"), openedAt: 3000 }); // 仍 open
	const d = openIncident(ledger, { finding: finding("f4"), openedAt: 4000 });
	transitionIncident(ledger, d.id, "dismissed");
	recordHit(ledger, a.id, 5000); // a 变成 hits=2 → recurrent

	const s = summarize(ledger);
	assert.equal(s.total, 4);
	assert.equal(s.closed, 2);
	assert.equal(s.open, 1);
	assert.equal(s.dismissed, 1);
	assert.equal(s.avgMttrMs, 9000, "(6000+12000)/2");
	assert.equal(s.recurrent, 1);
});

test("summarize：空台账不除零", () => {
	const s = summarize(emptyState());
	assert.equal(s.total, 0);
	assert.equal(s.avgMttrMs, null);
});

test("summarize：检测→报告时延（M2 核心量化指标）", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding("f1"), openedAt: 1_000 });
	transitionIncident(ledger, a.id, "reported", { reportSummary: "x", at: 3_000 }); // 2s
	const b = openIncident(ledger, { finding: finding("f2"), openedAt: 5_000 });
	transitionIncident(ledger, b.id, "reported", { reportSummary: "y", at: 11_000 }); // 6s

	const s = summarize(ledger);
	assert.equal(s.avgTimeToReportMs, 4_000, "(2000+6000)/2");
	assert.equal(s.avgMttrMs, null, "尚无关闭单据，处置时长应为空");
});

// ---------- v2：结案/驳回字段与指纹抑制 ----------

test("v2 字段：close 记录 closeReason；dismiss 记录 dismissedAt/dismissReason", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding("f1"), openedAt: 1_000 });
	transitionIncident(ledger, a.id, "closed", { closedAt: 5_000, closeReason: "recovered" });
	const closed = getIncident(ledger, a.id);
	assert.equal(closed.closeReason, "recovered");
	assert.equal(closed.closedAt, 5_000);

	const b = openIncident(ledger, { finding: finding("f2"), openedAt: 2_000 });
	transitionIncident(ledger, b.id, "dismissed", { at: 4_000, dismissedAt: 4_000, dismissReason: "主动腾卡" });
	const dismissed = getIncident(ledger, b.id);
	assert.equal(dismissed.dismissedAt, 4_000);
	assert.equal(dismissed.dismissReason, "主动腾卡");
});

test("抑制：生效 → 边界过期 → 人工释放后立即失效", () => {
	const ledger = emptyState();
	const inc = openIncident(ledger, { finding: finding(), openedAt: 1_000 });
	transitionIncident(ledger, inc.id, "dismissed", { at: 1_000 });
	addSuppression(ledger, {
		fingerprint: "disk_full:/data",
		incidentId: inc.id,
		until: 5_000,
		at: 1_000,
		reason: "主动腾卡",
	});

	assert.equal(activeSuppression(ledger, "disk_full:/data", 2_000)?.incidentId, inc.id);
	assert.equal(activeSuppression(ledger, "disk_full:/data", 5_000), null, "until <= now 即失效（闭区间语义）");
	assert.equal(activeSuppression(ledger, "disk_full:/other", 2_000), null, "指纹必须精确匹配");

	// 未过期时人工释放
	assert.equal(releaseSuppressions(ledger, inc.id, 3_000), 1);
	assert.equal(activeSuppression(ledger, "disk_full:/data", 2_000), null, "释放后即使未到期也不再生效");
	assert.equal(releaseSuppressions(ledger, inc.id, 4_000), 0, "重复释放幂等");
});

test("touchSeen：只推进观测时间，不改变 hits/状态", () => {
	const ledger = emptyState();
	const inc = openIncident(ledger, { finding: finding(), openedAt: 1_000 });
	touchSeen(ledger, inc.id, 2_000);
	touchSeen(ledger, inc.id, 3_000);
	const after = getIncident(ledger, inc.id);
	assert.equal(after.lastSeenAt, 3_000);
	assert.equal(after.hits, 1, "hits 保持升级轮次语义");
	assert.equal(after.status, "open");
});

test("summarize：自动结案后 MTTR 有值；抑制计数只算生效中的", () => {
	const ledger = emptyState();
	const a = openIncident(ledger, { finding: finding("f1"), openedAt: 1_000 });
	transitionIncident(ledger, a.id, "closed", { closedAt: 9_000, closeReason: "recovered" });
	addSuppression(ledger, { fingerprint: "f2", incidentId: "inc-2", until: 5_000, at: 1_000, reason: null });
	addSuppression(ledger, { fingerprint: "f3", incidentId: "inc-3", until: 50_000, at: 1_000, reason: null });
	const s = summarize(ledger, 10_000);
	assert.equal(s.avgMttrMs, 8_000);
	assert.equal(s.activeSuppressions, 1, "f2 已过期，只有 f3 生效");
});

test("migrate v1→v2：补 null 字段与空抑制表，保留旧值", () => {
	const migrate = Ledger.definition.migrate;
	assert.ok(migrate !== undefined, "v2 必须提供迁移函数");
	const oldRecord = {
		id: "inc-1",
		fingerprint: "disk_full:/data",
		kind: "disk_full",
		severity: 3,
		detail: "96%",
		openedAt: 1_000,
		lastSeenAt: 2_000,
		hits: 2,
		status: "reported",
		reportSummary: "x",
		reportedAt: 1_500,
		actions: [],
		closedAt: null,
	};
	const migrated = migrate({ incidents: [oldRecord] }, 1) as LedgerState;
	assert.deepEqual(migrated.suppressions, []);
	assert.equal(migrated.incidents[0]?.id, "inc-1");
	assert.equal(migrated.incidents[0]?.hits, 2, "旧值保留");
	assert.equal(migrated.incidents[0]?.closeReason, null);
	assert.equal(migrated.incidents[0]?.dismissedAt, null);
	assert.equal(migrated.incidents[0]?.escalatedAt, null);
	assert.equal(migrated.incidents[0]?.escalationUrgency, null);
	assert.equal(migrated.incidents[0]?.humanAction, null);
});

test("migrate v2→v3：补升级字段且保留抑制记录", () => {
	const migrate = Ledger.definition.migrate;
	assert.ok(migrate !== undefined);
	const suppression = { fingerprint: "f", incidentId: "inc-1", until: 9_999, at: 1, reason: "x", releasedAt: null };
	const migrated = migrate(
		{
			incidents: [
				{
					id: "inc-1",
					fingerprint: "f",
					kind: "disk_full",
					severity: 3,
					detail: "x",
					openedAt: 1,
					lastSeenAt: 2,
					hits: 1,
					status: "reported",
					reportSummary: "x",
					reportedAt: 2,
					actions: [],
					closedAt: null,
					closeReason: null,
					dismissedAt: null,
					dismissReason: null,
				},
			],
			suppressions: [suppression],
		},
		2,
	) as LedgerState;
	assert.deepEqual(migrated.suppressions, [suppression], "升级不能丢人工驳回抑制窗口");
	assert.equal(migrated.incidents[0]?.escalatedAt, null);
	assert.equal(migrated.incidents[0]?.escalationUrgency, null);
	assert.equal(migrated.incidents[0]?.humanAction, null);
});

test("transition reported 写升级字段；普通报告不写", () => {
	const ledger = emptyState();
	const id = openIncident(ledger, { finding: finding("f"), openedAt: 1_000 }).id;
	const incident = transitionIncident(ledger, id, "reported", {
		reportSummary: "x",
		at: 2_000,
		escalation: { urgency: "high", humanAction: "登录确认", reason: "需要人判断" },
	});
	assert.equal(incident.escalatedAt, 2_000);
	assert.equal(incident.escalationUrgency, "high");
	assert.equal(incident.humanAction, "登录确认");

	const normal = emptyState();
	const normalId = openIncident(normal, { finding: finding("f2"), openedAt: 1_000 }).id;
	const plain = transitionIncident(normal, normalId, "reported", { reportSummary: "y", at: 2_000 });
	assert.equal(plain.escalatedAt, null);
});
