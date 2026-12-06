// Incident 分诊任务测试（M2-T2）
//
// 两部分：
//   ① 纯函数（collectEvidence / inferReport）—— 证据提取与模板推断的正确性
//   ② 集成（真实 Harness + MemoryStorage）—— 三阶段流转、台账 open→reported、
//      报告条目与台账在同一次原子提交、单据被人工关闭时的防御分支

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { emptyState, getIncident, Ledger, openIncident, transitionIncident } from "../src/ledger.js";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsScript } from "../src/metrics/synthetic.js";
import type { MetricsSnapshot } from "../src/metrics/types.js";
import { collectEvidence, createIncidentTask, inferReport, type IncidentInput } from "../src/tasks/incident.js";
import type { CleanPlan } from "../src/tools/clean.js";
import type { RestartPlan } from "../src/tools/services.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";

/** 假清单的稳定摘要：审批键与 apply 都必须用同一个值。 */
const CLEAN_DIGEST = "a".repeat(64);

function fakeCleanPlan(requested: string): CleanPlan {
	return {
		requested,
		scannedDir: requested,
		allowedRoot: "/data/runs",
		files: [
			{
				path: `${requested}/ckpt-old.pt`,
				relPath: "exp3/ckpt-old.pt",
				size: 2_100_000_000,
				mtimeMs: 0,
				ino: 7,
				dev: 1,
			},
		],
		totalBytes: 2_100_000_000,
		digest: CLEAN_DIGEST,
		quarantineDir: "/data/runs/.sentry-trash/aaaaaaaaaaaaaaaa",
		skipped: { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 },
	};
}

const context = BACKGROUND_CONTEXT;

/** 测试不真正调用模型（空 models），这里只需一个合法 ModelRef */
const FAKE_MODEL = { provider: "deepseek", modelId: "deepseek-flash" } as const;

/** 测试用通知渠道：记录事件，不真正发送 */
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

// ---------- 夹具 ----------

function snap(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
	return {
		at: 10_000,
		tick: 1,
		disks: [{ mount: "/data", usedPct: 96 }],
		gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }],
		processes: [
			{ pid: 100, user: "lab", cmd: "python train.py --gpu 0", state: "running" },
			{ pid: 101, user: "lab", cmd: "python oom.py", state: "dead" },
		],
		oomEvents: [],
		...overrides,
	};
}

function restartInput(): IncidentInput {
	return {
		incidentId: "inc-1",
		fingerprint: "proc_dead:^redis-server",
		kind: "proc_dead",
		severity: 3,
		detail: "关键进程模式 ^redis-server 无存活进程",
		detectedAt: 9_000,
		target: { mount: null, cmd: null, pattern: "^redis-server", gpuIndex: null, serviceId: "redis" },
	};
}

function diskInput(over: Partial<IncidentInput> = {}): IncidentInput {
	return {
		incidentId: "inc-1",
		fingerprint: "disk_full:/data",
		kind: "disk_full",
		severity: 3,
		detail: "挂载点 /data 使用率 96.0%",
		detectedAt: 9_000,
		target: { mount: "/data", cmd: null, pattern: null, gpuIndex: null },
		...over,
	};
}

/** 固定剧本：第一拍就是磁盘 96%，供分诊 gather 阶段取现场。 */
function fixedScript(): MetricsScript {
	return {
		base: {
			disks: [
				{ mount: "/data", usedPct: 96 },
				{ mount: "/", usedPct: 45 },
			],
			gpus: [{ index: 0, memUsedMiB: 8000, memTotalMiB: 24564, utilPct: 95 }],
			processes: [
				{ pid: 100, user: "lab", cmd: "python train.py --gpu 0", state: "running" },
				{ pid: 101, user: "lab", cmd: "python oom.py", state: "dead" },
			],
		},
		stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
		loop: true,
	};
}

// ---------- ① 纯函数：证据提取 ----------

