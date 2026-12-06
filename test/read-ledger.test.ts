// read_ledger 的窗口过滤/输出测试（纯函数）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, openIncident, transitionIncident } from "../src/ledger.js";
import { formatLedgerWindow } from "../src/tools/read-ledger.js";

test("formatLedgerWindow：按最近小时过滤，输出状态、内容与报告", () => {
	const ledger = emptyState();
	const old = openIncident(ledger, {
		finding: { kind: "disk_full", fingerprint: "disk_full:/old", severity: 2, detail: "old" },
		openedAt: 0,
	});
	old.lastSeenAt = 0;
	const recent = openIncident(ledger, {
		finding: { kind: "systemd_failed", fingerprint: "systemd_failed:app.service", severity: 3, detail: "unit failed" },
		openedAt: 9_000_000,
	});
	transitionIncident(ledger, recent.id, "reported", { reportSummary: "查看 unit 日志", at: 9_001_000 });
	const closed = openIncident(ledger, {
		finding: { kind: "log_error", fingerprint: "log_error:app:cuda_oom", severity: 3, detail: "CUDA OOM" },
		openedAt: 9_002_000,
	});
	transitionIncident(ledger, closed.id, "closed", { closedAt: 9_003_000, closeReason: "recovered" });

	const text = formatLedgerWindow(ledger, { hours: 1, now: 9_003_600 });
	assert.match(text, /匹配 2 单/);
	assert.match(text, /systemd_failed:app\.service/);
	assert.match(text, /报告：查看 unit 日志/);
	assert.match(text, /log_error:app:cuda_oom/);
	assert.match(text, /结案原因：recovered/);
	assert.doesNotMatch(text, /disk_full:\/old/);
});

test("formatLedgerWindow：空台账/空窗口有明确说明", () => {
	assert.match(formatLedgerWindow(undefined, { hours: 1, now: 1_000 }), /尚未初始化/);
	assert.match(formatLedgerWindow(emptyState(), { hours: 1, now: 1_000 }), /没有台账记录/);
});
