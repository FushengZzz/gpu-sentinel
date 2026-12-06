// 审批 HTTP 通道测试（M3-T3）
//
// 用真实 http server + 真实 harness.signal 跑端到端：
// 任务停靠 → POST /approve → 任务被唤醒 → 执行 → 台账推进。
// 这是"人在回路"闭环的最小验证。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	createRegistry,
	Harness,
	MemoryStorage,
	type Conversation,
	type ConversationId,
} from "@earendil-works/pi-durable";
import { approvalKey } from "../src/approval/key.js";
import {
	activeSuppression,
	emptyState,
	getIncident,
	Ledger,
	openIncident,
	transitionIncident,
	type LedgerState,
} from "../src/ledger.js";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsScript } from "../src/metrics/synthetic.js";
import { isAwaitingApproval, startApprovalServer, type ApprovalServer } from "../src/server.js";
import { createIncidentTask, type IncidentInput } from "../src/tasks/incident.js";

const context: Context = BACKGROUND_CONTEXT;

function script(): MetricsScript {
	return {
		base: {
			disks: [{ mount: "/data", usedPct: 96 }],
			gpus: [],
			processes: [{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" }],
		},
		stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
		loop: true,
	};
}

const input: IncidentInput = {
	incidentId: "inc-1",
	fingerprint: "disk_full:/data",
	kind: "disk_full",
	severity: 3,
	detail: "/data 96%",
	detectedAt: 1000,
	target: { mount: "/data", cmd: null, pattern: null, gpuIndex: null },
};

function proposalReport(): string {
	return JSON.stringify({
		summary: "训练进程写满数据盘",
		evidence: "checkpoint 每 40 秒写 2.1GB",
		suggestion: "清理历史 checkpoint",
		confidence: "high",
		proposed_tool: "kill_pid",
		proposed_target: "4242",
		proposed_reason: "该进程是增长来源",
	});
}

interface Ctx {
	harness: Harness;
	root: Conversation;
	conversationId: ConversationId;
	server: ApprovalServer;
	taskId: number;
	killed: number[];
	close(): Promise<void>;
}

/** 装好 faux 模型 + 分诊任务 + server 的完整环境，并等到任务停靠在审批上。 */
async function setup(options?: { token?: string }): Promise<Ctx> {
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
	faux.setResponses([fauxAssistantMessage(proposalReport())]);
	const models = createModels();
	models.setProvider(faux.provider);

	const killed: number[] = [];
	const source = new SyntheticMetricsSource(script());
	await source.snapshot();

	const incident = createIncidentTask({
		getMetrics: () => source,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		notifier: { send: async () => ({ delivered: true, note: "test" }) },
		approvalDeadlineMs: 60_000,
		actionExecutor: {
			describeTarget: (_t, target) => `pid ${target} | lab | python train.py`,
			precheck: () => ({ ok: true, reason: "", subject: "ok" }),
			execute: async (tool, target) => {
				if (tool === "kill_pid") killed.push(Number(target));
				return { ok: true, applied: true, detail: "已执行" };
			},
		},
	});

	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context);

	await root.commit(async (tx) => {
		const ledger = await tx.doc(Ledger, root.id);
		openIncident(ledger, {
			finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "/data 96%" },
			openedAt: 1000,
		});
		transitionIncident(ledger, "inc-1", "reported", { reportSummary: "x", at: 2000 });
	}, context);

	const taskId = await root.commit(
		(tx) =>
			tx.createTask(incident.task, input, {
				conversationId: root.id,
				ownership: { kind: "conversation" },
				background: true,
			}),
		context,
	);
	harness.resume();

	const server = await startApprovalServer(harness, context, { port: 0, token: options?.token, root });

	// 等任务停靠（apply 阶段发出卡片后进入 sleeping）
	for (let i = 0; i < 200; i++) {
		const inspection = await harness.inspect(context);
		const task = inspection.tasks.find((t) => String(t.record.id) === String(taskId));
		if (task?.record.state.status === "sleeping") break;
		await new Promise((r) => setTimeout(r, 10));
	}

	return {
		harness,
		root,
		conversationId: root.id,
		server,
		taskId: Number(taskId),
		killed,
		close: async () => {
			await server.close();
			await harness.close(context);
		},
	};
}

