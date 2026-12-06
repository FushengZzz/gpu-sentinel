// 模型接入（M1-T3）。
// 发现（2026-11-29）：pi-ai 原生自带 deepseek provider（deepseekProvider()，api=openai-completions），
// auth 自动读取 DEEPSEEK_API_KEY —— 无需手写 OpenAI 兼容封装，models.ts 只做装配与解析。
// 模型目录（pi-ai 1.7.0）：deepseek-flash（V4.1 Flash，1M ctx）、deepseek-v4-pro（V4 Pro，1M ctx）。
// 本文件是唯一的模型接入点（design.md ADR-5）：换模型只改这里。

import { createModels, type Api, type Model, type Models } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import type { SentryConfig } from "./config.js";

export const DEEPSEEK_PROVIDER_ID = "deepseek";

/** 启动时强制检查密钥，把"运行到一半才报 auth 错"变成"启动即明确报错"。 */
export function createSentryModels(): Models {
	const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
	if (apiKey === undefined || apiKey === "") {
		throw new Error(
			"DEEPSEEK_API_KEY 未设置：请复制 .env.example 为 .env 并填写密钥（启动时强制检查，见 docs/design.md ADR-5）",
		);
	}
	const models = createModels();
	models.setProvider(deepseekProvider());
	return models;
}

/** 按角色解析模型并校验 id 在目录内；错误信息列出可用模型。 */
export function resolveChatModel(models: Models, role: "chat" | "diagnostic", config: SentryConfig): Model<Api> {
	const id = role === "chat" ? config.model.chat : config.model.diagnostic;
	const model = models.getModel(DEEPSEEK_PROVIDER_ID, id);
	if (model === undefined) {
		throw new Error(
			`模型 "${id}" 不在 deepseek 目录中（config.model.${role}）。可用模型：deepseek-flash、deepseek-v4-pro`,
		);
	}
	return model;
}
