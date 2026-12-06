// 混沌测试的被测进程（M4-T1）。
//
// 它跑一条**接近生产**的链路：真实 SQLite、真实 HTTP 审批通道、真实任务调度。
// 只替换两处：
//   · 模型 → faux（确定性、无网络延迟，让 kill 时机可控）
//   · 动作执行器 → 记录型（把每次执行追加到 data/actions.log，用于检测重复副作用）
//
// 语义：反复启动本进程并 kill -9，最终一次让它跑完。整套流程应当：
//   巡检开单 → 分诊诊断 → apply 停靠等审批 → 批准 → 执行 → 台账 applied
// 且无论中途被杀多少次，动作只执行一次、单据只有一条。

import { appendFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { approvalKey } from "../src/approval/key.js";
import { Ledger } from "../src/ledger.js";
import type { Notifier, NotifyEvent, NotifyResult } from "../src/notify.js";
import { startApprovalServer } from "../src/server.js";
import type { ActionExecutor } from "../src/tasks/incident.js";
import type { CleanPlan } from "../src/tools/clean.js";

const context = BACKGROUND_CONTEXT;
const ACTIONS_LOG = "./data/actions.log";

/** 固定的假清单：混沌测试只关心"动作恰好执行一次"，不真正碰文件系统。 */
const CLEAN_DIGEST = "c".repeat(64);
const FAKE_CLEAN: CleanPlan = {
	requested: "/data/runs/exp3",
	scannedDir: "/data/runs/exp3",
	allowedRoot: "/data/runs",
	files: [
		{
			path: "/data/runs/exp3/ckpt-old.pt",
			relPath: "exp3/ckpt-old.pt",
			size: 2_100_000_000,
			mtimeMs: 0,
			ino: 1,
			dev: 1,
		},
	],
	totalBytes: 2_100_000_000,
	digest: CLEAN_DIGEST,
	quarantineDir: "/data/runs/.sentry-trash/cccccccccccccccc",
	skipped: { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 },
};

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	loadEnvFile();
	const config = loadConfig();

	// 脚本化模型：诊断子代理直接"填表"提交报告（含处置建议）
	const faux = fauxProvider();
	const fauxModel = faux.getModel();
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

	// 记录型执行器：每次执行都留痕（混沌测试据此统计重复副作用）
	const executor: ActionExecutor = {
		describeTarget: (tool, target) => (tool === "clean_disk" ? `dir ${target}` : `pid ${target} | lab | python train.py`),
		precheck: () => ({ ok: true, reason: "", subject: "ok" }),
		planClean: async () => ({ ok: true, plan: FAKE_CLEAN }),
		execute: async (tool, target) => {
			appendFileSync(ACTIONS_LOG, `${tool}\t${target}\n`, "utf8");
			return { ok: true, applied: true, detail: `已清理 ${target}` };
		},
	};

	// 可后设的 notifier：server 需要 harness，harness 需要 notifier——用可变引用解开循环。
	let sendImpl: (event: NotifyEvent) => Promise<NotifyResult> = async () => ({
		delivered: false,
		note: "server 尚未就绪",
	});
	const notifier: Notifier = { send: (event) => sendImpl(event) };

	const stack = await openSentryHarness(config, models, context, {
		notifier,
		diagnosticModel: { provider: fauxModel.provider, modelId: fauxModel.id },
		actionExecutor: executor,
	});
	const { harness, root, metrics, patrol } = stack;
	const server = await startApprovalServer(harness, context, { port: 0, root });

	// 自动批准器：收到"需要审批"卡片后延迟 600ms 点批准（模拟人，同时留出 kill 窗口）
	sendImpl = async (event: NotifyEvent) => {
		const match = event.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match !== null && event.title.includes("需要审批")) {
			const url = `${server.url}/approve/${match[1]}/${match[2]}`;
			setTimeout(() => {
				void fetch(url, { method: "POST" }).catch(() => undefined);
			}, 600);
		}
		return { delivered: true, note: "auto-approver" };
	};

	// 审批巡检器：模拟"人定时打开面板看 GET /pending 并处理"。
	//
	// 为什么必须有它？——审批卡片有 memo 去重（重跑不重复轰炸），所以进程被 kill 后重启，
	// 卡片**不会重发**。如果只依赖"收到卡片才批准"，流程会一直停到 30 分钟超时。
	// 生产里人可以从 /pending 主动看到待审批任务，这里把那个动作自动化。
	const approver = setInterval(() => {
		void (async () => {
			try {
				const inspection = await harness.inspect(context);
				const pendingIncident = inspection.tasks.find(
					(t) => t.record.kind === "sentry.incident" && t.record.state.status === "sleeping",
				);
				if (pendingIncident === undefined) return;
				// faux 模型固定建议 clean_disk(/data/runs/exp3)，审批键绑定假清单的摘要
				const key = approvalKey("clean_disk", {
					dir: FAKE_CLEAN.requested,
					manifestDigest: FAKE_CLEAN.digest,
				});
				if (key === null) return;
				await fetch(`${server.url}/approve/${String(pendingIncident.record.id)}/${key}`, { method: "POST" });
			} catch {
				// 进程正在被 kill，忽略
			}
		})();
	}, 400);

	try {
		await root.configure({ model: { provider: fauxModel.provider, modelId: fauxModel.id } }, context);
		await metrics.snapshot();
		harness.resume();
		await patrol.ensureStarted(harness, root, config, context);

		// 等流程跑到"台账 applied"或超时（本轮可能被杀，等不到就退出）
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			const snapshot = await harness.snapshot(Ledger, root.id, context);
			if (snapshot?.incidents[0]?.status === "applied") break;
			await sleep(150);
		}
	} finally {
		clearInterval(approver);
		await server.close();
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error("[chaos-worker] 失败:", err instanceof Error ? err.message : err);
	process.exit(1);
});
