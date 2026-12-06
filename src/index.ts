// gpu-sentinel 入口（M1-T6：守护进程化）。
// 三种模式：
//   node dist/index.js                 守护进程：打开 SQLite Harness → resume() → 幂等启动巡检 → 常驻
//   node dist/index.js --ask "问题"     一问一答：提交 → 等待回答 → 打印文本与 usage → 关闭
//   node dist/index.js --status        只读查看会话历史与累计用量
// 守护进程的重开循环：harness.closed 为 failed（存储错误等）→ 2s 后重开（错误模型规则 1 的宿主义务：
// 提交是原子的，重开即恢复一致状态）；SIGINT/SIGTERM 优雅关闭。
// 注意：同一时刻只有一个进程可以写存储——守护进程运行时不要再开第二个进程（--status/--ask）。

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SessionEnd } from "@earendil-works/pi-durable";
import { loadConfig, type SentryConfig } from "./config.js";
import { loadEnvFile } from "./env.js";
import {
	describeEntry,
	messageText,
	openSentryHarness,
	readAnswerEntry,
	STORAGE_PATH,
	type SentryStack,
} from "./harness.js";
import { createSentryModels } from "./models.js";
import { Ledger, summarize } from "./ledger.js";
import { startApprovalServer } from "./server.js";

const context = BACKGROUND_CONTEXT;

async function withStack<T>(fn: (stack: SentryStack) => Promise<T>): Promise<T> {
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const stack = await openSentryHarness(config, models, context);
	stack.harness.closed.then((end) => {
		if (end.kind === "failed") console.error("[gpu-sentinel] harness 异常关闭:", end.error);
	});
	try {
		return await fn(stack);
	} finally {
		await stack.harness.close(context);
	}
}

async function printStatus(stack: SentryStack): Promise<void> {
	const { harness, root } = stack;
	const watch = await root.watch(context);
	try {
		const view = watch.value;
		console.log(`[gpu-sentinel] 会话 ${root.id}（存储: ${STORAGE_PATH}）`);
		console.log(`[gpu-sentinel] 视图窗口条目 ${view.entries.length} 条（窗口上限 50；完整历史在 SQLite，不随重启丢失）`);
		for (const entry of view.entries.slice(-8)) console.log(`  · ${describeEntry(entry)}`);
		const usage = await harness.usage(context);
		const models = Object.entries(usage.models ?? {});
		if (models.length > 0) {
			console.log("[gpu-sentinel] 累计用量（按 provider/model）:");
			for (const [key, value] of models) console.log(`  · ${key}: ${JSON.stringify(value)}`);
		} else {
			console.log("[gpu-sentinel] 累计用量: 空");
		}

		// 值班台账：与转录同事务维护的结构化账本（MTTR / 降噪比等统计的唯一来源）
		const ledger = await harness.snapshot(Ledger, root.id, context);
		if (ledger === undefined) {
			console.log("[gpu-sentinel] 台账: 尚未开单");
		} else {
			const s = summarize(ledger);
			const mttr = s.avgMttrMs === null ? "—（尚无已结案单据）" : `${(s.avgMttrMs / 1000).toFixed(1)}s`;
			const ttr = s.avgTimeToReportMs === null ? "—" : `${(s.avgTimeToReportMs / 1000).toFixed(1)}s`;
			console.log(
				`[gpu-sentinel] 台账: ${s.total} 单（open ${s.open} / reported ${s.reported} / applied ${s.applied} / ` +
					`unresolved ${s.unresolved} / closed ${s.closed} / dismissed ${s.dismissed}），检测→报告 ${ttr}，平均处置 ${mttr}，复发 ${s.recurrent}，` +
					`生效抑制 ${s.activeSuppressions}`,
			);
			for (const inc of ledger.incidents.slice(-5)) {
				console.log(
					`  · ${inc.id} [P${inc.severity}] ${inc.status} ${inc.fingerprint}（命中 ${inc.hits} 次）${inc.detail}` +
						(inc.closeReason === null ? "" : ` [结案:${inc.closeReason}]`) +
						(inc.dismissReason === null ? "" : ` [驳回:${inc.dismissReason}]`),
				);
			}
		}
	} finally {
		await watch.stop();
	}
}

