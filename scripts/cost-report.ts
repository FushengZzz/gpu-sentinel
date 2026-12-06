// 真实模型成本实验（M4-T3 补充）。
//
// 问题：值班 agent 一晚上可能遇到好几个 incident，每个都要跑一次"诊断 + 处置"。
// 按真实模型计费，一天/一月要花多少？
//
// 方法：构造四种典型故障（磁盘满/进程死/显存泄漏/OOM），各跑一次完整的
//   「开单 → 诊断子代理（真实模型 + 只读工具）→ 建议 → 审批 → 执行」，
// 用 harness.usage() 读取每次的 token 与成本。
//
// 前提：.env 里配了 DEEPSEEK_API_KEY（会真实计费，本实验共 4 次调用，成本约 $0.01）。
//
// 用法：
//   npx tsx scripts/cost-report.ts            # 每种故障 1 次
//   npx tsx scripts/cost-report.ts --repeat 2 # 每种故障 2 次（取平均）

import { rmSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { loadConfig, type SentryConfig } from "../src/config.js";
import { loadEnvFile } from "../src/env.js";
import { openSentryHarness } from "../src/harness.js";
import { openIncident, Ledger } from "../src/ledger.js";
import { createSentryModels } from "../src/models.js";
import type { Notifier, NotifyEvent, NotifyResult } from "../src/notify.js";
import { startApprovalServer } from "../src/server.js";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsScript } from "../src/metrics/synthetic.js";
import type { IncidentInput } from "../src/tasks/incident.js";

const context = BACKGROUND_CONTEXT;

interface Scenario {
	name: string;
	input: Omit<IncidentInput, "incidentId" | "detectedAt">;
	script: MetricsScript;
}

const BASE_DISKS: MetricsScript["base"]["disks"] = [
	{ mount: "/data", usedPct: 96 },
	{ mount: "/", usedPct: 45 },
];
const BASE_GPUS: MetricsScript["base"]["gpus"] = [{ index: 0, memUsedMiB: 8000, memTotalMiB: 24564, utilPct: 95 }];

const SCENARIOS: Scenario[] = [
	{
		name: "disk_full（磁盘写满）",
		input: {
			fingerprint: "disk_full:/data",
			kind: "disk_full",
			severity: 3,
			detail: "挂载点 /data 使用率 96.0%（阈值 90%）",
			target: { mount: "/data", cmd: null, pattern: null, gpuIndex: null },
		},
		script: {
			base: {
				disks: BASE_DISKS,
				gpus: BASE_GPUS,
				processes: [{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" }],
			},
			stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
			loop: true,
		},
	},
	{
		name: "proc_dead（关键进程消失）",
		input: {
			fingerprint: "proc_dead:python.*train",
			kind: "proc_dead",
			severity: 3,
			detail: "关键进程模式下无任何匹配进程（pattern python.*train）",
			target: { mount: null, cmd: null, pattern: "python.*train", gpuIndex: null },
		},
		script: {
			base: {
				disks: [{ mount: "/data", usedPct: 55 }],
				gpus: BASE_GPUS,
				processes: [{ pid: 4411, user: "lab", cmd: "python oom.py", state: "dead" }],
			},
			stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 55 }] }],
			loop: true,
		},
	},
	{
		name: "gpu_leak（显存占卡不干活）",
		input: {
			fingerprint: "gpu_leak:gpu0",
			kind: "gpu_leak",
			severity: 2,
			detail: "GPU0 显存占用 95% 但利用率仅 2%",
			target: { mount: null, cmd: null, pattern: null, gpuIndex: 0 },
		},
		script: {
			base: {
				disks: [{ mount: "/data", usedPct: 55 }],
				gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }],
				processes: [{ pid: 7777, user: "lab", cmd: "python zombie_holder.py", state: "sleeping" }],
			},
			stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 55 }] }],
			loop: true,
		},
	},
	{
		name: "oom（内核 OOM）",
		input: {
			fingerprint: "oom:python oom.py",
			kind: "oom",
			severity: 3,
			detail: "内核 OOM：进程 python oom.py（pid 4411）被杀死",
			target: { mount: null, cmd: "python oom.py", pattern: null, gpuIndex: null },
		},
		script: {
			base: {
				disks: [{ mount: "/data", usedPct: 55 }],
				gpus: BASE_GPUS,
				processes: [{ pid: 4411, user: "lab", cmd: "python oom.py", state: "dead" }],
			},
			stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 55 }], oomAtTick: [{ pid: 4411, cmd: "python oom.py" }] }],
			loop: true,
		},
	},
];

interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	totalTokens: number;
	costUsd: number;
}

function sumUsage(usage: Awaited<ReturnType<Awaited<ReturnType<typeof openSentryHarness>>["harness"]["usage"]>>): UsageTotals {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let totalTokens = 0;
	let costUsd = 0;
	for (const u of Object.values(usage.models ?? {})) {
		input += u.input ?? 0;
		output += u.output ?? 0;
		cacheRead += u.cacheRead ?? 0;
		totalTokens += u.totalTokens ?? 0;
		costUsd += u.cost?.total ?? 0;
	}
	for (const u of Object.values(usage.tools ?? {})) {
		input += u.input ?? 0;
		output += u.output ?? 0;
		costUsd += u.cost?.total ?? 0;
	}
	return { input, output, cacheRead, totalTokens, costUsd };
}

interface ScenarioResult {
	scenario: string;
	status: string | null;
	degraded: boolean;
	usage: UsageTotals;
	elapsedMs: number;
}

async function runScenario(
	config: SentryConfig,
	models: Models,
	scenario: Scenario,
	index: number,
): Promise<ScenarioResult> {
	const source = new SyntheticMetricsSource(scenario.script);
	await source.snapshot(); // 填 last()，子代理的工具与 collectEvidence 都读它

	let sendImpl: (event: NotifyEvent) => Promise<NotifyResult> = async () => ({ delivered: false, note: "not ready" });
	const notifier: Notifier = { send: (event) => sendImpl(event) };

	const stack = await openSentryHarness(config, models, context, { metricsSource: source, notifier });
	const { harness, root, incident } = stack;
	const server = await startApprovalServer(harness, context, { port: 0, root });

	// 自动批准：真实模型可能给出各种建议（kill/clean/none），所以从 /pending 拿任务后
	// 用卡片里的 key 批准——等价于"人看到待审批列表后点同意"。
	sendImpl = async (event: NotifyEvent) => {
		const match = event.body.match(/\/approve\/(\d+)\/([0-9a-f]+)/);
		if (match !== null && event.title.includes("需要审批")) {
			const url = `${server.url}/approve/${match[1]}/${match[2]}`;
			setTimeout(() => void fetch(url, { method: "POST" }).catch(() => undefined), 300);
		}
		return { delivered: true, note: "auto" };
	};

	const incidentId = `inc-${index + 1}`;
	const startedAt = Date.now();
	try {
		// 开单 + 创建分诊任务（模拟巡检 judge 阶段做的事）
		await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: {
					kind: scenario.input.kind,
					fingerprint: scenario.input.fingerprint,
					severity: scenario.input.severity as 1 | 2 | 3,
					detail: scenario.input.detail,
				},
				openedAt: Date.now(),
			});
		}, context);

		const taskId = await root.commit(
			(tx) =>
				tx.createTask(
					incident.task,
					{ ...scenario.input, incidentId, detectedAt: Date.now() },
					{ conversationId: root.id, ownership: { kind: "conversation" }, background: true },
				),
			context,
		);
		harness.resume();
		await harness.waitForTask(taskId, context);

		const snapshot = await harness.snapshot(Ledger, root.id, context);
		const record = snapshot?.incidents.find((i) => i.id === incidentId);
		const usage = sumUsage(await harness.usage(context));

		return {
			scenario: scenario.name,
			status: record?.status ?? null,
			// 报告里带 [降级诊断] 前缀说明模型没交出结构化结果
			degraded: (record?.reportSummary ?? "").includes("[降级诊断"),
			usage,
			elapsedMs: Date.now() - startedAt,
		};
	} finally {
		await server.close();
		await harness.close(context);
	}
}

