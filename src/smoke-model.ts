// M1-T3 验收入口：真实调用一次 DeepSeek，打印回复与 usage。
// 运行：npm run smoke:model  （密钥经 .env 加载，绝不会出现在日志里）

import { loadConfig } from "./config.js";
import { loadEnvFile } from "./env.js";
import { createSentryModels, resolveChatModel } from "./models.js";

async function main(): Promise<void> {
	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const model = resolveChatModel(models, "chat", config);
	console.log(`[smoke:model] provider=deepseek model=${model.id}（${model.name}）`);

	const reply = await models.completeSimple(model, {
		systemPrompt: "你是实验室 GPU 服务器的值班助手。回答必须极简，一句话以内。",
		messages: [{ role: "user", content: "用一句话自报你是什么模型。", timestamp: Date.now() }],
	});

	for (const block of reply.content) {
		if (block.type === "text") console.log(`[smoke:model] 回复: ${block.text}`);
		else if (block.type === "thinking") console.log(`[smoke:model]（thinking ${block.thinking.length} 字符，略）`);
	}
	console.log("[smoke:model] usage:", JSON.stringify(reply.usage ?? null));
	console.log("[smoke:model] stopReason:", reply.stopReason ?? "n/a");
	console.log("[smoke:model] ✅ 真实调用成功");
}

main().catch((err: unknown) => {
	console.error("[smoke:model] ❌ 失败:", err instanceof Error ? err.message : err);
	process.exit(1);
});