const KEY = approvalKey("kill_pid", { pid: 4242 }) ?? "";

test("POST /approve/:taskId/:key → 任务唤醒并执行，台账 applied", async () => {
	const ctx = await setup();
	try {
		const res = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}`, { method: "POST" });
		assert.equal(res.status, 200);
		const body = (await res.json()) as { result: string };
		assert.equal(body.result, "delivered");

		await ctx.harness.waitForTask(ctx.taskId as never, context);
		assert.deepEqual(ctx.killed, [4242], "审批通过后应执行一次");

		const ledger = await ctx.harness.snapshot(Ledger, ctx.conversationId, context);
		const incident = getIncident({ ...emptyState(), ...ledger, incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "applied");
	} finally {
		await ctx.close();
	}
});

test("POST /retry/:incidentId → unresolved 关闭，下一拍可重新开单", async () => {
	const ctx = await setup();
	try {
		await ctx.root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, ctx.root.id);
			transitionIncident(ledger, "inc-1", "applied", {
				at: 3_000,
				lastActionAt: 3_000,
				verifyAt: 4_000,
			});
			transitionIncident(ledger, "inc-1", "unresolved", { at: 5_000, unresolvedAt: 5_000 });
		}, context);

		const res = await fetch(`${ctx.server.url}/retry/inc-1`, { method: "POST" });
		assert.equal(res.status, 200);
		const body = (await res.json()) as { result: string };
		assert.equal(body.result, "retried");

		const ledger = await ctx.harness.snapshot(Ledger, ctx.conversationId, context);
		const incident = getIncident({ ...emptyState(), ...ledger, incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "closed");
		assert.equal(incident.closeReason, "manual");

		const again = await fetch(`${ctx.server.url}/retry/inc-1`, { method: "POST" });
		assert.equal(again.status, 409, "非 unresolved 单不能再 retry");
	} finally {
		await ctx.close();
	}
});

test("POST /deny/:taskId/:key → 不执行，台账保持 reported", async () => {
	const ctx = await setup();
	try {
		const res = await fetch(`${ctx.server.url}/deny/${ctx.taskId}/${KEY}`, { method: "POST" });
		assert.equal(res.status, 200);

		await ctx.harness.waitForTask(ctx.taskId as never, context);
		assert.deepEqual(ctx.killed, [], "拒绝后绝不能执行");

		const ledger = await ctx.harness.snapshot(Ledger, ctx.conversationId, context);
		const incident = getIncident({ ...emptyState(), ...ledger, incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported");
		assert.match(incident.actions[0]?.result ?? "", /denied/);
	} finally {
		await ctx.close();
	}
});

test("重复批准是幂等的：第二次返回 duplicate 而不是报错（人可能连点两下）", async () => {
	const ctx = await setup();
	try {
		const first = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}`, { method: "POST" });
		assert.equal(first.status, 200);
		await ctx.harness.waitForTask(ctx.taskId as never, context);

		const second = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}`, { method: "POST" });
		// 任务已结束 → signal 返回 closed（409）或 duplicate（200），都算"不是服务错误"
		assert.ok([200, 409].includes(second.status), `期望 200/409，实际 ${second.status}`);
		assert.deepEqual(ctx.killed, [4242], "只能执行一次");
	} finally {
		await ctx.close();
	}
});

test("配了 token 但没带 Authorization → 401", async () => {
	const ctx = await setup({ token: "s3cret" });
	try {
		const res = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}`, { method: "POST" });
		assert.equal(res.status, 401);

		const ok = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}`, {
			method: "POST",
			headers: { authorization: "Bearer s3cret" },
		});
		assert.equal(ok.status, 200);
	} finally {
		await ctx.close();
	}
});

test("isAwaitingApproval：只认审批信号，不把巡检的定时睡眠算进去", () => {
	assert.equal(isAwaitingApproval({ status: "sleeping", signals: [{ signal: "sentry.approval" }] }), true);
	assert.equal(isAwaitingApproval({ status: "sleeping" }), false);
	assert.equal(isAwaitingApproval({ status: "sleeping", signals: [{ signal: "pi.submission-settled" }] }), false);
	assert.equal(isAwaitingApproval({ status: "running", signals: [{ signal: "sentry.approval" }] }), false);
	assert.equal(isAwaitingApproval(undefined), false);
});

test("GET /pending 列出等待审批的任务；GET /health 无需鉴权", async () => {
	const ctx = await setup({ token: "s3cret" });
	try {
		const health = await fetch(`${ctx.server.url}/health`);
		assert.equal(health.status, 200, "health 不走鉴权");
		const healthBody = (await health.json()) as { ok: boolean; patrol: unknown };
		assert.equal(healthBody.ok, true);
		assert.equal(healthBody.patrol, null, "该测试环境没有 patrol 任务");

		const pending = await fetch(`${ctx.server.url}/pending`, { headers: { authorization: "Bearer s3cret" } });
		assert.equal(pending.status, 200);
		const body = (await pending.json()) as { pending: { taskId: string }[] };
		assert.ok(body.pending.some((p) => p.taskId === String(ctx.taskId)), "待审批列表应包含该任务");
	} finally {
		await ctx.close();
	}
});

test("POST /ask：空问题 400，非法 JSON 400", async () => {
	const ctx = await setup();
	try {
		const empty = await fetch(`${ctx.server.url}/ask`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ question: "  " }),
		});
		assert.equal(empty.status, 400);

		const bad = await fetch(`${ctx.server.url}/ask`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{not-json",
		});
		assert.equal(bad.status, 400);
	} finally {
		await ctx.close();
	}
});

test("非法路由与非法 taskId 返回 404 / 400", async () => {
	const ctx = await setup();
	try {
		assert.equal((await fetch(`${ctx.server.url}/nope`)).status, 404);
		assert.equal((await fetch(`${ctx.server.url}/approve/abc/${KEY}`, { method: "POST" })).status, 400);
	} finally {
		await ctx.close();
	}
});

/** 把只读快照复制成可变 LedgerState（纯函数签名要求）。 */
function mutable(ledger: Readonly<LedgerState> | undefined): LedgerState {
	return { incidents: [...(ledger?.incidents ?? [])], suppressions: [...(ledger?.suppressions ?? [])] };
}

test("GET /review/:taskId/:key → 审批确认页；token 可走查询串，批准按钮走 POST", async () => {
	const ctx = await setup({ token: "s3cret" });
	try {
		const denied = await fetch(`${ctx.server.url}/review/${ctx.taskId}/${KEY}`);
		assert.equal(denied.status, 401, "有 token 时审批页也受保护");

		const page = await fetch(`${ctx.server.url}/review/${ctx.taskId}/${KEY}?token=s3cret`);
		assert.equal(page.status, 200);
		assert.match(page.headers.get("content-type") ?? "", /text\/html/);
		const body = await page.text();
		assert.match(body, /批准/);
		assert.match(body, /拒绝/);
		assert.match(body, new RegExp(`/approve/${ctx.taskId}/${KEY}\\?token=s3cret`));

		const approve = await fetch(`${ctx.server.url}/approve/${ctx.taskId}/${KEY}?token=s3cret`, { method: "POST" });
		assert.equal(approve.status, 200);
		await ctx.harness.waitForTask(ctx.taskId as never, context);
		assert.deepEqual(ctx.killed, [4242], "审批页触发的批准应真正执行");
	} finally {
		await ctx.close();
	}
});

test("POST /dismiss → dismissed + 抑制窗口；重复驳回不延长；release 解除", async () => {
	const ctx = await setup();
	try {
		const first = await fetch(`${ctx.server.url}/dismiss/inc-1`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason: "同学主动腾卡" }),
		});
		assert.equal(first.status, 200);
		const body = (await first.json()) as { result: string; suppressedUntil: number; fingerprint: string };
		assert.equal(body.result, "dismissed");
		assert.equal(body.fingerprint, "disk_full:/data");

		let ledger = mutable(await ctx.harness.snapshot(Ledger, ctx.conversationId, context));
		const incident = getIncident(ledger, "inc-1");
		assert.equal(incident.status, "dismissed");
		assert.equal(incident.dismissReason, "同学主动腾卡");
		assert.ok(incident.dismissedAt !== null);
		const suppression = activeSuppression(ledger, "disk_full:/data", Date.now());
		assert.ok(suppression !== null, "应写入抑制窗口");
		assert.equal(suppression.incidentId, "inc-1");

		// 重复驳回：幂等，且不延长窗口
		await new Promise((resolve) => setTimeout(resolve, 5));
		const second = await fetch(`${ctx.server.url}/dismiss/inc-1`, { method: "POST" });
		assert.equal(second.status, 200);
		const again = (await second.json()) as { result: string; suppressedUntil: number };
		assert.equal(again.result, "duplicate");
		assert.equal(again.suppressedUntil, body.suppressedUntil, "重复驳回不得延长抑制");

		// release：解除抑制但不改状态
		const released = await fetch(`${ctx.server.url}/release/inc-1`, { method: "POST" });
		assert.equal(released.status, 200);
		const releaseBody = (await released.json()) as { result: string };
		assert.equal(releaseBody.result, "released");

		ledger = mutable(await ctx.harness.snapshot(Ledger, ctx.conversationId, context));
		assert.equal(getIncident(ledger, "inc-1").status, "dismissed", "release 不改单据状态");
		assert.equal(activeSuppression(ledger, "disk_full:/data", Date.now()), null, "抑制已解除");

		const againRelease = await fetch(`${ctx.server.url}/release/inc-1`, { method: "POST" });
		assert.equal(againRelease.status, 200);
		assert.equal(((await againRelease.json()) as { result: string }).result, "already");
	} finally {
		await ctx.close();
	}
});

test("dismiss 的错误路径：未知单 404、已结案 409、坏 body 400", async () => {
	const ctx = await setup();
	try {
		assert.equal((await fetch(`${ctx.server.url}/dismiss/inc-99`, { method: "POST" })).status, 404);

		const bad = await fetch(`${ctx.server.url}/dismiss/inc-1`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{ not json",
		});
		assert.equal(bad.status, 400);

		await ctx.harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, ctx.conversationId);
			transitionIncident(ledger, "inc-1", "closed", { closedAt: Date.now(), closeReason: "recovered" });
		}, context);
		const closed = await fetch(`${ctx.server.url}/dismiss/inc-1`, { method: "POST" });
		assert.equal(closed.status, 409);
		assert.equal(((await closed.json()) as { error: string }).error, "incident_closed");
	} finally {
		await ctx.close();
	}
});

test("dismiss 需要 token（与审批通道同一鉴权）", async () => {
	const ctx = await setup({ token: "s3cret" });
	try {
		const denied = await fetch(`${ctx.server.url}/dismiss/inc-1`, { method: "POST" });
		assert.equal(denied.status, 401);
		const ok = await fetch(`${ctx.server.url}/dismiss/inc-1`, {
			method: "POST",
			headers: { authorization: "Bearer s3cret" },
		});
		assert.equal(ok.status, 200);
	} finally {
		await ctx.close();
	}
});