test("collectEvidence：磁盘维度按 mount 精确取值", () => {
	const evidence = collectEvidence(diskInput(), snap());
	assert.equal(evidence.diskUsedPct, 96);
	assert.equal(evidence.totalProcesses, 2);
	assert.equal(evidence.deadProcesses, 1);
});

test("collectEvidence：无匹配挂载点时 diskUsedPct 为 null（不猜、不除零）", () => {
	const evidence = collectEvidence(diskInput({ target: { mount: "/nope", cmd: null, pattern: null, gpuIndex: null } }), snap());
	assert.equal(evidence.diskUsedPct, null);
});

test("collectEvidence：按 cmd 子串 / pattern 正则筛选相关进程", () => {
	const byCmd = collectEvidence(diskInput({ target: { mount: null, cmd: "train.py", pattern: null, gpuIndex: null } }), snap());
	assert.deepEqual(
		byCmd.relatedProcesses.map((p) => p.pid),
		[100],
	);

	const byPattern = collectEvidence(
		diskInput({ target: { mount: null, cmd: null, pattern: "python.*", gpuIndex: null } }),
		snap(),
	);
	assert.deepEqual(byPattern.relatedProcesses.map((p) => p.pid).sort(), [100, 101]);
});

test("collectEvidence：非法正则退回全部进程（不抛错）", () => {
	const evidence = collectEvidence(
		diskInput({ target: { mount: null, cmd: null, pattern: "[bad", gpuIndex: null } }),
		snap(),
	);
	assert.equal(evidence.relatedProcesses.length, 2);
});

test("collectEvidence：GPU 维度提取显存百分比与利用率", () => {
	const evidence = collectEvidence(
		diskInput({ kind: "gpu_leak", target: { mount: null, cmd: null, pattern: null, gpuIndex: 0 } }),
		snap(),
	);
	assert.equal(evidence.gpuMemPct, 95); // 23300/24564 ≈ 94.9 → 95
	assert.equal(evidence.gpuUtilPct, 2);
});

// ---------- ② 纯函数：模板推断 ----------

test("inferReport(disk_full)：结论含挂载点与百分比，建议指向清理临时目录", () => {
	const input = diskInput();
	const report = inferReport(input, collectEvidence(input, snap()));
	assert.match(report.summary, /\/data/);
	assert.match(report.summary, /96\.0%/);
	assert.ok(report.evidence.length >= 2);
	assert.match(report.suggestion, /清理/);
	assert.equal(report.confidence, "medium");
});

test("inferReport(proc_dead)：有 OOM 时提升置信度并给出调参建议", () => {
	const input = diskInput({
		kind: "proc_dead",
		fingerprint: "proc_dead:python.*train",
		target: { mount: null, cmd: null, pattern: "python.*train", gpuIndex: null },
	});
	const withOom = inferReport(input, collectEvidence(input, snap({ oomEvents: [{ at: 1, pid: 100, cmd: "python train.py" }] })));
	assert.equal(withOom.confidence, "high");
	assert.match(withOom.suggestion, /OOM|batch/);

	const noOom = inferReport(input, collectEvidence(input, snap()));
	assert.equal(noOom.confidence, "medium");
});

test("inferReport(gpu_leak)：结论指明占卡不干活", () => {
	const input = diskInput({ kind: "gpu_leak", target: { mount: null, cmd: null, pattern: null, gpuIndex: 0 } });
	const report = inferReport(input, collectEvidence(input, snap()));
	assert.match(report.summary, /GPU0/);
	assert.match(report.summary, /僵尸|占卡/);
	assert.equal(report.confidence, "medium");
});

test("inferReport(oom)：置信度 high，建议指向内存占用", () => {
	const input = diskInput({
		kind: "oom",
		fingerprint: "oom:python oom.py",
		target: { mount: null, cmd: "python oom.py", pattern: null, gpuIndex: null },
	});
	const report = inferReport(input, collectEvidence(input, snap({ oomEvents: [{ at: 1, pid: 101, cmd: "python oom.py" }] })));
	assert.equal(report.confidence, "high");
	assert.match(report.suggestion, /内存|显存/);
});

// ---------- ③ 集成：三阶段流转 + 台账推进 ----------

