// IM 消息裁剪测试：只保留结论/关键证据/建议，避免把台账全量塞进飞书。

import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, compactEvidence, formatReportBody } from "../src/notify-format.js";
import { manifestSummary, type CleanPlan } from "../src/tools/clean.js";

test("clip：压缩空白并按字符截断", () => {
	assert.equal(clip("  a\n b  ", 20), "a b");
	const text = clip("x".repeat(200), 24);
	assert.equal(text.length, 24);
	assert.match(text, /…$/);
});

test("compactEvidence：最多 3 条，每条截断", () => {
	const evidence = compactEvidence(["a".repeat(200), "b", "c", "d"], 3, 20);
	assert.equal(evidence.length, 3);
	assert.equal(evidence[0]?.length, 20);
	assert.deepEqual(evidence.slice(1), ["b", "c"]);
});

test("formatReportBody：结论 + 3 条证据 + 建议 + 置信度", () => {
	const text = formatReportBody({
		summary: "s".repeat(300),
		evidence: ["e1", "e2", "e3", "e4"],
		suggestion: "check logs",
		confidence: "medium",
	});
	assert.match(text, /^结论：/);
	assert.match(text, /证据：1\) e1；2\) e2；3\) e3/);
	assert.doesNotMatch(text, /e4/);
	assert.match(text, /建议：check logs/);
	assert.match(text, /置信度：medium/);
});

test("formatReportBody：escalation 增加人工动作和原因", () => {
	const text = formatReportBody({
		summary: "OOM",
		evidence: ["e1"],
		suggestion: "observe",
		confidence: "high",
		escalation: { urgency: "high", humanAction: "调 batch size", reason: "自动重启不适用" },
	});
	assert.match(text, /建议人工：调 batch size/);
	assert.match(text, /为什么不能自动处置：自动重启不适用/);
});

test("manifestSummary：只列前 N 个文件名并给出总数", () => {
	const files = Array.from({ length: 8 }, (_, i) => ({
		path: `/data/exp/ckpt-${i}.pt`,
		relPath: `exp/ckpt-${i}.pt`,
		size: 10,
		mtimeMs: 0,
		ino: i,
		dev: 1,
	}));
	const plan: CleanPlan = {
		requested: "/data/exp",
		scannedDir: "/data/exp",
		allowedRoot: "/data",
		files,
		totalBytes: 80,
		digest: "d".repeat(64),
		quarantineDir: "/data/.sentry-trash/dddddddddddddddd",
		skipped: { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 },
	};
	const summary = manifestSummary(plan, 5);
	assert.match(summary, /exp\/ckpt-0\.pt/);
	assert.match(summary, /另有 3 个/);
	assert.match(summary, /共 8 个/);
});