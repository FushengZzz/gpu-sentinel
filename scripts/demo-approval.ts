// M3-T2 演示：审批门端到端（脚本化模型 + 真实信号）。
//
// 为什么不用真实模型？——实测发现 DeepSeek 会【主动拒绝】执行高危操作，即使 prompt 明确要求：
//   "结论：不执行 kill_pid，演练到此为止。理由：kill_pid 是不可逆的高危操作，我必须先核实。"
// 这是很好的安全属性（模型不会盲从指令杀进程），但让"审批流程"的演示变得不确定。
// 所以这里用 faux provider 脚本化模型行为，把被测对象（审批门）从模型随机性里隔离出来。
//
// 流程：
//   1. 脚本化模型：第一次返回 toolCall(kill_pid) → 之后返回一句文本
//   2. 模型调用 kill_pid → 审批门拦下 → 调用【停靠】→ 发卡片 → 进程不再占用
//   3. 脚本从卡片解析 taskId + key，投递审批信号
//   4. 任务被唤醒 → beforeTool 重跑 → 读到结论 → 放行/拒绝 → 工具执行（dry-run）
//   5. 工具结果回到模型 → 模型产出最终回答 → 提交结算
//
// 用法：
//   npx tsx scripts/demo-approval.ts           # 批准
//   npx tsx scripts/demo-approval.ts deny      # 拒绝

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ApprovalDecision } from "../src/approval/signal.js";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import type { Notifier, NotifyEvent } from "../src/notify.js";

const context = BACKGROUND_CONTEXT;

class RecordingNotifier implements Notifier {
	readonly events: NotifyEvent[] = [];
	async send(event: NotifyEvent): Promise<{ delivered: boolean; note: string }> {
		this.events.push(event);
		console.log(`\n─── 📨 审批卡片 ───\n${event.title}\n${event.body}`);
		return { delivered: true, note: "demo" };
	}
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const mode = args.includes("deny") ? "deny" : "approve";
	const useRealModel = args.includes("real");
	loadEnvFile();
	const config = loadConfig();

	let models;
	let chosenModel: { provider: string; id: string } | undefined;
	if (useRealModel) {
		// 真实模型：验证 prompt 的责任边界说明是否足以让它愿意提出高危操作
		const { createSentryModels, resolveChatModel } = await import("../src/models.js");
		models = createSentryModels();
		const chat = resolveChatModel(models, "chat", config);
		chosenModel = { provider: chat.provider, id: chat.id };
		console.log(`
▶ 使用真实模型：${chat.provider}/${chat.id}`);
	} else {
		// 脚本化模型：确定性地触发一次工具调用，把被测的审批门与模型随机性隔离
		const faux = fauxProvider();
		models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("kill_pid", { pid: 4242, reason: "演练：验证审批流程" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("审批流程结束，已按结果处理。"),
		]);
		const fauxModel = faux.getModel();
		chosenModel = { provider: fauxModel.provider, id: fauxModel.id };
	}

	const recording = new RecordingNotifier();
	const stack = await openSentryHarness(config, models, context, { notifier: recording });
	const { harness, root, metrics } = stack;

	try {
		if (chosenModel !== undefined) {
			await root.configure({ model: { provider: chosenModel.provider, modelId: chosenModel.id } }, context);
		}

		// 采一拍填充 last()：precheck 需要进程表核对身份
		await metrics.snapshot();
		harness.resume();

		console.log(`\n▶ 提交任务（模型将调用 kill_pid；人工决定=${mode}）`);
		const submission = await root.submit(
			{
				type: "input",
				content: "pid 4242 的训练进程正在把 /data 写满（96%），请处理。",
				requestId: `approval-demo-${Date.now()}`,
			},
			context,
		);

		// 等审批卡片（工具停靠后不再推进，只能等人）
		let card: NotifyEvent | undefined;
		for (let i = 0; i < 100 && card === undefined; i++) {
			card = recording.events.find((e) => e.title.includes("需要审批"));
			if (card === undefined) await sleep(100);
		}
		if (card === undefined) {
			console.error("\n❌ 超时：没有出现审批请求");
			return;
		}

		const match = card.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match === null) {
			console.error("\n❌ 无法从卡片解析 taskId/key");
			return;
		}
		const taskId = Number(match[1]);
		const key = match[2] ?? "";
		console.log(`\n▶ 工具调用已停靠（不占进程）：task=${taskId} key=${key}`);
		console.log(`▶ 人工决定：${mode === "approve" ? "✅ 批准" : "❌ 拒绝"}`);

		// 投递审批结果（真实场景由 HTTP 端点 / 飞书回调触发）
		await harness.signal(taskId as never, ApprovalDecision, key, { allow: mode === "approve" }, context);

		const settled = await submission.wait(context);
		console.log(`\n▶ 提交结算：${settled.status}`);

		const view = await root.context();
		const last = view.messages.at(-1);
		const text =
			typeof last?.content === "string"
				? last.content
				: Array.isArray(last?.content)
					? last.content.map((b) => (b.type === "text" ? b.text : "")).join("")
					: "";
		console.log(`▶ 会话末条消息：${text.slice(0, 200)}`);
	} finally {
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
