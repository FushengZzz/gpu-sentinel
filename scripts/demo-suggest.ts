// M3-T6 演示：建议-执行分离（真实 deepseek-flash）。
//
// 验证的核心问题：flash 拒绝"调用"高危工具，但它愿意"建议"吗？
//   如果是 → 不换模型也能走通"诊断 → 建议 → 审批 → 执行"。
//
// 流程：
//   1. 手动采一拍 → 创建分诊任务（跳过巡检，便于聚焦）
//   2. 诊断子代理（flash + 只读工具）产出 DiagnosisReport，其中可能带 proposed_tool
//   3. propose 写报告+台账；若有建议 → 进入 apply
//   4. apply：校验建议 → 发审批卡片 → 停靠等信号
//   5. 脚本投递审批结果 → 系统执行（dry-run）→ 台账 applied / 保持 reported
//
// 用法：
//   npx tsx scripts/demo-suggest.ts           # 批准
//   npx tsx scripts/demo-suggest.ts deny      # 拒绝

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ApprovalDecision } from "../src/approval/signal.js";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { Ledger, summarize, type IncidentRecord } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";
import type { IncidentInput } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;

class RecordingNotifier implements Notifier {
	readonly events: NotifyEvent[] = [];
	async send(event: NotifyEvent): Promise<{ delivered: boolean; note: string }> {
		this.events.push(event);
		console.log(`\n─── 📨 ${event.title} ───\n${event.body}`);
		return { delivered: true, note: "demo" };
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const mode = process.argv[2] === "deny" ? "deny" : "approve";
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const recording = new RecordingNotifier();
	const stack = await openSentryHarness(config, models, context, { notifier: recording });
	const { harness, root, metrics, incident } = stack;

	try {
		await metrics.snapshot(); // 填充 last()，供子代理的只读工具读取

		// 开单 + 创建分诊任务（模拟巡检 judge 阶段做的事）
		const input: IncidentInput = {
			incidentId: "inc-1",
			fingerprint: "disk_full:/data",
			kind: "disk_full",
			severity: 3,
			detail: "挂载点 /data 使用率 96.0%（阈值 90%）",
			detectedAt: Date.now(),
			target: { mount: "/data", cmd: null, pattern: null, gpuIndex: null },
		};
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			ledger.incidents.push({
				id: "inc-1",
				fingerprint: input.fingerprint,
				kind: input.kind,
				severity: input.severity,
				detail: input.detail,
				openedAt: input.detectedAt,
				lastSeenAt: input.detectedAt,
				hits: 1,
				status: "open",
				reportSummary: null,
				reportedAt: null,
				actions: [],
				closedAt: null,
				closeReason: null,
				dismissedAt: null,
				dismissReason: null,
			});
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
		console.log(`\n▶ 分诊任务已创建: ${String(taskId)}（诊断模型: ${config.model.diagnostic}）`);
		harness.resume();

		// 等流程停在"需要审批"（说明模型给出了建议）或任务直接结束（说明模型没建议）
		let card: NotifyEvent | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = recording.events.find((e) => e.title.includes("需要审批"));
			if (card !== undefined) break;
			const inspection = await harness.inspect(context);
			const task = inspection.tasks.find((t) => String(t.record.id) === String(taskId));
			if (task === undefined) break; // 任务已结束
			await sleep(200);
		}

		const ledgerOf = async (): Promise<IncidentRecord> => {
			const snapshot = await harness.snapshot(Ledger, root.id, context);
			const found = snapshot?.incidents.find((i) => i.id === "inc-1");
			if (found === undefined) throw new Error("台账里找不到 inc-1");
			return found;
		};

		if (card === undefined) {
			const incidentRecord = await ledgerOf();
			console.log("\n▶ 任务已结束（模型未给出处置建议，或建议未通过校验）");
			console.log(`  单据状态: ${incidentRecord.status}`);
			console.log(`  报告摘要: ${incidentRecord.reportSummary ?? "（无）"}`);
			if (incidentRecord.actions.length > 0) {
				console.log(`  动作记录: ${JSON.stringify(incidentRecord.actions)}`);
			}
			return;
		}

		const match = card.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match === null) {
			console.error("\n❌ 无法从卡片解析 taskId/key");
			return;
		}
		const approvalTaskId = Number(match[1]);
		const key = match[2] ?? "";
		console.log(`\n▶ 已停靠等待审批：task=${approvalTaskId} key=${key}`);
		console.log(`▶ 人工决定：${mode === "approve" ? "✅ 批准" : "❌ 拒绝"}`);

		await harness.signal(approvalTaskId as never, ApprovalDecision, key, { allow: mode === "approve" }, context);
		await harness.waitForTask(taskId, context);

		const incidentRecord = await ledgerOf();
		console.log(`\n▶ 最终单据状态: ${incidentRecord.status}`);
		console.log(`▶ 动作记录: ${JSON.stringify(incidentRecord.actions, null, 2)}`);
		const snapshot = await harness.snapshot(Ledger, root.id, context);
		if (snapshot !== undefined) {
			const s = summarize(snapshot);
			console.log(`\n▶ 台账统计: 共 ${s.total} 单，检测→报告 ${s.avgTimeToReportMs ?? "—"}ms`);
		}
	} finally {
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