/** 装好分诊扩展的 Harness（任务必须注册后才会被调度）。 */
async function withIncidentHarness<T>(fn: (h: Harness, conversationId: ConversationId) => Promise<T>): Promise<T> {
	const source = new SyntheticMetricsSource(fixedScript());
	const incident = createIncidentTask({ getMetrics: () => source, diagnosticModel: FAKE_MODEL, notifier: recordingNotifier().notifier });
	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		return await fn(harness, root.id);
	} finally {
		await harness.close(context);
	}
}

async function openAndRunIncident(
	harness: Harness,
	conversationId: ConversationId,
	input: IncidentInput,
): Promise<void> {
	const task = createIncidentTask({
		getMetrics: () => new SyntheticMetricsSource(fixedScript()),
		diagnosticModel: FAKE_MODEL,
		notifier: recordingNotifier().notifier,
	}).task;
	// 先按巡检的方式开单
	await harness.commit(async (tx) => {
		const ledger = await tx.doc(Ledger, conversationId);
		openIncident(ledger, {
			finding: { kind: input.kind, fingerprint: input.fingerprint, severity: input.severity, detail: input.detail },
			openedAt: input.detectedAt,
		});
	}, context);
	// 同提交创建分诊任务（这里分两次提交，不影响结果验证）
	const taskId = await harness.commit(
		(tx) => tx.createTask(task, input, { conversationId, ownership: { kind: "conversation" }, background: true }),
		context,
	);
	harness.resume();
	const settled = await harness.waitForTask(taskId, context);
	assert.equal(settled.state.outcome.status, "completed", "分诊任务应正常完成");
}

test("集成：分诊任务三阶段跑完 → 台账 open→reported，reportSummary 填入", async () => {
	await withIncidentHarness(async (harness, conversationId) => {
		await openAndRunIncident(harness, conversationId, diskInput());

		const ledger = await harness.snapshot(Ledger, conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported");
		assert.ok(incident.reportSummary !== null && incident.reportSummary.includes("/data"));
		assert.equal(incident.hits, 1);
	});
});

test("集成：任务返回值携带完整诊断报告（含证据与建议）", async () => {
	const source = new SyntheticMetricsSource(fixedScript());
	const incident = createIncidentTask({ getMetrics: () => source, diagnosticModel: FAKE_MODEL, notifier: recordingNotifier().notifier });
	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
		}, context);
		const taskId = await harness.commit(
			(tx) => tx.createTask(incident.task, diskInput(), { conversationId: root.id, ownership: { kind: "conversation" }, background: true }),
			context,
		);
		harness.resume();
		const settled = await harness.waitForTask(taskId, context);
		assert.equal(settled.state.status, "terminal");
		const outcome = settled.state.outcome;
		assert.equal(outcome.status, "completed");
		if (outcome.status === "completed") {
			assert.equal(outcome.result.incidentId, "inc-1");
			assert.ok(outcome.result.report.evidence.length >= 2);
			assert.match(outcome.result.report.suggestion, /清理/);
		}
	} finally {
		await harness.close(context);
	}
});

test("集成：单据在诊断期间被人工关闭 → 报告仍存档，台账保持 closed", async () => {
	const source = new SyntheticMetricsSource(fixedScript());
	const incident = createIncidentTask({ getMetrics: () => source, diagnosticModel: FAKE_MODEL, notifier: recordingNotifier().notifier });
	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		// 开单并直接关闭（模拟人工在诊断完成前驳回/处置）
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			const inc = openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
			transitionIncident(ledger, inc.id, "closed", { closedAt: 2000 });
		}, context);

		const taskId = await harness.commit(
			(tx) => tx.createTask(incident.task, diskInput(), { conversationId: root.id, ownership: { kind: "conversation" }, background: true }),
			context,
		);
		harness.resume();
		const settled = await harness.waitForTask(taskId, context);
		assert.equal(settled.state.outcome.status, "completed", "不应因单据已关闭而失败");

		const ledger = await harness.snapshot(Ledger, root.id, context);
		const record = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(record.status, "closed", "人工处置结果不被覆盖");
		assert.equal(record.reportSummary, null, "不写入报告摘要（台账未推进）");
	} finally {
		await harness.close(context);
	}
});

