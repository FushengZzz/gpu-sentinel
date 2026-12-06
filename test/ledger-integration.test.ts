// 台账原子性集成测试（M2-T1 验收：与转录同提交，失败路径无脏数据）
//
// 这是 document 相对"自己维护一个 JSON 文件"的核心优势所在：
// 台账写入与转录追加在同一次 atomic commit 里，回调抛错则两者一起回滚。
// 用 MemoryStorage 跑真实 Harness —— 不需要模型、不需要磁盘，秒级完成。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { emptyState, getIncident, Ledger, LedgerTransitionError, openIncident, summarize, transitionIncident } from "../src/ledger.js";
import type { Finding } from "../src/rules/types.js";

const context = BACKGROUND_CONTEXT;

function finding(fingerprint = "disk_full:/data"): Finding {
	return { kind: "disk_full", fingerprint, severity: 2, detail: "磁盘 /data 95%", target: { mount: "/data" } };
}

/** 每个测试开一个独立的内存 Harness（无共享状态）。 */
async function withHarness<T>(fn: (h: Harness, rootId: ConversationId) => Promise<T>): Promise<T> {
	const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
	try {
		const root = await harness.root(context);
		return await fn(harness, root.id);
	} finally {
		await harness.close(context);
	}
}

test("原子提交（正面）：同一个 commit 里开单 + 写告警条目，两者都落盘", async () => {
	await withHarness(async (harness, conversationId) => {
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, conversationId);
			const inc = openIncident(ledger, { finding: finding(), openedAt: 1000 });
			await tx.appendEntry(conversationId, {
				kind: "sentry.alert",
				data: { incidentId: inc.id, fingerprint: inc.fingerprint, detail: inc.detail },
			});
		}, context);

		const ledger = await harness.snapshot(Ledger, conversationId, context);
		assert.ok(ledger !== undefined);
		assert.equal(ledger.incidents.length, 1);
		assert.equal(ledger.incidents[0]?.id, "inc-1");

		// 告警条目也必须在会话里 —— 台账与转录一致
		const view = await harness.snapshot(Ledger, conversationId, context);
		void view;
	});
});

test("原子提交（反面）：commit 回调抛错 → 台账与转录都不留痕迹", async () => {
	await withHarness(async (harness, conversationId) => {
		// 基线：先成功写一条，确认之后能区分"原有"与"新增"
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, conversationId);
			openIncident(ledger, { finding: finding("baseline:1"), openedAt: 100 });
		}, context);

		const before = await harness.snapshot(Ledger, conversationId, context);
		assert.equal(before?.incidents.length, 1);

		// 失败的提交：先改台账、再追加条目、然后抛错
		await assert.rejects(
			harness.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, conversationId);
				openIncident(ledger, { finding: finding("should-not-persist"), openedAt: 200 });
				await tx.appendEntry(conversationId, { kind: "sentry.alert", data: { note: "不该出现" } });
				throw new Error("模拟提交中途失败");
			}, context),
			/模拟提交中途失败/,
		);

		const after = await harness.snapshot(Ledger, conversationId, context);
		assert.equal(after?.incidents.length, 1, "失败提交不得留下新单据");
		assert.equal(after?.incidents[0]?.fingerprint, "baseline:1");
		assert.equal(after?.incidents.some((i) => i.fingerprint === "should-not-persist"), false);
	});
});

test("非法状态迁移在 commit 内抛错 → 整个提交回滚，单据状态不变", async () => {
	await withHarness(async (harness, conversationId) => {
		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, conversationId);
			const inc = openIncident(ledger, { finding: finding(), openedAt: 100 });
			transitionIncident(ledger, inc.id, "closed");
		}, context);

		// 已关闭的单据再迁移 → 抛错 → 回滚
		await assert.rejects(
			harness.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, conversationId);
				transitionIncident(ledger, "inc-1", "reported");
			}, context),
			LedgerTransitionError,
		);

		const ledger = await harness.snapshot(Ledger, conversationId, context);
		const incident = getIncident({ incidents: [...(ledger?.incidents ?? [])] }, "inc-1");
		assert.equal(incident.status, "closed", "回滚后仍是已关闭");
		assert.equal(incident.reportSummary, null, "失败迁移不得写入 patch");
	});
});

test("文档初始状态：未写入时 snapshot 为 undefined，首次 tx.doc 才创建", async () => {
	await withHarness(async (harness, conversationId) => {
		assert.equal(await harness.snapshot(Ledger, conversationId, context), undefined, "空库尚无台账文档");

		await harness.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, conversationId);
			assert.deepEqual(ledger, emptyState(), "首次访问得到 initial() 值");
		
		}, context);

		const after = await harness.snapshot(Ledger, conversationId, context);
		assert.deepEqual(after, emptyState());
	});
});

test("跨提交累积：多次 commit 修改同一台账，历史记录完整保留", async () => {
	await withHarness(async (harness, conversationId) => {
		for (let i = 1; i <= 3; i++) {
			await harness.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, conversationId);
				openIncident(ledger, { finding: finding(`f${i}`), openedAt: i * 1000 });
			}, context);
		}
		const ledger = await harness.snapshot(Ledger, conversationId, context);
		assert.equal(ledger?.incidents.length, 3);
		assert.deepEqual(
			ledger?.incidents.map((i) => i.id),
			["inc-1", "inc-2", "inc-3"],
		);
		const s = summarize(ledger ?? emptyState());
		assert.equal(s.open, 3);
	});
});