async function main(): Promise<void> {
	const repeatIndex = process.argv.indexOf("--repeat");
	const repeat = repeatIndex === -1 ? 1 : Math.max(1, Number.parseInt(process.argv[repeatIndex + 1] ?? "1", 10));

	loadEnvFile();
	const config = loadConfig();
	const models = createSentryModels();

	// 全新开始：usage 从 0 累计，差值即单次成本
	rmSync("./data", { recursive: true, force: true });

	console.log(`▶ 真实模型成本实验：${SCENARIOS.length} 种故障 × ${repeat} 次`);
	console.log(`  模型: ${config.model.diagnostic}（会真实计费）\n`);

	const results: ScenarioResult[] = [];
	let prev: UsageTotals = { input: 0, output: 0, cacheRead: 0, totalTokens: 0, costUsd: 0 };
	let index = 0;

	for (let round = 0; round < repeat; round++) {
		for (const scenario of SCENARIOS) {
			process.stdout.write(`  ${scenario.name} … `);
			const result = await runScenario(config, models, scenario, index++);
			// 用差值得到"本次"消耗（usage 是 Session 累计）
			const delta: UsageTotals = {
				input: result.usage.input - prev.input,
				output: result.usage.output - prev.output,
				cacheRead: result.usage.cacheRead - prev.cacheRead,
				totalTokens: result.usage.totalTokens - prev.totalTokens,
				costUsd: result.usage.costUsd - prev.costUsd,
			};
			prev = result.usage;
			results.push({ ...result, usage: delta });
			console.log(
				`${result.status ?? "?"}${result.degraded ? "(降级)" : ""} · ` +
					`in ${delta.input} / out ${delta.output} / $${delta.costUsd.toFixed(5)} · ${result.elapsedMs}ms`,
			);
		}
	}

	// 汇总
	const total = results.reduce(
		(acc, r) => ({
			input: acc.input + r.usage.input,
			output: acc.output + r.usage.output,
			cacheRead: acc.cacheRead + r.usage.cacheRead,
			costUsd: acc.costUsd + r.usage.costUsd,
		}),
		{ input: 0, output: 0, cacheRead: 0, costUsd: 0 },
	);
	const n = results.length;
	const perIncidentCost = total.costUsd / n;
	const degradedCount = results.filter((r) => r.degraded).length;

	const report = {
		timestamp: new Date().toISOString(),
		model: { provider: "deepseek", model: config.model.diagnostic },
		runs: n,
		perScenario: results,
		totals: { ...total, totalCostUsd: Number(total.costUsd.toFixed(6)) },
		average: {
			inputTokensPerIncident: Math.round(total.input / n),
			outputTokensPerIncident: Math.round(total.output / n),
			costPerIncidentUsd: Number(perIncidentCost.toFixed(6)),
		},
		degradedRuns: degradedCount,
		extrapolation: {
			perDay5Incidents: Number((perIncidentCost * 5).toFixed(4)),
			perMonth5PerDay: Number((perIncidentCost * 5 * 30).toFixed(3)),
		},
	};

	console.log("\n=== 汇总 ===");
	console.log(`总调用: ${n} 次（其中降级 ${degradedCount} 次）`);
	console.log(`总消耗: in ${total.input} / out ${total.output} token，$${total.costUsd.toFixed(5)}`);
	console.log(
		`单次 incident 平均: in ${report.average.inputTokensPerIncident} / out ${report.average.outputTokensPerIncident} token，` +
			`$${report.average.costPerIncidentUsd}`,
	);
	console.log(
		`外推: 每天 5 个 incident ≈ $${report.extrapolation.perDay5Incidents}/天，` +
			`$${report.extrapolation.perMonth5PerDay}/月`,
	);

	const fs = await import("node:fs");
	fs.mkdirSync("./data", { recursive: true });
	fs.writeFileSync("./data/cost-report.json", `${JSON.stringify(report, null, 2)}\n`, "utf8");
	console.log("\n报告: ./data/cost-report.json");
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