test("台账空状态：未开单时 summarize 安全（防御性）", () => {
	const s = emptyState();
	assert.deepEqual(s.incidents, []);
});

// ---------- ④ 集成（M2-T3）：诊断子代理与降级 ----------

test("集成（T3）：子会话模型不可用 → 降级为模板推断，分诊仍然完成", async () => {
	await withIncidentHarness(async (harness, conversationId) => {
		// 这里的 models 是空的：子会话的 generation 会以 no_model 失败，
		// submission 以 unanswered 落定 → 信号到达 → resolveReport 走降级分支
		await openAndRunIncident(harness, conversationId, diskInput());

		const ledger = await harness.snapshot(Ledger, conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported", "降级不影响分诊完成");
		assert.match(incident.reportSummary ?? "", /降级诊断/, "报告须标明这是降级结论");
		assert.match(incident.reportSummary ?? "", /\/data/);
	});
});

test("集成（T3）：诊断子会话被创建且归分诊任务所有（供 UI/M3 追踪）", async () => {
	const source = new SyntheticMetricsSource(fixedScript());
	const incident = createIncidentTask({ getMetrics: () => source, diagnosticModel: FAKE_MODEL, notifier: recordingNotifier().notifier });
	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
		}, context);
		const taskId = await harness.commit(
			(tx) =>
				tx.createTask(incident.task, diskInput(), {
					conversationId: root.id,
					ownership: { kind: "conversation" },
					background: true,
				}),
			context,
		);
		harness.resume();
		await harness.waitForTask(taskId, context);

		// 子会话由任务拥有：scanConversations 能按 ownerTaskId 找到（且只有 1 个，
		// 证明重入式的 analyze 没有重复创建）
		const found = await harness.commit(
			(tx) => tx.scanConversations({ ownerTaskId: taskId }, 10),
			context,
		);
		assert.equal(found.items.length, 1, "同一分诊任务只应有一个诊断子会话");
		assert.equal(found.items[0]?.owner?.taskId, taskId, "子会话的 owner.taskId 应指向分诊任务");
	} finally {
		await harness.close(context);
	}
});

// ---------- ⑤ M3-T6：建议-执行分离（apply 阶段） ----------

import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { approvalKey } from "../src/approval/key.js";
import { ApprovalDecision } from "../src/approval/signal.js";

/** 让子代理返回一份带处置建议的诊断报告（模拟模型输出）。 */
function proposalReport(tool: "kill_pid" | "clean_disk" | "restart_service", target: string): string {
	return JSON.stringify({
		summary: "训练进程写满数据盘",
		evidence: "日志显示 ckpt 每 40 秒写 2.1GB；/data 96%",
		suggestion: "清理或迁移历史 checkpoint",
		confidence: "high",
		proposed_tool: tool,
		proposed_target: target,
		proposed_reason: "该进程是磁盘增长来源",
	});
}

interface ApprovalHarness {
	harness: Harness;
	conversationId: ConversationId;
	taskId: never;
	cards: NotifyEvent[];
	killed: number[];
	restarts: string[];
	run(): Promise<void>;
}