async function askOnce(question: string): Promise<void> {
	await withStack(async ({ harness, root }) => {
		harness.resume(); // 提交/等待本身也会启动调度器；显式调用以示恢复语义
		console.log(`[gpu-sentinel] 提问: ${question}`);
		const submission = await root.submit(
			{ type: "input", content: question, requestId: `ask-${Date.now()}` },
			context,
		);
		const settled = await submission.wait(context);
		if (settled.status === "done" && settled.type === "input") {
			const entry = await readAnswerEntry(root, settled.answer, context);
			const first = (entry?.model as { role?: string; content?: unknown; usage?: unknown }[] | undefined)?.[0];
			console.log(`[gpu-sentinel] 回答: ${messageText(first)}`);
			console.log(`[gpu-sentinel] usage: ${JSON.stringify(first?.usage ?? null)}`);
		} else {
			console.error(`[gpu-sentinel] 未得到回答: status=${settled.status}`);
			console.error(JSON.stringify(settled, null, 2));
			process.exitCode = 1;
		}
	});
}

/**
 * 守护进程主循环（M1-T6）。
 * 为什么是 while + 重开，而不是 try/catch 包一圈？因为 harness 的失败是【异步】浮出的：
 * 存储错误让 harness 自行关闭（closed 落定为 failed），此刻任何 await 都可能早已返回。
 * 正确姿势是"订阅 closed，失败则整体重开"——重开是安全的，因为提交是原子的、状态一致。
 */
async function daemon(): Promise<void> {
	loadEnvFile();
	const config: SentryConfig = loadConfig();
	const models = createSentryModels();
	console.log(`[gpu-sentinel] daemon 启动（存储: ${STORAGE_PATH}，巡检周期 ${config.patrol.intervalMs}ms）`);

	let reopenAttempt = 0;
	for (;;) {
		const stack = await openSentryHarness(config, models, context);
		const { harness, root } = stack;
		console.log("[gpu-sentinel] harness opened");
		await printStatus(stack);
		harness.resume(); // 恢复上一个进程留下的未完成任务，并启动调度器（到点唤醒巡检）
		const patrolId = await stack.patrol.ensureStarted(harness, root, config, context);
		console.log(`[gpu-sentinel] 巡检任务已确保运行: ${patrolId}（key="patrol" 幂等，重启不产生第二个巡检）`);

		// 审批通道（M3-T3）：卡片里的 POST /approve/<taskId>/<key> 在这里落地。
		// 默认只监听 127.0.0.1；配置 server.token 后需要 Authorization: Bearer。
		const approvalServer = await startApprovalServer(harness, context, {
			port: config.server.port,
			host: config.server.host,
			token: config.server.token,
			root,
			dismissSuppressMs: config.lifecycle.dismissSuppressMs,
		});
		console.log(`[gpu-sentinel] 审批通道: ${approvalServer.url}（GET /pending 查待审批）`);
		reopenAttempt = 0;

		// 等"优雅关闭"或"harness 自身失败"二者先到。
		let shutdownRequested = false;
		const shutdown = new Promise<void>((resolve) => {
			const handler = (): void => {
				shutdownRequested = true;
				resolve();
			};
			process.once("SIGINT", handler);
			process.once("SIGTERM", handler);
		});
		const end: SessionEnd | null = await Promise.race([shutdown.then(() => null), harness.closed]);

		await approvalServer.close().catch(() => undefined);
		try {
			await harness.close(context);
		} catch {
			// closed 已落定时 close 可能再抛一次；忽略
		}
		if (shutdownRequested || end === null || end.kind !== "failed") {
			console.log("[gpu-sentinel] daemon 退出");
			return;
		}
		reopenAttempt += 1;
		console.error(
			`[gpu-sentinel] harness 失败关闭: ${String(end.error)}；2s 后重开（第 ${reopenAttempt} 次）。提交是原子的，重开即恢复一致状态。`,
		);
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
}

// ---------- 参数分发 ----------

function usageHint(): never {
	console.error(`用法:
  npm start                 守护进程（巡检常驻；SIGINT 优雅关闭）
  npm start -- --ask "问题"  一问一答（真实调用模型；勿与守护进程同时运行）
  npm start -- --status     只读查看历史与用量`);
	process.exit(1);
}

async function main(): Promise<void> {
	const [mode, ...rest] = process.argv.slice(2);
	if (mode === undefined || mode === "") {
		await daemon();
	} else if (mode === "--ask") {
		const question = rest.join(" ").trim();
		if (question === "") usageHint();
		await askOnce(question);
	} else if (mode === "--status") {
		await withStack(printStatus);
	} else {
		usageHint();
	}
}

main().catch((err: unknown) => {
	console.error("[gpu-sentinel] fatal:", err);
	process.exit(1);
});
