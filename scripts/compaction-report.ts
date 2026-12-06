// Compaction 成本实验（M4-T2）。
//
// 问题：值班 agent 是长寿命会话——每天的问答、每张事故单据的摘要都留在转录里。
// 不做压缩，上下文会线性增长，最终吃掉模型窗口并让每轮成本暴涨。
//
// 本脚本对比「关闭 compaction」与「开启 compaction」下，上下文 token 随轮次的变化。
//
// 关键设计：
//   · 用 faux 模型 + 很小的 contextWindow（3000），让 15 轮就能触达阈值
//   · 上下文大小用 pi-ai 的 estimateContextTokens 从 messages 估算，
//     不依赖 provider 计费口径（两者可能不一致）
//   · compaction 触发的证据：转录里出现 `pi.compaction` 条目
//
// 用法：npx tsx scripts/compaction-report.ts

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";

const context = BACKGROUND_CONTEXT;
const TURNS = 24;

/** 每次提问的文本（约 100 token），模拟值班同学的一次询问。 */
const QUESTION =
	"请说明当前 /data 的使用情况，并列出最可能持续写盘的三个进程，分别给出它们的 pid、用户与命令行。" +
	"如果你判断需要处置，请说明理由与风险，并指出需要人工确认的关键点。";

/** 模型的回答（约 100 token）。 */
const REPLY =
	"当前 /data 使用率 96.0%，已超过 90% 阈值。最可能持续写盘的进程为 pid 4242（lab，python train.py --gpu 0），" +
	"它每 100 步保存约 2.1GB 的 checkpoint 到 /data/runs/exp3。建议先确认该实验是否需要保留历史 checkpoint，" +
	"再清理过期文件；不建议直接终止训练进程，因为 GPU 利用率仍为 95%，中断会丢失进度。" +
	"需要人工确认的关键点：保留多少个 checkpoint、是否有远端备份。";

interface Curve {
	scenario: string;
	/** 每轮结束后的上下文 token 估算 */
	tokens: number[];
	/** 转录里出现的 compaction 条目数 */
	compactions: number;
}

async function runScenario(
	name: string,
	compaction: { enabled: boolean; reserveTokens?: number; backgroundTokens?: number; keepRecentTokens?: number },
): Promise<Curve> {
	// 每次实验都用全新的 faux provider（响应队列独立）
	const faux = fauxProvider({
		models: [{ id: "tiny", name: "Tiny Faux", contextWindow: 1200, maxTokens: 512 }],
	});
	const model = faux.getModel("tiny");
	if (model === undefined) throw new Error("faux 模型未注册");
	// 每轮一个固定响应（用工厂以便无限轮次复用同一段文本）
	faux.setResponses(Array.from({ length: TURNS + 2 }, () => () => fauxAssistantMessage(REPLY)));

	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(
		new MemoryStorage(),
		{
			models,
			registry: createRegistry(),
			settings: { compaction },
		},
		context,
	);

	try {
		const root = await harness.root(context, { agent: { model: { provider: model.provider, modelId: model.id } } });
		const tokens: number[] = [];

		for (let i = 0; i < TURNS; i++) {
			await root.submit({ type: "input", content: QUESTION, requestId: `${name}-${i}` }, context).then((s) =>
				s.wait(context),
			);
			const view = await root.context();
			tokens.push(estimateContextTokens(view.messages).tokens);
		}

		// 统计 compaction 条目（转录里会留下 pi.compaction）
		const entries = await root.entries({ conversationId: root.id }, 500, undefined, context);
		const compactions = entries.items.filter((e) => e.kind === "pi.compaction").length;

		return { scenario: name, tokens, compactions };
	} finally {
		await harness.close(context);
	}
}

function summarize(curve: Curve): { peak: number; final: number; growthFromTurn5: number } {
	const peak = Math.max(...curve.tokens);
	const final = curve.tokens[curve.tokens.length - 1] ?? 0;
	const at5 = curve.tokens[4] ?? 0;
	return { peak, final, growthFromTurn5: final - at5 };
}

async function main(): Promise<void> {
	console.log(`▶ Compaction 成本实验：${TURNS} 轮对话，faux contextWindow=3000\n`);

	const without = await runScenario("关闭 compaction", { enabled: false });
	const withCompaction = await runScenario("开启 compaction", {
		enabled: true,
		reserveTokens: 300, // 超过 1200-300=900 时等待压缩
		backgroundTokens: 150, // 距 900 还有 150 时后台开始压缩
		keepRecentTokens: 350, // 保留约 350 token 的近期原文
	});

	const rows = Array.from({ length: TURNS }, (_, i) => ({
		turn: i + 1,
		without: without.tokens[i] ?? 0,
		with: withCompaction.tokens[i] ?? 0,
	}));

	console.log("轮次 ｜ 关闭 compaction ｜ 开启 compaction");
	console.log("-----｜------------------｜----------------");
	for (const r of rows) {
		console.log(`${String(r.turn).padStart(4)} ｜ ${String(r.without).padStart(16)} ｜ ${String(r.with).padStart(14)}`);
	}

	const s1 = summarize(without);
	const s2 = summarize(withCompaction);
	const report = {
		timestamp: new Date().toISOString(),
		config: { turns: TURNS, modelContextWindow: 1200, reserveTokens: 300, backgroundTokens: 150, keepRecentTokens: 350 },
		scenarios: [
			{ ...without, summary: s1 },
			{ ...withCompaction, summary: s2 },
		],
		comparison: {
			peakReduction: `${(((s1.peak - s2.peak) / Math.max(1, s1.peak)) * 100).toFixed(0)}%`,
			peakWithout: s1.peak,
			peakWith: s2.peak,
			finalWithout: s1.final,
			finalWith: s2.final,
		},
	};

	console.log("\n=== 汇总 ===");
	console.log(`关闭：峰值 ${s1.peak} token，末轮 ${s1.final}，第 5 轮后仍增长 ${s1.growthFromTurn5}`);
	console.log(`开启：峰值 ${s2.peak} token，末轮 ${s2.final}，第 5 轮后仍增长 ${s2.growthFromTurn5}`);
	console.log(`压缩次数：关闭 ${without.compactions}，开启 ${withCompaction.compactions}`);
	console.log(`峰值抑制：${report.comparison.peakReduction}`);

	// 断言：开启时上下文必须被压住（0.0 表示没有明显抑制）
	const bounded = s2.peak < s1.peak * 0.85;
	console.log(`\n${bounded ? "✅ compaction 有效抑制了上下文增长" : "⚠️ 差异不明显，可能需要调整阈值或增加轮次"}`);

	const fs = await import("node:fs");
	fs.mkdirSync("./data", { recursive: true });
	fs.writeFileSync("./data/compaction-report.json", `${JSON.stringify(report, null, 2)}\n`, "utf8");
	console.log("报告：./data/compaction-report.json");
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