/** 装好 faux 模型 + 分诊任务 + 假执行器的 harness。 */
async function setupProposalFlow(
	reportJson: string,
	options?: { applied?: boolean; input?: IncidentInput; restart?: RestartPlan },
): Promise<ApprovalHarness> {
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
	faux.setResponses([fauxAssistantMessage(reportJson)]);

	const models = createModels();
	models.setProvider(faux.provider);

	const cards: NotifyEvent[] = [];
	const notifier: Notifier = {
		send: async (event) => {
			cards.push(event);
			return { delivered: true, note: "test" };
		},
	};
	const killed: number[] = [];
	const restarts: string[] = [];
	const source = new SyntheticMetricsSource(fixedScript());
	await source.snapshot();
	const taskInput = options?.input ?? diskInput();

	const incident = createIncidentTask({
		getMetrics: () => source,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		notifier,
		approvalDeadlineMs: 60_000,
		actionExecutor: {
			describeTarget: (tool, target) =>
				tool === "clean_disk"
					? `dir ${target}`
					: tool === "restart_service"
						? `service ${target} | unit ${options?.restart?.unit ?? "unknown"}`
						: `pid ${target} | lab | python train.py --gpu 0`,
			precheck: () => ({ ok: true, reason: "", subject: "ok" }),
			planClean: async (target) => ({ ok: true, plan: fakeCleanPlan(target) }),
			planRestart: async () =>
				options?.restart === undefined ? { ok: false, reason: "未配置重启计划" } : { ok: true, plan: options.restart },
			execute: async (tool, target) => {
				if (tool === "kill_pid") killed.push(Number(target));
				if (tool === "restart_service") restarts.push(target);
				const applied = options?.applied ?? true;
				return { ok: true, applied, detail: applied ? "已执行" : "[dry-run] 模拟执行" };
			},
		},
	});

	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context);

	// 开单 + 创建任务
	await harness.commit(async (tx) => {
		const ledger = await tx.doc(Ledger, root.id);
		openIncident(ledger, {
			finding: {
				kind: taskInput.kind,
				fingerprint: taskInput.fingerprint,
				severity: taskInput.severity,
				detail: taskInput.detail,
			},
			openedAt: 1000,
		});
	}, context);
	const taskId = await harness.commit(
		(tx) =>
			tx.createTask(incident.task, taskInput, {
				conversationId: root.id,
				ownership: { kind: "conversation" },
				background: true,
			}),
		context,
	);

	return {
		harness,
		conversationId: root.id,
		taskId: taskId as never,
		cards,
		killed,
		restarts,
		run: async () => {
			harness.resume();
			// 等审批卡片出现（任务停靠后不推进）
			for (let i = 0; i < 100 && !cards.some((c) => c.kind === "approval"); i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
		},
	};
}

test("M3-T6：模型给出建议 → 进入 apply → 发审批卡片 → 停靠等人", async () => {
	const flow = await setupProposalFlow(proposalReport("kill_pid", "4242"));
	try {
		await flow.run();
		const card = flow.cards.find((c) => c.kind === "approval");
		assert.ok(card !== undefined, "应发出审批卡片");
		assert.match(card.title, /kill_pid/);
		assert.match(card.title, /4242/);

		// 任务应停在停靠状态（未完成）
		const inspection = await flow.harness.inspect(context);
		const task = inspection.tasks.find((t) => t.record.kind === "sentry.incident");
		assert.ok(task !== undefined);
		assert.equal(task.record.state.status, "sleeping", "任务应在等待审批");
	} finally {
		await flow.harness.close(context);
	}
});

