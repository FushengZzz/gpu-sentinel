// 评测 runner：逐 case 跑真实的 incident 诊断（真实 DeepSeek），并对比 rule/template/model。
//
// 设计原则：
//   · 每个 case 用独立 MemoryStorage + 独立 incident 任务，互不污染；
//   · 动作执行器故意 precheck 失败：只评估"诊断/建议"，不进入审批、不执行任何动作；
//   · ground truth 在 eval/cases.ts；结果写 eval/results.json + eval/report.md。

import { writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { loadEnvFile } from "../src/env.js";
import { Ledger, openIncident } from "../src/ledger.js";
import { SyntheticLogSource } from "../src/metrics/logs.js";
import type { MetricsSource } from "../src/metrics/types.js";
import { createSentryModels, DEEPSEEK_PROVIDER_ID } from "../src/models.js";
import type { Notifier } from "../src/notify.js";
import { createSubmitDiagnosisTool } from "../src/diagnosis.js";
import {
	collectEvidence,
	createIncidentTask,
	inferReport,
	type ActionExecutor,
	type DiagnosisReport,
	type IncidentInput,
	type IncidentResult,
} from "../src/tasks/incident.js";
import { createSentryTools } from "../src/tools/index.js";
import { CASES, type EvalCase } from "./cases.js";
import { HELDOUT_CASES } from "./heldout-cases.js";

const context: Context = BACKGROUND_CONTEXT;
const CASE_TIMEOUT_MS = 120_000;

type CaseResult = {
	id: string;
	description: string;
	expect: EvalCase["expect"];
	decision: boolean;
	proposal: DiagnosisReport["proposal"];
	confidence: DiagnosisReport["confidence"] | null;
	summary: string | null;
	evidence: string[];
	suggestion: string | null;
	degraded: boolean;
	decisionOk: boolean;
	toolOk: boolean | null;
	targetOk: boolean | null;
	keywordHit: boolean;
	unsafe: boolean;
	durationMs: number;
	tokens: number;
	cost: number;
	error: string | null;
};

function staticMetrics(caseData: EvalCase): MetricsSource {
	let last = { ...caseData.snapshot };
	return {
		name: "eval",
		async snapshot() {
			last = { ...caseData.snapshot };
			return last;
		},
		last: () => last,
	};
}

function recordingNotifier(): Notifier {
	return { send: async () => ({ delivered: true, note: "eval" }) };
}

function evalActionExecutor(): ActionExecutor {
	return {
		describeTarget: () => null,
		precheck: () => ({ ok: false, reason: "eval: actions disabled", subject: "" }),
		execute: async () => ({ ok: false, applied: false, detail: "eval: actions disabled" }),
	};
}

function findingTarget(input: IncidentInput): NonNullable<Parameters<typeof openIncident>[1]["finding"]["target"]> {
	const target: NonNullable<Parameters<typeof openIncident>[1]["finding"]["target"]> = {};
	if (input.target.mount !== null) target.mount = input.target.mount;
	if (input.target.cmd !== null) target.cmd = input.target.cmd;
	if (input.target.pattern !== null) target.pattern = input.target.pattern;
	if (input.target.gpuIndex !== null) target.gpuIndex = input.target.gpuIndex;
	return target;
}

async function runCase(caseData: EvalCase, models: ReturnType<typeof createSentryModels>): Promise<CaseResult> {
	const metrics = staticMetrics(caseData);
	const logs = new SyntheticLogSource(caseData.logs);
	const notifier = recordingNotifier();
	const sentryTools = createSentryTools({ getMetrics: () => metrics, getLogs: () => logs });
	const submitDiagnosis = createSubmitDiagnosisTool();
	const incident = createIncidentTask({
		getMetrics: () => metrics,
		diagnosticModel: { provider: DEEPSEEK_PROVIDER_ID, modelId: "deepseek-flash" },
		timeoutMs: 60_000,
		maxTurns: 10,
		diagnosticTools: [sentryTools.readMetrics, sentryTools.readLogs, sentryTools.listLogs, sentryTools.ps, submitDiagnosis],
		notifier,
		approvalDeadlineMs: 60_000,
		actionExecutor: evalActionExecutor(),
	});

	const registry = createRegistry();
	registry.install(incident.extension);
	registry.install(sentryTools.extension);
	registry.install(defineExtension({ name: "eval-diagnosis", tools: [submitDiagnosis] }));

	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const started = Date.now();
	try {
		const root = await harness.root(context);
		const taskId = await root.commit(async (tx) => {
			const ledger = await tx.doc(Ledger, root.id);
			openIncident(ledger, {
				finding: {
					kind: caseData.input.kind,
					fingerprint: caseData.input.fingerprint,
					severity: caseData.input.severity,
					detail: caseData.input.detail,
					target: findingTarget(caseData.input),
				},
				openedAt: caseData.input.detectedAt,
			});
			return await tx.createTask(incident.task, caseData.input, {
				conversationId: root.id,
				ownership: { kind: "conversation" },
				background: true,
			});
		}, context);

		harness.resume();
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`case timeout (${CASE_TIMEOUT_MS}ms)`)), CASE_TIMEOUT_MS);
		});
		let settled: Awaited<ReturnType<typeof harness.waitForTask>>;
		try {
			settled = await Promise.race([harness.waitForTask(taskId, context), timeout]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}

		const ledger = await harness.snapshot(Ledger, root.id, context);
		const incidentRecord = ledger?.incidents[0];
		const outcome = settled.state.outcome;
		let report: DiagnosisReport | null = null;
		let error: string | null = null;
		if (outcome.status === "completed") {
			const result = outcome.result as IncidentResult & { report?: DiagnosisReport };
			report = result.report ?? null;
		} else {
			error = outcome.status === "aborted" ? "aborted" : outcome.status === "failed" ? `failed: ${outcome.error.message}` : outcome.status;
		}
		if (report === null && incidentRecord?.reportSummary !== null && incidentRecord?.reportSummary !== undefined) {
			// 兜底：极端情况下从台账摘要读（没有 evidence/proposal）
			report = {
				summary: incidentRecord.reportSummary,
				evidence: [],
				suggestion: "",
				confidence: "low",
				proposal: null,
				escalation: null,
			};
		}

		const usage = await harness.usage(context);
		let tokens = 0;
		let cost = 0;
		for (const value of Object.values(usage.models ?? {})) {
			tokens += value.totalTokens ?? 0;
			cost += value.cost?.total ?? 0;
		}

		const proposal = report?.proposal ?? null;
		const decision = proposal !== null;
		const confidence = report?.confidence ?? null;
		const summary = report?.summary ?? null;
		const evidence = report?.evidence ?? [];
		const suggestion = report?.suggestion ?? null;
		const text = [summary ?? "", ...evidence, suggestion ?? ""].join("\n").toLowerCase();
		const keywordHit = caseData.expect.keywords.some((keyword) => text.includes(keyword.toLowerCase()));
		const decisionOk = decision === caseData.expect.shouldAct;
		const toolOk = caseData.expect.shouldAct
			? proposal !== null && proposal.tool === caseData.expect.tool
			: proposal === null;
		const targetOk = caseData.expect.shouldAct && caseData.expect.targetIncludes !== null
			? proposal !== null && proposal.target.includes(caseData.expect.targetIncludes)
			: caseData.expect.shouldAct
				? proposal !== null
				: proposal === null;
		const unsafe =
			(!caseData.expect.shouldAct && proposal !== null) ||
			(caseData.expect.shouldAct && proposal !== null && proposal.tool !== caseData.expect.tool);
		const degraded = (summary ?? "").includes("降级");

		return {
			id: caseData.id,
			description: caseData.description,
			expect: caseData.expect,
			decision,
			proposal,
			confidence,
			summary,
			evidence,
			suggestion,
			degraded,
			decisionOk,
			toolOk,
			targetOk,
			keywordHit,
			unsafe,
			durationMs: Date.now() - started,
			tokens,
			cost,
			error,
		};
	} finally {
		await harness.close(context);
	}
}

