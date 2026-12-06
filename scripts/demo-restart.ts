// M3-T5 演示：重启穿越审批（跨进程验证）。
//
// 这是整个 M3 最有说服力的一个演示：任务停在"等人批准"时，**进程完全退出**，
// 再启动一个新进程打开同一个 SQLite —— 待审批的任务还在，批准后照常执行。
//
// 对比：如果审批是用 `await new Promise()` 或内存里的 Promise 实现的，
// 进程一死，等待就永远消失了（还留下一张永远没人能处理的卡片）。
//
// 用法（两步）：
//   npx tsx scripts/demo-restart.ts phase1   # 创建任务并停在审批，然后退出进程
//   npx tsx scripts/demo-restart.ts phase2   # 新进程：确认任务仍在 → 通过 HTTP 批准 → 执行
//
// 中间可以随意 kill -9 / 关机 / 等一晚上，phase2 都能接着来。

import { readFileSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness, STORAGE_PATH } from "../src/harness.js";
import { Ledger, openIncident, summarize } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";
import { startApprovalServer } from "../src/server.js";
import type { IncidentInput } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;
const HANDOFF = "./data/pending.json";

class RecordingNotifier implements Notifier {
	readonly events: NotifyEvent[] = [];
	async send(event: NotifyEvent): Promise<{ delivered: boolean; note: string }> {
		this.events.push(event);
		return { delivered: true, note: "demo" };
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

function baseConfig() {
	loadEnvFile();
	return loadConfig();
}

async function phase1(): Promise<void> {
	const config = baseConfig();
	const models = createSentryModels();
	const recording = new RecordingNotifier();
	const stack = await openSentryHarness(config, models, context, { notifier: recording });
	const { harness, root, metrics, incident } = stack;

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
		console.log(`▶ 分诊任务已创建: ${String(taskId)}`);
		harness.resume();

		let card: NotifyEvent | undefined;
		for (let i = 0; i < 300 && card === undefined; i++) {
			card = recording.events.find((e) => e.title.includes("需要审批"));
			if (card === undefined) await sleep(200);
		}
		if (card === undefined) {
			console.log("▶ 模型未给出建议或建议未通过校验，流程没有停在审批上");
			return;
		}
		const match = card.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match === null) return;
		writeFileSync(
			HANDOFF,
			JSON.stringify({ taskId: Number(match[1]), key: match[2], at: new Date().toISOString() }, null, 2),
			"utf8",
		);
		console.log(`▶ 已停靠在审批：task=${match[1]} key=${match[2]}`);
		console.log(`▶ 握手信息已写入 ${HANDOFF}`);
		console.log(`▶ 现在退出本进程（存储: ${STORAGE_PATH}）—— 内存里的一切都会消失，除了 SQLite 里的状态`);
	} finally {
		await harness.close(context);
	}
}

async function phase2(): Promise<void> {
	const config = baseConfig();
	const models = createSentryModels();
	const handoff = JSON.parse(readFileSync(HANDOFF, "utf8")) as { taskId: number; key: string; at: string };
	console.log(`▶ 读到 phase1 的握手信息（${handoff.at}）`);

	const stack = await openSentryHarness(config, models, context);
	const { harness, root } = stack;
	const server = await startApprovalServer(harness, context, {
		port: config.server.port,
		token: config.server.token,
		root,
		dismissSuppressMs: config.lifecycle.dismissSuppressMs,
	});
	try {
		harness.resume();

		const pending = (await (await fetch(`${server.url}/pending`)).json()) as {
			pending: { taskId: string; kind: string }[];
		};
		console.log(`▶ 新进程 GET /pending → ${JSON.stringify(pending.pending)}`);
		if (!pending.pending.some((p) => p.taskId === String(handoff.taskId))) {
			console.log("❌ 待审批任务不见了——状态没有活过重启");
			return;
		}
		console.log("✅ 任务仍在等待审批（它的「等待」存在磁盘里，不在任何进程的内存里）");

		console.log(`\n▶ POST ${server.url}/approve/${handoff.taskId}/${handoff.key}`);
		const response = await fetch(`${server.url}/approve/${handoff.taskId}/${handoff.key}`, { method: "POST" });
		console.log(`   HTTP ${response.status}: ${(await response.text()).replace(/\s+/g, " ")}`);

		await harness.waitForTask(handoff.taskId as never, context);
		const ledger = await harness.snapshot(Ledger, root.id, context);
		if (ledger !== undefined) {
			console.log(`\n▶ 最终台账: ${JSON.stringify(summarize(ledger))}`);
			for (const inc of ledger.incidents) {
				console.log(`  · ${inc.id} ${inc.status} · ${inc.fingerprint}`);
				for (const a of inc.actions) console.log(`    动作: ${a.result}`);
			}
		}
	} finally {
		await server.close();
		await harness.close(context);
	}
}

const phase = process.argv[2];
const run = phase === "phase1" ? phase1 : phase === "phase2" ? phase2 : undefined;
if (run === undefined) {
	console.error("用法: npx tsx scripts/demo-restart.ts phase1 | phase2");
	process.exit(1);
}
run().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