test("report_only（高优先级）→ 台账升级字段 + escalation 通知，不进入审批", async () => {
	const flow = await setupProposalFlow(
		JSON.stringify({
			summary: "训练进程崩溃，需要人确认 checkpoint",
			evidence: "CUDA OOM 后进程退出；ckpt 停留在 step 9000",
			suggestion: "人工确认 checkpoint 后重启",
			confidence: "high",
			proposed_tool: "report_only",
			escalation_urgency: "high",
			human_action: "登录确认 /data/runs/exp7/ckpt-9000.pt 后重启训练",
		}),
	);
	try {
		await flow.run();
		const settled = await flow.harness.waitForTask(flow.taskId, context);
		assert.equal(settled.state.outcome.status, "completed");
		assert.equal(flow.cards.filter((c) => c.kind === "approval").length, 0, "report_only 不应弹审批");
		const escalation = flow.cards.find((c) => c.kind === "escalation");
		assert.ok(escalation !== undefined, "应发送 escalation 通知");
		assert.match(escalation.title, /需要人工处理/);
		assert.match(escalation.body, /建议人工/);
		assert.match(escalation.body, /ckpt-9000/);

		const ledger = await flow.harness.snapshot(Ledger, flow.conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported");
		assert.equal(incident.escalationUrgency, "high");
		assert.match(incident.humanAction ?? "", /ckpt-9000/);
		assert.notEqual(incident.escalatedAt, null);
	} finally {
		await flow.harness.close(context);
	}
});

test("report_only（低优先级）→ 只走普通 report，不推 escalation", async () => {
	const flow = await setupProposalFlow(
		JSON.stringify({
			summary: "偶发 OOM 已自愈",
			evidence: "父进程已重启 dataloader，训练继续",
			suggestion: "继续观察",
			confidence: "medium",
			proposed_tool: "report_only",
			escalation_urgency: "low",
			human_action: "下次巡检再观察",
		}),
	);
	try {
		await flow.run();
		await flow.harness.waitForTask(flow.taskId, context);
		assert.equal(flow.cards.filter((c) => c.kind === "escalation").length, 0);
		assert.ok(flow.cards.some((c) => c.kind === "report"));
	} finally {
		await flow.harness.close(context);
	}
});

test("M3-T6：批准后执行 → 台账 reported→applied，动作留痕", async () => {
	const flow = await setupProposalFlow(proposalReport("kill_pid", "4242"));
	try {
		await flow.run();
		const key = approvalKey("kill_pid", { pid: 4242 });
		assert.ok(key !== null);
		await flow.harness.signal(flow.taskId, ApprovalDecision, key, { allow: true }, context);
		const settled = await flow.harness.waitForTask(flow.taskId, context);
		assert.equal(settled.state.outcome.status, "completed");

		assert.deepEqual(flow.killed, [4242], "应执行一次 kill");
		const ledger = await flow.harness.snapshot(Ledger, flow.conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "applied", "台账应推进到 applied");
		assert.equal(incident.actions.length, 1);
		assert.match(incident.actions[0]?.result ?? "", /applied/);
	} finally {
		await flow.harness.close(context);
	}
});

test("restart_service：审批卡片绑定 unit/recipe，批准后执行并推进 applied", async () => {
	const plan: RestartPlan = {
		serviceId: "redis",
		unit: "redis-server.service",
		scope: "system",
		state: "failed",
		subState: "failed",
		result: "exit-code",
		recipeDigest: "b".repeat(16),
		sudo: false,
		startupGraceMs: 0,
		remote: false,
	};
	const flow = await setupProposalFlow(proposalReport("restart_service", "redis"), {
		input: restartInput(),
		restart: plan,
	});
	try {
		await flow.run();
		const card = flow.cards.find((c) => c.kind === "approval");
		assert.ok(card !== undefined);
		assert.match(card.title, /restart_service/);
		assert.match(card.body, /redis-server\.service/);
		assert.match(card.body, /Result=exit-code/);

		const key = approvalKey("restart_service", { serviceId: "redis", recipeDigest: plan.recipeDigest });
		assert.ok(key !== null);
		await flow.harness.signal(flow.taskId, ApprovalDecision, key, { allow: true }, context);
		await flow.harness.waitForTask(flow.taskId, context);

		assert.deepEqual(flow.restarts, ["redis"]);
		const ledger = await flow.harness.snapshot(Ledger, flow.conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "applied");
		assert.equal(incident.actions[0]?.tool, "restart_service(redis)");
	} finally {
		await flow.harness.close(context);
	}
});

test("dry-run（applied=false）→ 只记录动作，台账保持 reported，不谎报 applied", async () => {
	const flow = await setupProposalFlow(proposalReport("kill_pid", "4242"), { applied: false });
	try {
		await flow.run();
		const key = approvalKey("kill_pid", { pid: 4242 });
		assert.ok(key !== null);
		await flow.harness.signal(flow.taskId, ApprovalDecision, key, { allow: true }, context);
		const settled = await flow.harness.waitForTask(flow.taskId, context);
		assert.equal(settled.state.outcome.status, "completed");

		const ledger = await flow.harness.snapshot(Ledger, flow.conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported", "dry-run 不得推进到 applied");
		assert.equal(incident.actions.length, 1);
		assert.match(incident.actions[0]?.result ?? "", /dry_run/);
	} finally {
		await flow.harness.close(context);
	}
});

test("M3-T6：拒绝后不执行 → 台账保持 reported，动作记录 denied", async () => {
	const flow = await setupProposalFlow(proposalReport("kill_pid", "4242"));
	try {
		await flow.run();
		const key = approvalKey("kill_pid", { pid: 4242 });
		assert.ok(key !== null);
		await flow.harness.signal(flow.taskId, ApprovalDecision, key, { allow: false }, context);
		await flow.harness.waitForTask(flow.taskId, context);

		assert.deepEqual(flow.killed, [], "拒绝后绝不能执行");
		const ledger = await flow.harness.snapshot(Ledger, flow.conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "reported", "单据停留在已报告（未处置）");
		assert.match(incident.actions[0]?.result ?? "", /denied/);
	} finally {
		await flow.harness.close(context);
	}
});

test("M3-T6：建议不被白名单接受 → 不发卡片、不执行，直接记账结束", async () => {
	// 这个测试用默认执行器（precheck 恒失败），模拟"建议越界"
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
	faux.setResponses([fauxAssistantMessage(proposalReport("clean_disk", "/etc"))]);
	const models = createModels();
	models.setProvider(faux.provider);
	const cards: NotifyEvent[] = [];
	const source = new SyntheticMetricsSource(fixedScript());
	await source.snapshot();

	const incident = createIncidentTask({
		getMetrics: () => source,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		notifier: { send: async (e) => { cards.push(e); return { delivered: true, note: "t" }; } },
		actionExecutor: {
			describeTarget: () => "dir /etc",
			precheck: () => ({ ok: false, reason: "目录 /etc 不在允许清单内", subject: "" }),
			execute: async () => ({ ok: false, applied: false, detail: "不应被调用" }),
		},
	});
	const registry = createRegistry();
	registry.install(incident.extension);
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
		}, context);
		const taskId = await harness.commit(
			(tx) =>
				tx.createTask(incident.task, diskInput(), {
					conversationId: root.id,
					ownership: { kind: "conversation" },
					background: true,
				}),
			context,
		);
		harness.resume();
		const settled = await harness.waitForTask(taskId, context);
		assert.equal(settled.state.outcome.status, "completed");
		assert.equal(cards.filter((c) => c.kind === "approval").length, 0, "越界建议不该打扰人");

		const ledger = await harness.snapshot(Ledger, root.id, context);
		const inc = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.match(inc.actions[0]?.result ?? "", /invalid_proposal/);
	} finally {
		await harness.close(context);
	}
});

