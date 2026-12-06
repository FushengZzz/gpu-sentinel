// 审批流程单测（重构后：流程逻辑独立于 gate / incident 两个调用方）
//
// 用一个极简的假 port 驱动，验证七步决策的每条分支。
// 这类测试以前做不到——逻辑埋在 beforeTool 内部，只能用假 HookApi 间接驱动。

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCard, runApprovalFlow, type ApprovalPort, type ApprovalSignalState } from "../src/approval/flow.js";
import type { NotifyEvent } from "../src/notify.js";

interface FakePort extends ApprovalPort {
	events: NotifyEvent[];
	setSignal(key: string, state: ApprovalSignalState | undefined): void;
	memos: Map<string, unknown>;
}

function fakePort(options?: { clock?: () => number }): FakePort {
	const signals = new Map<string, ApprovalSignalState | undefined>();
	const memos = new Map<string, unknown>();
	const events: NotifyEvent[] = [];
	let clock = 1_000;
	return {
		events,
		memos,
		setSignal: (key, state) => signals.set(key, state),
		now: options?.clock ?? (() => clock++),
		readSignal: async (key) => signals.get(key),
		readMemo: async <T>(name: string) => memos.get(name) as T | undefined,
		writeMemo: async <T>(name: string, value: T) => {
			if (!memos.has(name)) memos.set(name, value);
			return memos.get(name) as T;
		},
		notify: async (event) => {
			events.push(event);
		},
	};
}

const request = {
	key: "k1",
	tool: "kill_pid",
	subject: "pid 4242",
	targetIdentity: "pid 4242 | lab | python train.py",
	bodyLines: ["当前磁盘 /data 96%"],
	deadlineMs: 60_000,
	taskId: "8",
};

test("首次进入：返回 park，发一次卡片，卡片含目标与审批地址", async () => {
	const port = fakePort();
	const result = await runApprovalFlow(port, request);
	assert.equal(result.kind, "park");
	assert.equal(port.events.length, 1);
	const card = port.events[0];
	assert.match(card?.title ?? "", /pid 4242/);
	assert.match(card?.body ?? "", /\/review\/8\/k1/);
	assert.doesNotMatch(card?.body ?? "", /\/approve\/8\/k1/, "审批页已有按钮，卡片不再重复命令行链接");
	assert.match(card?.body ?? "", /当前磁盘/);
});

test("卡片：完整审批页地址、token 与剩余有效期（不再显示绝对时间戳的秒数）", () => {
	const card = buildCard(
		{ ...request, approvalBaseUrl: "http://192.168.1.10:4780", approvalToken: "t0k" },
		70_000,
		10_000,
	);
	assert.equal(card.kind, "approval", "审批卡片有独立 kind，便于通知过滤");
	assert.match(card.body, /http:\/\/192\.168\.1\.10:4780\/review\/8\/k1\?token=t0k/);
	assert.match(card.body, /有效期：60 秒/);
});

test("重跑幂等：卡片只发一次，截止时间不重置", async () => {
	const port = fakePort();
	const first = await runApprovalFlow(port, request);
	await new Promise((r) => setTimeout(r, 5));
	const second = await runApprovalFlow(port, request);
	assert.equal(port.events.length, 1, "唤醒重跑不能重复打扰人");
	assert.equal(first.kind === "park" ? first.until : null, second.kind === "park" ? second.until : null);
});

test("批准且身份一致 → proceed", async () => {
	const port = fakePort();
	await runApprovalFlow(port, request); // 建立 memo
	port.setSignal("k1", { kind: "value", value: { allow: true } });
	const result = await runApprovalFlow(port, request);
	assert.equal(result.kind, "proceed");
});

test("批准但目标身份已变（pid 复用）→ block target_changed", async () => {
	const port = fakePort();
	await runApprovalFlow(port, request); // 记录 targetIdentity
	port.setSignal("k1", { kind: "value", value: { allow: true } });
	const result = await runApprovalFlow(port, {
		...request,
		targetIdentity: "pid 4242 | lab | python train2.py", // 同一 pid，不同进程
	});
	assert.equal(result.kind, "block");
	if (result.kind === "block") {
		assert.equal(result.status, "target_changed");
		assert.match(result.reason, /train2\.py/, "拒绝理由要让人看清当前是什么");
	}
});

test("拒绝 → block denied", async () => {
	const port = fakePort();
	port.setSignal("k1", { kind: "value", value: { allow: false } });
	const result = await runApprovalFlow(port, request);
	assert.equal(result.kind, "block");
	if (result.kind === "block") assert.equal(result.status, "denied");
});

test("过期 → block expired，且不再发卡片", async () => {
	const port = fakePort();
	port.setSignal("k1", { kind: "expired" });
	const result = await runApprovalFlow(port, request);
	assert.equal(result.kind, "block");
	if (result.kind === "block") {
		assert.equal(result.status, "expired");
		assert.match(result.reason, /超时/);
	}
	assert.equal(port.events.length, 0);
});

test("没有 memo 记录时放行（兼容旧数据：不因缺基准而卡死）", async () => {
	const port = fakePort();
	port.setSignal("k1", { kind: "value", value: { allow: true } }); // 直接有信号，没有 memo
	const result = await runApprovalFlow(port, request);
	assert.equal(result.kind, "proceed");
});
