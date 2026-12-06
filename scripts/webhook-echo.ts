// 本地 webhook 接收器（演示用）。
// 用法：npx tsx scripts/webhook-echo.ts [端口，默认 4790]
// 然后把 config 的 notify.webhookUrl 指向 http://127.0.0.1:4790/hook
// 它会把收到的每条通知打印出来，用于在不依赖真实飞书/企业微信的情况下验证整条链路。

import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 4790);

const server = createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += String(chunk)));
	req.on("end", () => {
		try {
			const parsed = JSON.parse(body) as { content?: { text?: string } };
			console.log(`\n─── 收到通知 ${new Date().toISOString()} ───`);
			console.log(parsed.content?.text ?? body);
		} catch {
			console.log(`\n─── 收到非 JSON 负载 ───\n${body}`);
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"ok":true}');
	});
});

server.listen(port, "127.0.0.1", () => {
	console.log(`[webhook-echo] 监听 http://127.0.0.1:${port}/hook`);
});