// ---------- ⑥ M3-T4：审批过期路径 ----------

test("M3-T4：审批超时 → 不执行，台账保持 reported，动作记录 expired", async () => {
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
	faux.setResponses([fauxAssistantMessage(proposalReport("kill_pid", "4242"))]);
	const models = createModels();
	models.setProvider(faux.provider);

	const killed: number[] = [];
	const source = new SyntheticMetricsSource(fixedScript());
	await source.snapshot();

	const incident = createIncidentTask({
		getMetrics: () => source,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		notifier: { send: async () => ({ delivered: true, note: "t" }) },
		// 100ms 就过期：不用等人，直接验证超时分支
		approvalDeadlineMs: 100,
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
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
		}, context);
		const taskId = await harness.commit(
			(tx) =>
				tx.createTask(incident.task, diskInput(), {
					conversationId: root.id,
					ownership: { kind: "conversation" },
					background: true,
				}),
			context,
		);
		harness.resume();
		const settled = await harness.waitForTask(taskId, context);
		assert.equal(settled.state.outcome.status, "completed");

		assert.deepEqual(killed, [], "超时绝不能执行");
		const ledger = await harness.snapshot(Ledger, root.id, context);
		const inc = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(inc.status, "reported", "超时后单据停在已报告");
		assert.match(inc.actions[0]?.result ?? "", /expired/);
	} finally {
		await harness.close(context);
	}
});

