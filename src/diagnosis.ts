// 诊断报告的解析与提示词（M2-T3 建立；M3-T6 改为「建议-执行分离」）。
//
// 模型输出必须可验证：要求它只返回 JSON，然后严格校验字段。
// 任何不合规都返回 null，由调用方降级到模板推断——宁可产出保守结论，也不要让半截 JSON 进台账。
//
// 【M3-T6 关键设计】模型不再调用 kill_pid/clean_disk，而是把候选操作写进 proposed_* 字段。
// 原因：实测 deepseek-flash 会拒绝调用高危工具（"kill 是不可逆操作，我必须先核实"），
// 这是它的价值观对齐，不应被 prompt 骗术绕过。改成"模型只建议、系统在人工批准后执行"后：
//   · 模型零风险（它产出的是文本，不是副作用）
//   · 执行走完整校验（白名单 → 审批 → 身份比对）
//   · 审计链清晰：建议 → 批准 → 执行，每步都落在台账里
// 这也是 Terraform plan/apply、K8s admission 的成熟范式。

import { compile, obj, oneOf, opt, str, arr } from "@earendil-works/pi-schema";
import { defineDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { Escalation, EscalationUrgency } from "./escalation.js";
import type { DiagnosisReport, IncidentEvidence, IncidentInput } from "./tasks/incident.js";

/** 模型可选的处置结论。report_only 不是执行器，而是“必须人来看”的升级。 */
export type ProposedTool = "kill_pid" | "clean_disk" | "restart_service" | "report_only" | "none";

/** 真正会进入审批/执行流程的动作；report_only 不在此列。 */
export function isActionTool(tool: string | null): tool is "kill_pid" | "clean_disk" | "restart_service" {
	return tool === "kill_pid" || tool === "clean_disk" || tool === "restart_service";
}

// ---------- 结构化提交（M3-T7：让模型"填表"而不是"手写 JSON"） ----------
//
// 为什么放弃"解析模型输出的 JSON 文本"？
//   实测已经不只听一次：模型会加解释文字、包 markdown、在字符串里插未转义引号、
//   多给无关字段（proposed_reason_note）。每一次都要靠正则 + 白名单 + 容错兜住，
//   而任何一处兜不住就整份降级——诊断质量白白丢掉。
//
// 改成工具调用后：
//   · 参数由框架按 JSON Schema 校验，类型/必填/枚举都硬约束
//   · 校验失败会作为【错误结果回传给模型】，模型看到错误可以修正重调 —— 天然自纠错
//   · 函数拿到的 args 已经是结构化对象，不需要解析任何文本
//
// 这就是 function calling 的本意：让模型填表，别让它手写 JSON。

/** 模型提交的诊断报告（工具参数形态：evidence 可以是数组，因为 Schema 会约束它）。 */
export type SubmittedReport = {
	summary: string;
	evidence: string[];
	suggestion: string;
	confidence: "low" | "medium" | "high";
	/** "kill_pid" | "clean_disk" | "restart_service" | "report_only" | "none" */
	proposed_tool: ProposedTool | null;
	proposed_target: string | null;
	proposed_reason: string | null;
	/** report_only 时填写：low / medium / high */
	escalation_urgency: EscalationUrgency | null;
	/** report_only 时填写：人具体要做什么 */
	human_action: string | null;
};

export type DiagnosisSubmissionState = {
	report: SubmittedReport | null;
};

/**
 * 会话级的"诊断提交"文档：工具写入、任务读取。
 *
 * 为什么用 document 而不是从 transcript 里翻 tool-result？
 *   · 结构化、有类型、可直接 snapshot，不用遍历消息找"哪条是那次提交"
 *   · 与转录同事务提交：doc 里有报告时，对话里必有那次工具调用
 */
export const DiagnosisSubmission = defineDoc<DiagnosisSubmissionState>({
	kind: "sentry.diagnosis-submission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ report: null }),
	checkpointWhen: () => false,
});

/** 供诊断子代理调用的提交工具。 */
export function createSubmitDiagnosisTool(): ToolRegistration {
	return defineTool({
		name: "submit_diagnosis",
		description:
			"提交诊断报告。完成调查后【必须调用一次】，把结论填入结构化字段。" +
			"如果证据支持某个处置动作，填 proposed_tool/proposed_target（只是建议，会经人工审批）。",
		parameters: obj({
			summary: str({ description: "一句话结论" }),
			evidence: arr(str(), { description: "支撑结论的证据条目，每条一句话" }),
			suggestion: str({ description: "处置建议（给人看的自然语言）" }),
			confidence: oneOf(["low", "medium", "high"]),
			proposed_tool: opt(oneOf(["kill_pid", "clean_disk", "restart_service", "report_only", "none"])),
			proposed_target: opt(
				str({
					description:
						"kill_pid 填 pid；clean_disk 填目录或具体文件的绝对路径；restart_service 填 serviceId（不能自己编 unit）",
				}),
			),
			proposed_reason: opt(str()),
			escalation_urgency: opt(oneOf(["low", "medium", "high"])),
			human_action: opt(str({ description: "report_only 时：人具体要做什么，一句话" })),
		}),
		// 写 document 是覆盖式，重跑无害
		replay: "safe",
		execute: async (args, api, context: Context) => {
			await api.commit(async (tx) => {
				const doc = await tx.doc(DiagnosisSubmission, api.conversationId);
				doc.report = {
					summary: args.summary,
					evidence: [...args.evidence],
					suggestion: args.suggestion,
					confidence: args.confidence,
					proposed_tool: (args.proposed_tool ?? null) as ProposedTool | null,
					proposed_target: args.proposed_target ?? null,
					proposed_reason: args.proposed_reason ?? null,
					escalation_urgency: (args.escalation_urgency ?? null) as EscalationUrgency | null,
					human_action: args.human_action ?? null,
				};
			}, context);
			return { output: [{ type: "text", text: "诊断报告已提交。" }] };
		},
	});
}

/** 把工具提交的扁平结构转成内部 report 类型（含 proposal / escalation 归一化）。 */
export function reportFromSubmission(submitted: SubmittedReport): DiagnosisReport {
	const tool = submitted.proposed_tool;
	const target = (submitted.proposed_target ?? "").trim();
	const reason = (submitted.proposed_reason ?? "").trim();
	const proposal: DiagnosisReport["proposal"] =
		isActionTool(tool) && target !== ""
			? { tool, target, reason: reason || "（模型未说明理由）" }
			: null;
	// report_only 是“我解决不了，需要人”，不是执行动作。target 对它没有意义，
	// 所以即使模型多填了 proposed_target 也忽略，避免把服务/目录误当成可执行目标。
	const escalation: Escalation | null =
		tool === "report_only"
			? {
					urgency: submitted.escalation_urgency ?? "medium",
					humanAction: (submitted.human_action ?? "").trim() || submitted.suggestion.trim() || "人工排查",
					reason: reason || submitted.summary,
				}
			: null;
	return {
		summary: submitted.summary,
		evidence: submitted.evidence.slice(0, 8),
		suggestion: submitted.suggestion,
		confidence: submitted.confidence,
		proposal,
		escalation,
	};
}

// ---------- 文本解析（保留为兜底：模型没调工具时走这里） ----------

// evidence 刻意用【单个字符串】而不是字符串数组：
// 实测模型在嵌套数组里插入未转义的引号/花括号（如 `混为一谈"}"`），整段 JSON 直接失效。
// 单层结构 + 内部用分号分隔，出错率显著降低；解析后再切成数组。
// proposed_* 同样用扁平字符串，而不是嵌套对象——同样的理由。
const reportSchema = obj({
	summary: str(),
	evidence: str(),
	suggestion: str(),
	confidence: oneOf(["low", "medium", "high"]),
	/** "kill_pid" | "clean_disk" | "restart_service" | "report_only" | "none"；缺省视为 none */
	proposed_tool: opt(oneOf(["kill_pid", "clean_disk", "restart_service", "report_only", "none"])),
	/** kill_pid 填 pid；clean_disk 填目录/文件；restart_service 填 serviceId */
	proposed_target: opt(str()),
	proposed_reason: opt(str()),
	escalation_urgency: opt(oneOf(["low", "medium", "high"])),
	human_action: opt(str()),
});

const validator = compile(reportSchema, { coerce: false });

/**
 * schema 声明的字段白名单。
 *
 * 为什么要过滤？——pi-schema 的 obj 是严格的（多余字段会导致整份校验失败），
 * 而模型经常会"好心"多给字段（实测见过 `proposed_reason_note`、`next_step`）。
 * 如果因为多了个无关字段就整份降级，那太脆弱了。
 * 所以：对外部输入宽容（剥离未知字段），对内部数据严格（校验必须通过）。
 */
const KNOWN_FIELDS = new Set([
	"summary",
	"evidence",
	"suggestion",
	"confidence",
	"proposed_tool",
	"proposed_target",
	"proposed_reason",
	"escalation_urgency",
	"human_action",
]);

function stripUnknown(raw: unknown): unknown {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
	return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([k]) => KNOWN_FIELDS.has(k)));
}

