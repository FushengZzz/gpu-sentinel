// 调试工具：只读查看存储里的任务图与台账（不需要启动守护进程）。
// 用法：npx tsx scripts/inspect.ts [sqlite路径]
// 注意：同一时刻只能有一个进程写存储；本脚本以 readOnly 打开。

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Ledger, summarize } from "../src/ledger.js";

const context = BACKGROUND_CONTEXT;
const path = process.argv[2] ?? "./data/agent.sqlite";

async function main(): Promise<void> {
	const storage = await openNodeSqliteStorage(path);
	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context, {
		readOnly: true,
	} as never);
	try {
		const inspection = await harness.inspect(context);
		console.log(`调度状态: ${inspection.scheduling}`);
		console.log(`任务数: ${inspection.tasks.length}`);
		for (const t of inspection.tasks) {
			const state = t.record.state;
			const extra =
				state.status === "terminal"
					? ` outcome=${state.outcome.status}`
					: state.status === "sleeping"
						? ` until=${new Date(state.until).toISOString()}`
						: "";
			console.log(`  · ${t.record.kind}#${String(t.record.id)} ${state.status}${extra} state=${t.state.kind}`);
		}
		const root = await harness.root(context);
		const ledger = await harness.snapshot(Ledger, root.id, context);
		if (ledger === undefined) console.log("台账: 无");
		else {
			const s = summarize(ledger);
			console.log(`台账: ${s.total} 单 ${JSON.stringify(s)}`);
			for (const inc of ledger.incidents) {
				console.log(
					`  · ${inc.id} ${inc.status} ${inc.fingerprint} hits=${inc.hits} summary=${inc.reportSummary ?? "-"}` +
						(inc.closeReason === null ? "" : ` close=${inc.closeReason}`) +
						(inc.dismissReason === null ? "" : ` dismiss=${inc.dismissReason}`),
				);
			}
			for (const sup of ledger.suppressions) {
				console.log(
					`  ~ 抑制 ${sup.fingerprint} 至 ${new Date(sup.until).toISOString()}（来源 ${sup.incidentId}` +
						`${sup.releasedAt === null ? "" : `，已释放 ${new Date(sup.releasedAt).toISOString()}`}）`,
				);
			}
		}
	} finally {
		await harness.close(context);
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