// ---------- ⑦ M3-T7：工具化结构化提交（模型"填表"而非手写 JSON） ----------

import { fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createSubmitDiagnosisTool, DiagnosisSubmission } from "../src/diagnosis.js";
import { defineExtension } from "@earendil-works/pi-durable";

test("M3-T7：模型调用 submit_diagnosis → 报告经 document 读取，不经过任何文本解析", async () => {
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
	// 第一次：调用工具填表；第二次：简短收尾（工具结果回来后）
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("submit_diagnosis", {
					summary: "训练进程写满数据盘",
					evidence: ["checkpoint 每 40 秒写 2.1GB", "/data 96% 而 / 仅 45%"],
					suggestion: "清理历史 checkpoint",
					confidence: "high",
					proposed_tool: "clean_disk",
					proposed_target: "/data/runs/exp3",
					proposed_reason: "该目录是增长来源",
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("已完成提交。"),
	]);

	const models = createModels();
	models.setProvider(faux.provider);
	const source = new SyntheticMetricsSource(fixedScript());
	await source.snapshot();

	const submitTool = createSubmitDiagnosisTool();
	const incident = createIncidentTask({
		getMetrics: () => source,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		diagnosticTools: [submitTool],
		notifier: { send: async () => ({ delivered: true, note: "t" }) },
		approvalDeadlineMs: 60_000,
		actionExecutor: {
			describeTarget: (_t, target) => `dir ${target}`,
			precheck: () => ({ ok: true, reason: "", subject: "ok" }),
			planClean: async (target) => ({ ok: true, plan: fakeCleanPlan(target) }),
			execute: async () => ({ ok: true, applied: true, detail: "已执行" }),
		},
	});

	const registry = createRegistry();
	registry.install(incident.extension);
	// 工具必须注册进扩展，configure 才能解析到（实测：只传引用会 Tool not available）
	registry.install(defineExtension({ name: "test-diagnosis", tools: [submitTool] }));

	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	try {
		const root = await harness.root(context);
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: "disk_full:/data", severity: 3, detail: "96%" },
				openedAt: 1000,
			});
		}, context);
		const taskId = await harness.commit(
			(tx) =>
				tx.createTask(incident.task, diskInput(), {
					conversationId: root.id,
					ownership: { kind: "conversation" },
					background: true,
				}),
			context,
		);
		harness.resume();
		// 结构化提交会产出建议 → 任务进入 apply 并停靠等审批，所以这里要批准才能完成
		for (let i = 0; i < 300; i++) {
			const inspection = await harness.inspect(context);
			const task = inspection.tasks.find((t) => String(t.record.id) === String(taskId));
			if (task?.record.state.status === "sleeping") break;
			await new Promise((r) => setTimeout(r, 20));
		}
		const approveKey = approvalKey("clean_disk", {
			dir: "/data/runs/exp3",
			manifestDigest: CLEAN_DIGEST,
		});
		assert.ok(approveKey !== null);
		await harness.signal(taskId as never, ApprovalDecision, approveKey, { allow: true }, context);
		const settled = await harness.waitForTask(taskId, context);
		assert.equal(settled.state.outcome.status, "completed");

		const ledger = await harness.snapshot(Ledger, root.id, context);
		const inc = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(inc.status, "applied", "结构化提交 → 建议 → 执行应走通");
		assert.match(inc.reportSummary ?? "", /训练进程写满数据盘/);

		// 子会话里应存在该 document（结构化结果留痕）
		const subConversations = await harness.commit((tx) => tx.scanConversations({ ownerTaskId: taskId }, 10), context);
		assert.equal(subConversations.items.length, 1);
		const doc = await harness.snapshot(DiagnosisSubmission, subConversations.items[0]!.id, context);
		assert.equal(doc?.report?.proposed_target, "/data/runs/exp3");
		assert.equal(doc?.report?.evidence.length, 2, "evidence 是数组（Schema 强约束，不再需要字符串妥协）");
	} finally {
		await harness.close(context);
	}
});