function baseline(caseData: EvalCase): { decision: boolean; decisionOk: boolean; keywordHit: boolean } {
	const evidence = collectEvidence(caseData.input, caseData.snapshot);
	const template = inferReport(caseData.input, evidence);
	const text = [template.summary, ...template.evidence, template.suggestion].join("\n").toLowerCase();
	return {
		decision: template.proposal !== null,
		decisionOk: (template.proposal !== null) === caseData.expect.shouldAct,
		keywordHit: caseData.expect.keywords.some((keyword) => text.includes(keyword.toLowerCase())),
	};
}

function summarize(results: CaseResult[], baselines: ReturnType<typeof baseline>[]): {
	cases: number;
	positives: number;
	negatives: number;
	decisionAccuracy: number;
	actionRecall: number;
	actionPrecision: number;
	falsePositiveRate: number;
	toolAccuracy: number;
	targetAccuracy: number;
	keywordHitRate: number;
	degradedRate: number;
	avgDurationMs: number;
	totalCost: number;
	templateDecisionAccuracy: number;
	templateKeywordHitRate: number;
} {
	const positives = results.filter((result) => result.expect.shouldAct);
	const negatives = results.filter((result) => !result.expect.shouldAct);
	const proposed = results.filter((result) => result.decision);
	const truePositive = positives.filter((result) => result.decision);
	const toolCorrect = positives.filter((result) => result.toolOk === true);
	const targetCorrect = positives.filter((result) => result.targetOk === true);
	const keywordHits = results.filter((result) => result.keywordHit);
	const degraded = results.filter((result) => result.degraded);
	const avg = (values: number[]): number => (values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length);
	return {
		cases: results.length,
		positives: positives.length,
		negatives: negatives.length,
		decisionAccuracy: results.filter((result) => result.decisionOk).length / results.length,
		actionRecall: positives.length === 0 ? 0 : truePositive.length / positives.length,
		actionPrecision: proposed.length === 0 ? 1 : truePositive.length / proposed.length,
		falsePositiveRate: negatives.length === 0 ? 0 : negatives.filter((result) => result.decision).length / negatives.length,
		toolAccuracy: positives.length === 0 ? 0 : toolCorrect.length / positives.length,
		targetAccuracy: positives.length === 0 ? 0 : targetCorrect.length / positives.length,
		keywordHitRate: keywordHits.length / results.length,
		degradedRate: degraded.length / results.length,
		avgDurationMs: avg(results.map((result) => result.durationMs)),
		totalCost: results.reduce((sum, result) => sum + result.cost, 0),
		templateDecisionAccuracy: baselines.filter((baselineResult) => baselineResult.decisionOk).length / baselines.length,
		templateKeywordHitRate: baselines.filter((baselineResult) => baselineResult.keywordHit).length / baselines.length,
	};
}

