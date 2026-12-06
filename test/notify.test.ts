// 通知投递测试（M2-T5）
//
// 核心验收：webhook 能收到；失败时降级但不影响主流程。
// 用真实的本地 HTTP server 跑一次端到端，其余用注入的 fetch 快速覆盖分支。

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createNotifier, formatEvent, safeNotify, WebhookNotifier, type NotifyEvent } from "../src/notify.js";

const event: NotifyEvent = {
	kind: "report",
	incidentId: "inc-1",
	fingerprint: "disk_full:/data",
	severity: 3,
	title: "/data 使用率达 96%",
	body: "建议：清理 /data/runs/exp3 下的历史 checkpoint",
};

async function startServer(handler: (body: string) => void): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += String(chunk)));
		req.on("end", () => {
			handler(body);
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { server, url: `http://127.0.0.1:${port}/hook` };
}

test("端到端：真实 HTTP server 收到通知，负载含结构化字段", async () => {
	let received = "";
	const { server, url } = await startServer((body) => {
		received = body;
	});
	try {
		const notifier = createNotifier({ webhookUrl: url, localFallback: true });
		const result = await notifier.send(event);
		assert.equal(result.delivered, true);
		const parsed = JSON.parse(received) as { content: { text: string }; sentry: NotifyEvent };
		assert.match(parsed.content.text, /诊断报告/);
		assert.match(parsed.content.text, /inc-1/);
		assert.equal(parsed.sentry.fingerprint, "disk_full:/data");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("失败降级：端点不可达时重试后返回 delivered=false，且不抛异常", async () => {
	const notifier = new WebhookNotifier({ url: "http://127.0.0.1:1/none", timeoutMs: 300, retries: 1 });
	const result = await notifier.send(event);
	assert.equal(result.delivered, false);
	assert.match(result.note, /投递失败（已重试 1 次）/);
});

test("失败降级：HTTP 非 2xx 也算未送达", async () => {
	const notifier = new WebhookNotifier({
		url: "http://example.invalid/hook",
		retries: 0,
		fetchImpl: (async () => new Response("boom", { status: 500 })) as typeof fetch,
	});
	const result = await notifier.send(event);
	assert.equal(result.delivered, false);
	assert.match(result.note, /HTTP 500/);
});

test("notify.kinds：只投递 approval，其余 kind 被过滤且不触发请求/告警", async () => {
	let calls = 0;
	const notifier = createNotifier({
		webhookUrl: "http://example.invalid/hook",
		localFallback: true,
		kinds: ["approval"],
		fetchImpl: (async () => {
			calls += 1;
			return new Response('{"ok":true}', { status: 200 });
		}) as typeof fetch,
	});
	const filtered = await notifier.send({ ...event, kind: "report" });
	assert.equal(filtered.delivered, true, "过滤不是失败，避免刷 warn");
	assert.match(filtered.note, /过滤/);
	assert.equal(calls, 0, "被过滤的事件不应发起 HTTP 请求");

	const delivered = await notifier.send({ ...event, kind: "approval" });
	assert.equal(delivered.delivered, true);
	assert.equal(calls, 1);
});

test("HTTP 200 但 provider code != 0（飞书签名/关键词失败）→ 视为未送达", async () => {
	const notifier = new WebhookNotifier({
		url: "http://example.invalid/hook",
		retries: 0,
		fetchImpl: (async () =>
			new Response('{"code":19002,"msg":"sign match fail"}', {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch,
	});
	const result = await notifier.send(event);
	assert.equal(result.delivered, false);
	assert.match(result.note, /19002/);
});

test("未配置 webhook：LogNotifier 只记日志，行为不阻塞", async () => {
	const notifier = createNotifier({ webhookUrl: "", localFallback: true });
	const result = await notifier.send(event);
	assert.equal(result.delivered, false);
	assert.match(result.note, /未配置 webhook/);
});

test("safeNotify：Notifier 抛异常也被吞掉（绝不让任务 faulted）", async () => {
	const notifier = {
		send: async () => {
			throw new Error("网络炸了");
		},
	};
	const result = await safeNotify(notifier, event);
	assert.equal(result.delivered, false);
	assert.match(result.note, /网络炸了/);
});

test("formatEvent：三种事件类型各有标签，含单据号但不塞 fingerprint", () => {
	for (const kind of ["alert", "report", "resolved"] as const) {
		const text = formatEvent({ ...event, kind });
		assert.match(text, /inc-1/);
		assert.doesNotMatch(text, /disk_full:\/data/, "fingerprint 留在台账，IM 只显示单据号");
		assert.match(text, /P3/);
	}
	assert.match(formatEvent({ ...event, kind: "alert" }), /新告警/);
	assert.match(formatEvent({ ...event, kind: "resolved" }), /已结案/);
	assert.match(formatEvent({ ...event, kind: "escalation" }), /需要人工处理/);
	assert.match(formatEvent({ ...event, kind: "system" }), /系统事件/);
});
