// 复现 gpu_leak 降级并诊断原因。
//
// 成本实验里 4 次中有 1 次降级（子会话 unanswered）。本脚本只跑那一个场景，
// 读子会话的 pi.live.runFailure 与转录尾部，弄清到底是哪一类失败。
//
// 用法：npx tsx scripts/debug-gpu-leak.ts

import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { Ledger, openIncident } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";
import type { Notifier, NotifyEvent, NotifyResult } from "../src/notify.js";
import { startApprovalServer } from "../src/server.js";
import { entryMessage, messageText } from "../src/text.js";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { IncidentInput } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;

const INPUT: Omit<IncidentInput, "incidentId" | "detectedAt"> = {
	fingerprint: "gpu_leak:gpu0",
	kind: "gpu_leak",
	severity: 2,
	detail: "GPU0 显存占用 95% 但利用率仅 2%",
	target: { mount: null, cmd: null, pattern: null, gpuIndex: 0 },
};

const SCRIPT = {
	base: {
		disks: [{ mount: "/data", usedPct: 55 }],
		gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }],
		processes: [{ pid: 7777, user: "lab", cmd: "python zombie_holder.py", state: "sleeping" as const }],
	},
	stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 55 }] }],
	loop: true,
};

async function main(): Promise<void> {
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();

	let sendImpl: (event: NotifyEvent) => Promise<NotifyResult> = async () => ({ delivered: false, note: "not ready" });
	const notifier: Notifier = { send: (event) => sendImpl(event) };

	const source = new SyntheticMetricsSource(SCRIPT);
	await source.snapshot();

	rmSync("./data", { recursive: true, force: true });
	const stack = await openSentryHarness(config, models, context, { metricsSource: source, notifier });
	const { harness, root, incident } = stack;
	const server = await startApprovalServer(harness, context, { port: 0, root });

	sendImpl = async (event) => {
		const match = event.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match !== null && event.title.includes("需要审批")) {
			const url = `${server.url}/approve/${match[1]}/${match[2]}`;
			setTimeout(() => void fetch(url, { method: "POST" }).catch(() => undefined), 300);
		}
		return { delivered: true, note: "auto" };
	};

	try {
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: { kind: INPUT.kind, fingerprint: INPUT.fingerprint, severity: 2, detail: INPUT.detail },
				openedAt: Date.now(),
			});
		}, context);
		const taskId = await root.commit(
			(tx) =>
				tx.createTask(
					incident.task,
					{ ...INPUT, incidentId: "inc-1", detectedAt: Date.now() },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();
		await harness.waitForTask(taskId, context);

		// ① 台账里的报告（看是否降级）
		const ledger = await harness.snapshot(Ledger, root.id, context);
		const record = ledger?.incidents[0];
		console.log("\n=== 台账 ===");
		console.log(`状态: ${record?.status}`);
		console.log(`报告: ${record?.reportSummary ?? "（无）"}`);

		// ② 子会话的 runFailure
		const children = await harness.commit((tx) => tx.scanConversations({ ownerTaskId: taskId }, 10), context);
		const child = children.items[0];
		if (child === undefined) {
			console.log("\n（没有诊断子会话）");
			return;
		}
		const live = await harness.snapshot(LiveDoc, child.id, context);
		console.log("\n=== 子会话 pi.live ===");
		console.log(`run: ${live?.run === undefined ? "（无进行中的运行）" : "有"}`);
		console.log(`runFailure: ${JSON.stringify(live?.runFailure ?? null, null, 2)}`);

		// ③ 子会话转录尾部：模型到底做了什么
		const view = await childView(harness, child.id);
		console.log(`\n=== 子会话转录（共 ${view.entries.length} 条，显示最后 8 条）===`);
		for (const entry of view.entries.slice(-8)) {
			const msg = entryMessage(entry);
			const role = (msg as { role?: string } | undefined)?.role ?? entry.kind;
			const text = messageText(msg).replace(/\s+/g, " ").slice(0, 160);
			const toolCalls = (entry as { model?: { content?: { type?: string; name?: string }[] }[] }).model?.[0]?.content
				?.filter((c) => c.type === "toolCall")
				.map((c) => `→${c.name}`)
				.join(" ");
			console.log(`- [${role}] ${text}${toolCalls === undefined || toolCalls === "" ? "" : ` ${toolCalls}`}`);
		}
	} finally {
		await server.close();
		await harness.close(context);
	}
}

async function childView(
	harness: Awaited<ReturnType<typeof openSentryHarness>>["harness"],
	conversationId: number,
): Promise<{ entries: readonly { kind: string; model?: unknown }[] }> {
	const conversation = await harness.conversation(conversationId as never, context);
	if (conversation === undefined) return { entries: [] };
	return conversation.context();
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
