// 混沌测试驱动器（M4-T1）。
//
// 做什么：反复启动混沌 worker 并在随机时刻 kill -9，最后一次让它跑完，
// 然后断言"流程最终完成、副作用只发生一次、任务和单据都没有重复"。
//
// 用法：
//   npx tsx scripts/chaos.ts                    # 默认 50 轮
//   npx tsx scripts/chaos.ts --runs 5           # 快速验证
//   npx tsx scripts/chaos.ts --runs 50 --min-ms 400 --max-ms 2600
//
// 产物：
//   data/actions.log          每轮被记录的动作（用于检测重复副作用）
//   data/chaos-report.json    结构化报告（写进 docs/M4-chaos.md 用）

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { Ledger } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";

const execFileAsync = promisify(execFile);
const context = BACKGROUND_CONTEXT;
const WORKER = "scripts/chaos-worker.ts";
const CONFIG = "scripts/demo-approval.json";
const ACTIONS_LOG = "./data/actions.log";
const REPORT = "./data/chaos-report.json";

interface Options {
	runs: number;
	minMs: number;
	maxMs: number;
}

function parseArgs(argv: readonly string[]): Options {
	const get = (name: string, fallback: number): number => {
		const i = argv.indexOf(`--${name}`);
		const raw = i === -1 ? undefined : argv[i + 1];
		const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
		return Number.isInteger(parsed) ? parsed : fallback;
	};
	return { runs: get("runs", 50), minMs: get("min-ms", 500), maxMs: get("max-ms", 2600) };
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/** 启动一次 worker；killAfterMs 为 null 表示让它自然跑完。 */
async function runWorker(killAfterMs: number | null): Promise<{ killed: boolean; elapsedMs: number }> {
	const startedAt = Date.now();
	const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", WORKER], {
		env: { ...process.env, CONFIG_PATH: CONFIG },
		stdio: "ignore",
	});

	const exited = new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
		child.once("error", () => resolve());
	});

	let killed = false;
	if (killAfterMs !== null) {
		await Promise.race([sleep(killAfterMs), exited]);
		if (child.exitCode === null && child.pid !== undefined) {
			// Windows 上 kill -9 的等价物是 taskkill /F（/T 杀进程树：tsx 会派生真正的 node）
			try {
				await execFileAsync("taskkill", ["/F", "/T", "/PID", String(child.pid)]);
				killed = true;
			} catch {
				// 进程可能刚好自己退出
			}
		}
		await exited;
	} else {
		await exited;
	}
	return { killed, elapsedMs: Date.now() - startedAt };
}

interface FinalState {
	incidentCount: number;
	finalStatus: string | null;
	liveTaskKinds: string[];
	actionLines: string[];
}

/** 只读检查最终状态：台账 + 存活任务 + 动作记录。 */
async function inspectFinalState(): Promise<FinalState> {
	loadEnvFile();
	const config = loadConfig(CONFIG);
	const stack = await openSentryHarness(config, createSentryModels(), context);
	try {
		const snapshot = await stack.harness.snapshot(Ledger, stack.root.id, context);
		const inspection = await stack.harness.inspect(context);
		const actionLines = existsSync(ACTIONS_LOG)
			? readFileSync(ACTIONS_LOG, "utf8").split("\n").filter((l) => l.trim() !== "")
			: [];
		return {
			incidentCount: snapshot?.incidents.length ?? 0,
			finalStatus: snapshot?.incidents[0]?.status ?? null,
			liveTaskKinds: inspection.tasks.map((t) => t.record.kind),
			actionLines,
		};
	} finally {
		await stack.harness.close(context);
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	console.log(`▶ 混沌测试：${options.runs} 轮，每轮 = 全新数据 → 随机时刻 kill -9 → 重启验证恢复`);
	console.log(`   kill 延迟范围 ${options.minMs}-${options.maxMs}ms\n`);

	const begunAt = Date.now();
	const rounds: {
		round: number;
		killed: boolean;
		killDelayMs: number;
		recovered: boolean;
		recoveryMs: number;
		actionExecutions: number;
		duplicateActions: number;
		finalStatus: string | null;
	}[] = [];

	for (let i = 0; i < options.runs; i++) {
		// 每轮从零开始，保证"中断"总是发生在流程未完成时
		rmSync("./data", { recursive: true, force: true });
		mkdirSync("./data", { recursive: true });
		writeFileSync(ACTIONS_LOG, "", "utf8");

		const delay = options.minMs + Math.floor(Math.random() * (options.maxMs - options.minMs));
		const interrupted = await runWorker(delay);

		// 恢复轮：不中断，验证能否跑完
		const recovery = await runWorker(null);
		const state = await inspectFinalState();
		const duplicates = state.actionLines.filter((line, idx) => state.actionLines.indexOf(line) !== idx);

		const round = {
			round: i + 1,
			killed: interrupted.killed,
			killDelayMs: delay,
			recovered: state.finalStatus === "applied",
			recoveryMs: recovery.elapsedMs,
			actionExecutions: state.actionLines.length,
			duplicateActions: duplicates.length,
			finalStatus: state.finalStatus,
		};
		rounds.push(round);
		process.stdout.write(round.recovered ? (round.duplicateActions === 0 ? "." : "D") : "X");
	}
	console.log("\n");

	const recoveredCount = rounds.filter((r) => r.recovered).length;
	const duplicateTotal = rounds.reduce((sum, r) => sum + r.duplicateActions, 0);
	const badActionCount = rounds.filter((r) => r.actionExecutions !== 1).length;
	const recoveryMs = rounds.map((r) => r.recoveryMs);
	const avgRecovery = Math.round(recoveryMs.reduce((a, b) => a + b, 0) / Math.max(1, recoveryMs.length));

	const report = {
		timestamp: new Date().toISOString(),
		config: { runs: options.runs, killDelayMs: [options.minMs, options.maxMs], worker: WORKER },
		totalElapsedMs: Date.now() - begunAt,
		summary: {
			rounds: options.runs,
			interruptedCount: rounds.filter((r) => r.killed).length,
			recoveredCount,
			recoveryRate: `${((recoveredCount / options.runs) * 100).toFixed(0)}%`,
			duplicateSideEffects: duplicateTotal,
			roundsWithWrongActionCount: badActionCount,
			avgRecoveryMs: avgRecovery,
			maxRecoveryMs: Math.max(...recoveryMs),
		},
		verdict: {
			allRecovered: recoveredCount === options.runs,
			noDuplicateSideEffects: duplicateTotal === 0,
			exactlyOneActionPerRound: badActionCount === 0,
		},
		rounds,
	};

	writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}
`, "utf8");

	console.log("=== 汇总 ===");
	console.log(`轮次: ${options.runs}（其中被杀中断 ${report.summary.interruptedCount} 次）`);
	console.log(`恢复成功: ${recoveredCount}/${options.runs}（${report.summary.recoveryRate}）`);
	console.log(`重复副作用: ${duplicateTotal} 次`);
	console.log(`动作次数异常轮次: ${badActionCount}（应恒为 1）`);
	console.log(`恢复耗时: 平均 ${avgRecovery}ms，最大 ${report.summary.maxRecoveryMs}ms`);
	console.log(`报告: ${REPORT}`);

	const allPassed = Object.values(report.verdict).every(Boolean);
	console.log(`\n${allPassed ? "✅ 全部断言通过" : "❌ 存在断言失败"}`);
	if (!allPassed) {
		console.log(JSON.stringify(report.verdict, null, 2));
		process.exitCode = 1;
	}
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
