// M3-T3 演示：审批走 HTTP 通道（真实 flash + 真实 server）。
//
// 与 demo-suggest.ts 的唯一区别：批准动作不再是进程内直接调 harness.signal，
// 而是 `POST /approve/<taskId>/<key>` —— 也就是卡片上印的那个地址。
// 这证明"人在别处（手机/浏览器/curl）点一下"和"程序内部批准"走的是同一条路。
//
// 用法：
//   npx tsx scripts/demo-http.ts            # 脚本自己发 HTTP 批准
//   npx tsx scripts/demo-http.ts deny       # 发送拒绝
//   npx tsx scripts/demo-http.ts wait       # 只起服务，等你手动 curl

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { Ledger, openIncident, summarize, type IncidentRecord } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";
import { startApprovalServer } from "../src/server.js";
import type { IncidentInput } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;

class RecordingNotifier implements Notifier {
	readonly events: NotifyEvent[] = [];
	async send(event: NotifyEvent): Promise<{ delivered: boolean; note: string }> {
		this.events.push(event);
		console.log(`\n─── 📨 审批卡片 ───\n${event.body}`);
		return { delivered: true, note: "demo" };
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const mode = process.argv[2] ?? "approve";
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const recording = new RecordingNotifier();
	const stack = await openSentryHarness(config, models, context, { notifier: recording });
	const { harness, root, metrics, incident } = stack;

	const server = await startApprovalServer(harness, context, {
		port: config.server.port,
		token: config.server.token,
		root,
		dismissSuppressMs: config.lifecycle.dismissSuppressMs,
	});
	console.log(`\n▶ 审批通道: ${server.url}`);

	try {
		await metrics.snapshot();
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
			openIncident(ledger, {
				finding: { kind: "disk_full", fingerprint: input.fingerprint, severity: 3, detail: input.detail },
				openedAt: input.detectedAt,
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
		harness.resume();

		// 等流程停在审批
		let card: NotifyEvent | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = recording.events.find((e) => e.title.includes("需要审批"));
			if (card === undefined) await sleep(200);
		}
		if (card === undefined) {
			console.log("\n▶ 流程已结束（模型未给出建议或建议未通过校验）");
			return;
		}

		const match = card.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match === null) return;
		const approvalTaskId = match[1];
		const key = match[2];

		const pending = (await (await fetch(`${server.url}/pending`)).json()) as {
			pending: { taskId: string; kind: string }[];
		};
		console.log(`▶ GET /pending → ${JSON.stringify(pending.pending)}`);

		if (mode === "wait") {
			console.log(`\n▶ 服务保持运行。请另开终端执行：`);
			console.log(`   curl -X POST ${server.url}/approve/${approvalTaskId}/${key}`);
			console.log(`   （按 Ctrl+C 结束）`);
			await new Promise(() => undefined);
			return;
		}

		const action = mode === "deny" ? "deny" : "approve";
		console.log(`\n▶ POST ${server.url}/${action}/${approvalTaskId}/${key}`);
		const response = await fetch(`${server.url}/${action}/${approvalTaskId}/${key}`, { method: "POST" });
		console.log(`   HTTP ${response.status}: ${await response.text()}`);

		await harness.waitForTask(taskId, context);

		const snapshot = await harness.snapshot(Ledger, root.id, context);
		const record: IncidentRecord | undefined = snapshot?.incidents.find((i) => i.id === "inc-1");
		console.log(`\n▶ 最终单据: ${record?.status}`);
		console.log(`▶ 动作: ${JSON.stringify(record?.actions, null, 2)}`);
		if (snapshot !== undefined) console.log(`▶ 统计: ${JSON.stringify(summarize(snapshot))}`);
	} finally {
		await server.close();
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
