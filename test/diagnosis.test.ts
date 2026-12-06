// 诊断报告解析单测（M2-T3）
//
// 模型输出不可信，所以这层解析是安全边界：宁可返回 null 走降级，也不接受半截数据。
// 测试覆盖模型实际会出现的各种"不听话"形态。

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDiagnosisPrompt, parseDiagnosisReport, reportFromSubmission } from "../src/diagnosis.js";
import type { IncidentEvidence, IncidentInput } from "../src/tasks/incident.js";

const valid = {
	summary: "磁盘满",
	// evidence 是字符串（多条用分号分隔）——见 diagnosis.ts 里的设计说明
	evidence: "/data 96%；/ 仅 45%",
	suggestion: "清理临时目录",
	confidence: "medium",
};

test("解析：纯 JSON 对象（evidence 字符串切成条目数组）", () => {
	const report = parseDiagnosisReport(JSON.stringify(valid));
	assert.equal(report?.summary, "磁盘满");
	assert.deepEqual(report?.evidence, ["/data 96%", "/ 仅 45%"]);
	assert.equal(report?.suggestion, "清理临时目录");
});

test("解析：markdown 代码块包裹", () => {
	const report = parseDiagnosisReport("```json\n" + JSON.stringify(valid) + "\n```");
	assert.equal(report?.summary, "磁盘满");
});

test("解析：前后有解释性文字（模型常见行为）", () => {
	const report = parseDiagnosisReport(`好的，我的分析如下：\n${JSON.stringify(valid)}\n希望有帮助。`);
	assert.equal(report?.confidence, "medium");
});

test("解析：缺字段 → null", () => {
	assert.equal(parseDiagnosisReport(JSON.stringify({ summary: "x", evidence: [] })), null);
});

test("解析：类型错误 → null（evidence 不是字符串数组）", () => {
	assert.equal(parseDiagnosisReport(JSON.stringify({ ...valid, evidence: [1, 2] })), null);
});

test("解析：confidence 非法值 → null", () => {
	assert.equal(parseDiagnosisReport(JSON.stringify({ ...valid, confidence: "very-high" })), null);
});

test("解析：空串 / 纯文本 → null", () => {
	assert.equal(parseDiagnosisReport(""), null);
	assert.equal(parseDiagnosisReport("   "), null);
	assert.equal(parseDiagnosisReport("我认为是磁盘满了"), null);
});

test("解析：evidence 超长时截断到 8 条（控制报告体积）", () => {
	const many = { ...valid, evidence: Array.from({ length: 20 }, (_, i) => `e${i}`).join("；") };
	assert.equal(parseDiagnosisReport(JSON.stringify(many))?.evidence.length, 8);
});

test("解析：evidence 数组形态（旧格式/模型自作主张）被拒绝，走降级", () => {
	const asArray = { ...valid, evidence: ["a", "b"] };
	assert.equal(parseDiagnosisReport(JSON.stringify(asArray)), null);
});

test("解析：evidence 里的项目符号与换行被归一化", () => {
	const multiline = { ...valid, evidence: "- 证据一\n- 证据二\n\n- 证据三" };
	assert.deepEqual(parseDiagnosisReport(JSON.stringify(multiline))?.evidence, ["证据一", "证据二", "证据三"]);
});

// ---------- 提示词 ----------

const input: IncidentInput = {
	incidentId: "inc-1",
	fingerprint: "disk_full:/data",
	kind: "disk_full",
	severity: 3,
	detail: "/data 96%",
	detectedAt: 0,
	target: { mount: "/data", cmd: null, pattern: null, gpuIndex: null },
};

const evidence: IncidentEvidence = {
	collectedAt: 1000,
	diskUsedPct: 96,
	gpuMemPct: null,
	gpuUtilPct: null,
	relatedProcesses: [{ pid: 1, user: "lab", cmd: "python train.py", state: "running" }],
	totalProcesses: 1,
	deadProcesses: 0,
	recentOomCount: 0,
};

