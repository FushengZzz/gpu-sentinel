// IM 消息的紧凑格式化。
//
// 原则：IM 只回答“要不要处理、处理什么、为什么”，完整 evidence 留在台账，
// 审批页/台账负责展示全量内容。所有截断都只作用于说明性文本，不作用于 URL/token。

import type { Escalation } from "./escalation.js";

/** 压缩空白并截断；不会用于 URL。 */
export function clip(text: string, max: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= max) return compact;
	return `${compact.slice(0, Math.max(1, max - 1))}…`;
}

export function compactEvidence(evidence: readonly string[], maxItems = 3, maxChars = 100): string[] {
	return evidence
		.map((item) => clip(item, maxChars))
		.filter((item) => item !== "")
		.slice(0, maxItems);
}

export function formatReportBody(input: {
	summary: string;
	evidence: readonly string[];
	suggestion: string;
	confidence: "low" | "medium" | "high";
	escalation?: Escalation | null;
}): string {
	const lines = [`结论：${clip(input.summary, 120)}`];
	const evidence = compactEvidence(input.evidence, 3, 100);
	if (evidence.length > 0) lines.push(`证据：${evidence.map((item, index) => `${index + 1}) ${item}`).join("；")}`);
	lines.push(`建议：${clip(input.suggestion, 160)}`);
	if (input.escalation !== null && input.escalation !== undefined) {
		lines.push(`建议人工：${clip(input.escalation.humanAction, 120)}`);
		lines.push(`为什么不能自动处置：${clip(input.escalation.reason, 100)}`);
	}
	lines.push(`置信度：${input.confidence}`);
	return lines.join("\n");
}
