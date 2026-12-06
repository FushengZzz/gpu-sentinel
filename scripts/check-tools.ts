// 临时诊断脚本：列出主会话与诊断子会话各自可用的工具。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { createSentryModels } from "../src/models.js";

const ctx = BACKGROUND_CONTEXT;
loadEnvFile();
const config = loadConfig();
const stack = await openSentryHarness(config, createSentryModels(), ctx);
try {
	const agent = await stack.root.agent(ctx);
	console.log("主会话工具:", agent.tools.map((t) => t.name).sort().join(", "));
	console.log("主会话可嵌套调用:", agent.callable.map((t) => t.name).sort().join(", "));
} finally {
	await stack.harness.close(ctx);
}