test("提示词：包含故障类型、证据，并强指令要求调用 submit_diagnosis", () => {
	const prompt = buildDiagnosisPrompt(input, evidence);
	assert.match(prompt, /disk_full/);
	assert.match(prompt, /96%/);
	assert.match(prompt, /pid 1/);
	assert.match(prompt, /submit_diagnosis/, "必须明确要求调用工具提交，而不是输出 JSON 文本");
});

test("解析：模型多给无关字段时被忽略，不影响主体校验（实测见过的 proposed_reason_note）", () => {
	const extra = { ...valid, proposed_tool: "kill_pid", proposed_target: "4242", proposed_reason_note: "多余字段" };
	const report = parseDiagnosisReport(JSON.stringify(extra));
	assert.ok(report !== null, "多余字段不应导致整份降级");
	assert.equal(report.proposal?.tool, "kill_pid");
	assert.equal(report.proposal?.target, "4242");
});

test("解析：proposed_tool 为 none 或 target 为空时不产生建议", () => {
	assert.equal(parseDiagnosisReport(JSON.stringify({ ...valid, proposed_tool: "none" }))?.proposal, null);
	assert.equal(parseDiagnosisReport(JSON.stringify({ ...valid, proposed_tool: "kill_pid", proposed_target: "  " }))?.proposal, null);
});

test("解析：完整的建议被正确组装", () => {
	const withProposal = { ...valid, proposed_tool: "clean_disk", proposed_target: "/data/runs/exp3", proposed_reason: "checkpoint 堆积" };
	const report = parseDiagnosisReport(JSON.stringify(withProposal));
	assert.deepEqual(report?.proposal, { tool: "clean_disk", target: "/data/runs/exp3", reason: "checkpoint 堆积" });
	assert.equal(report?.escalation, null);
});

test("解析：restart_service 作为 action proposal；report_only 不产生 proposal", () => {
	const restart = parseDiagnosisReport(
		JSON.stringify({
			...valid,
			proposed_tool: "restart_service",
			proposed_target: "redis",
			proposed_reason: "服务已失败退出",
		}),
	);
	assert.deepEqual(restart?.proposal, { tool: "restart_service", target: "redis", reason: "服务已失败退出" });

	const reportOnly = parseDiagnosisReport(
		JSON.stringify({
			...valid,
			proposed_tool: "report_only",
			proposed_target: "",
			proposed_reason: "训练崩溃需要人判断 checkpoint",
			escalation_urgency: "high",
			human_action: "登录确认 ckpt 后重启",
		}),
	);
	assert.equal(reportOnly?.proposal, null);
	assert.deepEqual(reportOnly?.escalation, {
		urgency: "high",
		humanAction: "登录确认 ckpt 后重启",
		reason: "训练崩溃需要人判断 checkpoint",
	});
});

test("reportFromSubmission：report_only 缺 urgency/human_action 时有安全默认值", () => {
	const report = reportFromSubmission({
		summary: "训练崩溃",
		evidence: ["CUDA OOM"],
		suggestion: "人工确认后重启",
		confidence: "high",
		proposed_tool: "report_only",
		proposed_target: null,
		proposed_reason: null,
		escalation_urgency: null,
		human_action: null,
	});
	assert.equal(report.proposal, null);
	assert.equal(report.escalation?.urgency, "medium");
	assert.equal(report.escalation?.humanAction, "人工确认后重启");
});

test("提示词：serviceId 出现时允许 restart_service；没有时明确禁止", () => {
	const withService = buildDiagnosisPrompt(
		{ ...input, target: { ...input.target, serviceId: "redis" } },
		evidence,
	);
	assert.match(withService, /serviceId: redis/);
	assert.match(withService, /restart_service/);

	const withoutService = buildDiagnosisPrompt(input, evidence);
	assert.match(withoutService, /不要建议 restart_service/);
});
