// 停服维护工具：人工关闭单据（emergency only）。
//
// 正常情况下不需要它：
//   · closed 由巡检在"连续 quiet 窗口无命中"后自动完成；
//   · dismissed 只能经 server 的 POST /dismiss/:incidentId（人判断"这不是问题"）。
// 保留本脚本只为停服排障（例如写坏了某张单需要手动收尾）。
//
// 用法：
//   npx tsx scripts/close.ts inc-1
//
// 注意：单写者约束——守护进程运行时不要执行本脚本。

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { getIncident, Ledger, summarize, transitionIncident } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";

const context = BACKGROUND_CONTEXT;

async function main(): Promise<void> {
	const [incidentId] = process.argv.slice(2);
	if (incidentId === undefined) {
		console.error("用法: npx tsx scripts/close.ts <单据号>");
		process.exit(1);
	}

	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();
	const { harness, root } = await openSentryHarness(config, models, context);
	try {
		const now = Date.now();
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			const incident = getIncident(ledger, incidentId);
			console.log(`[close] 当前状态: ${incident.status}（${incident.fingerprint}）`);
			transitionIncident(ledger, incidentId, "closed", { at: now, closedAt: now, closeReason: "manual" });
			console.log(`[close] ${incidentId} → closed（manual）`);
		}, context);

		const ledger = await harness.snapshot(Ledger, root.id, context);
		if (ledger !== undefined) {
			const s = summarize(ledger);
			const fmt = (ms: number | null): string => (ms === null ? "—" : `${(ms / 1000).toFixed(1)}s`);
			console.log(
				`[close] 台账: ${s.total} 单（open ${s.open}/reported ${s.reported}/closed ${s.closed}/dismissed ${s.dismissed}）` +
					` 检测→报告 ${fmt(s.avgTimeToReportMs)} · 平均处置 ${fmt(s.avgMttrMs)}`,
			);
		}
	} finally {
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error("[close] 失败:", err instanceof Error ? err.message : err);
	process.exit(1);
});
