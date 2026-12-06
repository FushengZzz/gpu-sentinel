// .env 加载器：不引入 dotenv 依赖，用 Node 内置的 parseEnv（node:util，≥21.7）。
// 约定：进程已有环境变量优先，文件不覆盖它们（便于 CI/命令行临时覆盖）。

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export function loadEnvFile(path = ".env"): void {
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return; // 没有 .env 是合法状态（例如 CI 里靠真实环境变量）
	}
	const parsed = parseEnv(content);
	for (const [key, value] of Object.entries(parsed)) {
		if (process.env[key] === undefined) process.env[key] = value;
	}
}