/**
 * 从模型自由文本里提取并校验诊断报告。
 * 容忍代码块包裹（```json ... ```）与前后多余文字——模型经常不听话，但字段必须严格。
 */
export function parseDiagnosisReport(text: string): DiagnosisReport | null {
	if (text.trim() === "") return null;
	// 贪婪匹配最外层花括号：先尝试整段解析，失败再退回正则提取
	const candidates = [text.trim()];
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
	if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim());
	const braced = text.match(/\{[\s\S]*\}/);
	if (braced?.[0] !== undefined) candidates.push(braced[0]);

	for (const candidate of candidates) {
		let raw: unknown;
		try {
			raw = JSON.parse(candidate);
		} catch {
			continue;
		}
		const result = validator.validate(stripUnknown(raw));
		if (!result.ok) continue;
		// 字符串 → 条目数组：按分号/换行切，去掉项目符号与空项，上限 8 条
		const evidence = result.value.evidence
			.split(/[；;\n]+/)
			.map((line) => line.replace(/^[-*\s]+/, "").trim())
			.filter((line) => line !== "")
			.slice(0, 8);

		// 建议动作：只有真正的动作工具且 target 有效才算数（缺一个就当没建议）
		const tool = result.value.proposed_tool ?? "none";
		const target = (result.value.proposed_target ?? "").trim();
		const reason = (result.value.proposed_reason ?? "").trim();
		const proposal = isActionTool(tool) && target !== "" ? { tool, target, reason: reason || "（模型未说明理由）" } : null;
		const escalation: Escalation | null =
			tool === "report_only"
				? {
						urgency: result.value.escalation_urgency ?? "medium",
						humanAction: (result.value.human_action ?? "").trim() || result.value.suggestion.trim() || "人工排查",
						reason: reason || result.value.summary,
					}
				: null;

		return {
			summary: result.value.summary,
			evidence,
			suggestion: result.value.suggestion,
			confidence: result.value.confidence,
			proposal,
			escalation,
		};
	}
	return null;
}