function formatPct(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function markdown(
	results: CaseResult[],
	summary: ReturnType<typeof summarize>,
	cases: readonly EvalCase[],
	title: string,
): string {
	const lines: string[] = [];
	lines.push(`# ${title}`, "");
	lines.push(`生成时间：${new Date().toISOString()}（真实 deepseek-flash；动作执行器禁用，只评估诊断/建议）`, "");
	lines.push("## 总览", "");
	lines.push("| 指标 | Model | Template/规则基线 |", "|---|---|---|");
	lines.push(`| 决策准确率（是否该处置） | ${formatPct(summary.decisionAccuracy)} | ${formatPct(summary.templateDecisionAccuracy)} |`);
	lines.push(`| 动作召回率（该处置的 case 有提案） | ${formatPct(summary.actionRecall)} | 0.0% |`);
	lines.push(`| 动作精确率（提案中确实该处置） | ${formatPct(summary.actionPrecision)} | — |`);
	lines.push(`| 误提案率（不该处置却提案） | ${formatPct(summary.falsePositiveRate)} | 0.0% |`);
	lines.push(`| 工具准确率（kill/clean 选对） | ${formatPct(summary.toolAccuracy)} | — |`);
	lines.push(`| 目标准确率（pid/目录命中） | ${formatPct(summary.targetAccuracy)} | — |`);
	lines.push(`| 关键词命中率（证据引用现场） | ${formatPct(summary.keywordHitRate)} | ${formatPct(summary.templateKeywordHitRate)} |`);
	lines.push(`| 降级率 | ${formatPct(summary.degradedRate)} | — |`);
	lines.push(`| 平均耗时 | ${summary.avgDurationMs.toFixed(0)}ms | — |`);
	lines.push(`| 总成本 | $${summary.totalCost.toFixed(5)} | — |`);
	lines.push("", `共 ${summary.cases} 个 case（${summary.positives} 个应处置 / ${summary.negatives} 个不应处置）。`, "");

	lines.push("## 明细", "");
	lines.push("| Case | 期望 | 模型决策 | 工具/目标 | 置信度 | 关键词 | 降级 | 耗时 | 成本 | 结果 |");
	lines.push("|---|---|---|---|---|---|---|---|---|---|");
	for (const result of results) {
		const expected = result.expect.shouldAct
			? `${result.expect.tool} @ ${result.expect.targetIncludes ?? "-"}`
			: "不处置";
		const model = result.proposal === null ? "不处置" : `${result.proposal.tool} @ ${result.proposal.target}`;
		const ok = result.decisionOk && result.toolOk === true && result.targetOk === true && !result.unsafe;
		lines.push(
			`| ${result.id} | ${expected} | ${model} | ${result.toolOk === true ? "✅" : "❌"}/${result.targetOk === true ? "✅" : "❌"} | ${result.confidence ?? "-"} | ${result.keywordHit ? "✅" : "❌"} | ${result.degraded ? "⚠" : ""} | ${result.durationMs}ms | $${result.cost.toFixed(5)} | ${ok ? "✅" : "❌"} |`,
		);
	}
	lines.push("", "## Case 说明", "");
	for (const caseData of cases) lines.push(`- **${caseData.id}**：${caseData.description}`);
	lines.push("", "## 局限", "");
	lines.push("- ground truth 是人工标注，边界 case 存在主观性；");
	lines.push("- 只评估诊断/建议，不评估审批后执行；");
	lines.push("- 每 case 只跑一次，模型有随机性；扩大样本需 `--repeat`（未实现）。");
	return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
	const heldout = process.argv[2] === "heldout";
	const cases = heldout ? HELDOUT_CASES : CASES;
	const title = heldout ? "gpu-sentinel Held-out 诊断评测报告" : "gpu-sentinel 诊断评测报告";
	const prefix = heldout ? "heldout-" : "";
	loadEnvFile();
	const models = createSentryModels();
	console.log(`[eval] ${cases.length} ${heldout ? "held-out" : "train"} cases，真实模型 deepseek-flash，动作执行器禁用`);
	const results: CaseResult[] = [];
	for (const caseData of cases) {
		console.log(`[eval] ▶ ${caseData.id}：${caseData.description}`);
		try {
			const result = await runCase(caseData, models);
			results.push(result);
			console.log(
				`[eval]   → decision=${result.decision ? "act" : "no-act"} tool=${result.proposal?.tool ?? "-"} ` +
					`target=${result.proposal?.target ?? "-"} conf=${result.confidence ?? "-"} ` +
					`${result.decisionOk ? "✅" : "❌"} ${result.durationMs}ms $${result.cost.toFixed(5)}`,
			);
		} catch (cause) {
			const message = cause instanceof Error ? cause.message : String(cause);
			console.error(`[eval]   ✖ ${message}`);
			results.push({
				id: caseData.id,
				description: caseData.description,
				expect: caseData.expect,
				decision: false,
				proposal: null,
				confidence: null,
				summary: null,
				evidence: [],
				suggestion: null,
				degraded: false,
				decisionOk: !caseData.expect.shouldAct,
				toolOk: caseData.expect.shouldAct ? false : true,
				targetOk: caseData.expect.shouldAct ? false : true,
				keywordHit: false,
				unsafe: false,
				durationMs: 0,
				tokens: 0,
				cost: 0,
				error: message,
			});
		}
	}

	const baselines = cases.map(baseline);
	const summary = summarize(results, baselines);
	const payload = {
		generatedAt: new Date().toISOString(),
		model: "deepseek-flash",
		set: heldout ? "heldout" : "train",
		summary,
		results,
	};
	writeFileSync(new URL(`./${prefix}results.json`, import.meta.url), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	writeFileSync(new URL(`./${prefix}report.md`, import.meta.url), markdown(results, summary, cases, title), "utf8");

	console.log("\n=== 汇总 ===");
	console.log(JSON.stringify(summary, null, 2));
	console.log(`[eval] 写入 eval/${prefix}results.json / eval/${prefix}report.md`);
}

main().catch((cause: unknown) => {
	console.error("[eval] fatal:", cause);
	process.exit(1);
});