/** 诊断子代理的 system 指令（配置在子会话的 agent 上）。 */
export const DIAGNOSTIC_INSTRUCTIONS = [
	"你是实验室 GPU 服务器的值班诊断助手。",
	"你可以调用只读工具主动收集信息：read_logs（看日志，能定位是哪个文件/目录在涨）、",
	"list_logs（先看有哪些日志源/最近文件）、ps（看进程，能确认谁在写）、read_metrics（看当前磁盘/GPU 读数）。",
	"日志工具支持：read_logs({source, lines, since}) 按源读、{pid} 找该进程打开的日志、{pattern} 过滤关键词（固定子串）。",
	"先查再下结论：本问题与具体文件/进程相关时，至少调用一次 read_logs 或 ps，不要只依赖提示词里的摘要。",
	"工具轮数有限：先用 ps/read_metrics/list_logs 快速定位，再按需 read_logs；同一信息不要反复查询，证据足够就立即 submit_diagnosis。",
	"结论必须引用你查到的证据（具体路径、pid、日志内容），不要凭空猜测；证据不足时把 confidence 设为 low。",
	"",
	"如果证据支持某个处置动作，把它写进 proposed_tool / proposed_target 字段（这只是【建议】）：",
	"- 建议终止进程：proposed_tool=kill_pid，proposed_target=进程 pid（如 4242）",
		"- 建议清理：proposed_tool=clean_disk，proposed_target=目录绝对路径（清理该目录下按策略筛选的旧文件）",
		"- 也可以直接点名一个具体文件（绝对路径）；系统会生成逐文件清单交人审批，清单外的文件不会被删",
		"- 建议重启服务：proposed_tool=restart_service，proposed_target=提示中给出的 serviceId。",
		"  只有提示里出现 serviceId 时才允许建议；没有 serviceId 说明该进程没有被声明为可重启服务，绝不能自己编 unit 名。",
		"- 危险且现有工具解决不了：proposed_tool=report_only，并填 escalation_urgency（low/medium/high）和 human_action（人具体要做什么）。",
		"  report_only 只用于“已定位到原因/对象、严重程度较高、需要人判断或操作”的情况；",
		"  低风险、正常结束、误报、已经被父进程自愈、只需继续观察的，填 none，不要升级。",
		"- 不需要处置动作时：proposed_tool=none",
		"",
		"处置建议必须与结论一致：如果结论是正常结束、误报、或暂时只需观察，proposed_tool 必须填 none。",
	"阈值刚超过且仍有余量（例如磁盘 <80%）、没有持续增长/IO 错误证据时，不要建议处置。",
	"不要 kill 与故障无关的进程（等待 shell、父进程、其他用户进程）；不要清理其他用户或被日志明确指认为增长源以外的目录。",
	"清理建议只能指向日志/证据中明确指认的增长源；证据不足时 proposed_tool=none，把需要人工确认的事写进 suggestion。",
	"但证据明确且处置能直接消除故障时，应当提出建议，不要仅因“危险”而放弃：",
	"- 磁盘 >=90% 且日志/进程已定位增长源 → clean_disk 指向该增长源；",
	"- GPU 显存高、利用率低，且能找到具体占卡进程（如僵尸/占卡进程）→ kill_pid 该 pid；这个进程就是故障目标，不属于“无关进程”。",
	"如果 summary/suggestion 明确写了“建议终止/清理”，proposed_tool 必须填写对应工具；若 proposed_tool=none，suggestion 不应写“建议终止/清理”，只能写“需人工确认后决定”。",
	"你的建议会先经过人工审批，由值班同学决定是否执行；被拒绝是正常结果，你不承担执行后果。",
	"",
	"完成调查后【必须调用 submit_diagnosis 工具】提交结论——这是唯一被接受的提交方式，",
	"不要用纯文字回复代替提交（文字回复不会被采纳，会被判为诊断失败并降级）。",
	"必填字段：summary（一句话）、evidence（字符串数组，不是一段字符串）、suggestion、confidence（low/medium/high）。",
	'示例参数：{"summary":"...","evidence":["证据1","证据2"],"suggestion":"...","confidence":"medium","proposed_tool":"none"}',
	'report_only 示例：{"summary":"训练崩溃","evidence":["..."],"suggestion":"人工确认 checkpoint 后重启","confidence":"high","proposed_tool":"report_only","escalation_urgency":"high","human_action":"登录确认 ckpt 后重启训练"}',
	"拿不准的结论把 confidence 设为 low；证据够了就提交，不要反复查询同一信息。",
].join("\n");

/** 诊断提示词：把结构化证据渲染成模型可读的文本。 */
export function buildDiagnosisPrompt(input: IncidentInput, evidence: IncidentEvidence): string {
	const lines: string[] = [];
	lines.push(`故障类型: ${input.kind}`);
	lines.push(`告警描述: ${input.detail}`);
	lines.push(`触发时刻: ${new Date(input.detectedAt).toISOString()}`);
	lines.push("");
	lines.push("现场证据:");
	if (evidence.diskUsedPct !== null) lines.push(`- 挂载点 ${input.target.mount ?? "?"} 使用率: ${evidence.diskUsedPct}%`);
	if (evidence.gpuMemPct !== null) {
		lines.push(`- GPU${input.target.gpuIndex ?? "?"}: 显存 ${evidence.gpuMemPct}%, 利用率 ${evidence.gpuUtilPct ?? "?"}%`);
	}
	lines.push(`- 整机进程数 ${evidence.totalProcesses}，其中已退出 ${evidence.deadProcesses}`);
	if (input.target.serviceId !== undefined && input.target.serviceId !== null && input.target.serviceId !== "") {
		lines.push(`- 可重启服务 serviceId: ${input.target.serviceId}（只有它能作为 restart_service 的目标）`);
	} else {
		lines.push("- 本次故障没有可重启服务（不要建议 restart_service）");
	}
	if (input.target.unit !== undefined && input.target.unit !== null && input.target.unit !== "") {
		lines.push(`- systemd 单元: ${input.target.unit}（可用 systemctl status / journalctl -u 定位）`);
	}
	if (input.target.logSource !== undefined && input.target.logSource !== null && input.target.logSource !== "") {
		lines.push(
			`- 日志错误源: ${input.target.logSource}，模式: ${input.target.logPattern ?? "?"}（用 read_logs({source:"${input.target.logSource}"}) 读取上下文）`,
		);
	}
	if (evidence.relatedProcesses.length === 0) {
		lines.push("- 相关进程: 无匹配");
	} else {
		lines.push("- 相关进程:");
		for (const p of evidence.relatedProcesses.slice(0, 8)) {
			lines.push(`  · pid ${p.pid} (${p.user}, ${p.state}) ${p.cmd}`);
		}
	}
	if (evidence.recentOomCount > 0) lines.push(`- 本拍新增内核 OOM 事件: ${evidence.recentOomCount} 条`);
	lines.push("");
	lines.push("⚠️ 调查完成后，必须调用 submit_diagnosis 工具提交结论；不要用文字回复代替提交。");
	lines.push("注意：告警阈值只是触发条件，不代表必须处置；结论与 proposed_tool 必须一致。");
	return lines.join("\n");
}
