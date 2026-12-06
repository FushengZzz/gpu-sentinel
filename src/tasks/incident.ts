// Incident 分诊任务（M2-T2）。
//
// 职责：把"巡检开了一张单"变成"一张带证据和建议的诊断报告"，并把结果写回台账。
//
// 三阶段（M2-T2 的 analyze 是确定性推断；M2-T3 会把它替换成诊断子代理）：
//   gather  收集现场证据（重新取一拍快照 + 按目标筛选相关进程/挂载点）
//   analyze 得出诊断结论（T2：模板化推断；T3：模型 + 只读工具）
//   propose 报告写入会话 + 台账 open → reported，任务完成
//
// 为什么 analyze / propose 要分开？
//   - 职责单一：分析只产出结论，提案负责落库与通知；
//   - T3 替换 analyze 时，propose 与台账状态机完全不用动；
//   - 将来 M3 加 apply 阶段（执行已批准动作）也只需在 propose 之后插一段。
//
// 任务输入为什么是扁平字段而不是直接传 Finding？
//   Finding.target 是带可选属性的 interface（`mount?: string`），而 checkpoint/任务输入
//   必须是 JsonObject ——可选属性会引入 undefined，JSON 不支持。
//   所以这里显式展平成 `string | null`（null 是明确的"没有这个维度"）。

import {
	configure,
	defineExtension,
	defineTask,
	SubmissionSettled,
	type Extension,
	type ModelRef,
	type SignalState,
	type SettledSubmissionRecord,
	type Task,
	type TaskRuntime,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { runApprovalFlow } from "../approval/flow.js";
import { approvalKey } from "../approval/key.js";
import { ApprovalDecision } from "../approval/signal.js";
import {
	buildDiagnosisPrompt,
	DIAGNOSTIC_INSTRUCTIONS,
	DiagnosisSubmission,
	parseDiagnosisReport,
	reportFromSubmission,
} from "../diagnosis.js";
import type { Escalation } from "../escalation.js";
import { DeferredLog } from "../log.js";
import { entryMessage, messageText } from "../text.js";
import { safeNotify, type Notifier } from "../notify.js";
import {
	getIncident,
	Ledger,
	recordAction,
	transitionIncident,
	type IncidentRecord,
	type LedgerAction,
} from "../ledger.js";
import { formatProcesses, gpuMemPct } from "../metrics/render.js";
import type { MetricsSnapshot, MetricsSource, ProcessInfo } from "../metrics/types.js";
import type { FindingKind } from "../rules/types.js";
import type { ActionTool } from "../tools/actions.js";
import { formatBytes, manifestSummary, type CleanPlan, type CleanPlanResult } from "../tools/clean.js";
import { clip, formatReportBody } from "../notify-format.js";
import { restartIdentity, type RestartPlan, type RestartPlanResult } from "../tools/services.js";

// ---------- 类型 ----------

/**
 * 处置动作执行器（由宿主注入）。
 *
 * 为什么抽成接口而不是直接 import tools/actions？
 * 任务是"业务流程"，执行细节（真实 kill / dry-run / 未来接 SSH 执行）属于宿主能力。
 * 注入后，任务代码可以在测试里用假执行器跑通审批流程，不需要真的碰系统。
 */
export interface ActionExecutor {
	/** 目标身份快照（用于审批时记录、执行前比对，防 pid 复用）。null = 无法确认 */
	describeTarget(tool: ActionTool, target: string): string | null;
	/** 白名单 + 目标存在性校验。ok=false 时 reason 进台账，且不发审批卡片 */
	precheck(tool: ActionTool, target: string): { ok: boolean; reason: string; subject: string };
	/** clean_disk：只读扫描请求的路径，生成审批清单（kill 不需要） */
	planClean?(target: string): Promise<CleanPlanResult>;
	/** restart_service：检查配置、冷却与 systemd 现场状态，生成审批计划 */
	planRestart?(
		target: string,
		context: { incidents: readonly IncidentRecord[]; now: number; incidentId: string },
	): Promise<RestartPlanResult>;
	/** 真正执行（内部应已包含 dryRun 判断）；clean/restart 必须带审批时锁定的计划 */
	execute(
		tool: ActionTool,
		target: string,
		plan?: CleanPlan | RestartPlan,
	): Promise<{ ok: boolean; detail: string; applied: boolean; needsHuman?: boolean }>;
}

/** 任务输入：从 Finding 展平而来，全部是 JSON 原始值。 */
export interface IncidentInput {
	incidentId: string;
	fingerprint: string;
	kind: FindingKind;
	severity: 1 | 2 | 3;
	detail: string;
	/** 告警触发时刻（来自巡检的 metrics.at） */
	detectedAt: number;
	target: {
		mount: string | null;
		cmd: string | null;
		pattern: string | null;
		gpuIndex: number | null;
		/** 精确映射到的可重启服务；只有配置里唯一匹配时才有值 */
		serviceId?: string | null;
		/** systemd_failed / log_error 的定位字段 */
		unit?: string | null;
		logSource?: string | null;
		logPattern?: string | null;
	};
}

/** 收集到的现场证据（进 checkpoint）。 */
export interface IncidentEvidence {
	/** 收集时刻 */
	collectedAt: number;
	/** 故障维度上的当前读数 */
	diskUsedPct: number | null;
	gpuMemPct: number | null;
	gpuUtilPct: number | null;
	/** 与故障相关的进程（按目标 cmd/pattern 过滤；无目标时为全部关键进程） */
	relatedProcesses: ProcessInfo[];
	/** 整机进程总数 / 死进程数（规模感） */
	totalProcesses: number;
	deadProcesses: number;
	/** 本拍新增 OOM 事件条数 */
	recentOomCount: number;
}

/**
 * 结构化的处置建议（M3-T6「建议-执行分离」）。
 *
 * 模型只产出这个结构，不调用任何写工具——它看到的是"建议"，不是"副作用"。
 * 真正执行发生在 apply 阶段，且必须先经过人工审批 + 白名单 + 目标身份比对。
 */
export type ActionProposal = {
	tool: "kill_pid" | "clean_disk" | "restart_service";
	/** kill_pid: pid 字符串；clean_disk: 目录/文件路径；restart_service: serviceId */
	target: string;
	reason: string;
};

/** 诊断结论（T2 确定性推断；T3 由模型产出同一结构）。 */
export interface DiagnosisReport {
	summary: string;
	evidence: string[];
	suggestion: string;
	/** T2 的模板推断是 medium；模型诊断可以给出更明确的判断 */
	confidence: "low" | "medium" | "high";
	/** 处置建议；null = 不建议任何动作。字段扁平化以适配 checkpoint 的 JSON 约束 */
	proposal: ActionProposal | null;
	/** 人工升级；null = 不需要人介入（与 proposal 互斥） */
	escalation: Escalation | null;
}

export type IncidentState =
	| { phase: "gather"; evidence?: never; report?: never }
	/** childId: 诊断子会话（null = 尚未创建；持久化以避免重跑时重复创建） */
	| { phase: "analyze"; evidence: IncidentEvidence; childId: number | null; report?: never }
	| { phase: "propose"; evidence: IncidentEvidence; childId: number | null; report: DiagnosisReport }
	/**
	 * apply：执行诊断给出的处置建议（M3-T6）。
	 * 阶段内流程：校验建议 → 发审批卡片 → 停靠等信号 → 身份比对 → 执行 → 写台账。
	 * 与 analyze 一样是重入式的：第一次进入没信号就停靠，被唤醒后再进来读到答案。
	 */
		| {
				phase: "apply";
				evidence: IncidentEvidence;
				childId: number | null;
				report: DiagnosisReport;
				proposal: ActionProposal;
				/**
				 * clean_disk：审批时锁定的清理清单（kill 为 null）。
				 * 清单进 checkpoint 而不是每次重扫：人批准的是这一组文件，
				 * 重扫可能因为新文件/文件变化产生不同集合；执行前只重核清单内文件。
				 */
				clean: CleanPlan | null;
				/** restart_service：审批时锁定的服务现场状态与 recipe 摘要 */
				restart: RestartPlan | null;
		  };

/** 任务完成后返回单据号（便于调用方/测试追踪）。 */
export type IncidentResult = { incidentId: string; report: DiagnosisReport };

// ---------- 纯函数：收集证据 ----------

export function collectEvidence(input: IncidentInput, snapshot: MetricsSnapshot): IncidentEvidence {
	const disk = input.target.mount === null ? undefined : snapshot.disks.find((d) => d.mount === input.target.mount);
	const gpu = input.target.gpuIndex === null ? undefined : snapshot.gpus.find((g) => g.index === input.target.gpuIndex);

	// 相关进程的筛选口径：有 cmd 精确匹配用 cmd；有 pattern 用正则；否则取全部非退出进程
	let related = snapshot.processes;
	if (input.target.cmd !== null) {
		related = snapshot.processes.filter((p) => p.cmd.includes(input.target.cmd ?? ""));
	} else if (input.target.pattern !== null) {
		try {
			const re = new RegExp(input.target.pattern);
			related = snapshot.processes.filter((p) => re.test(p.cmd));
		} catch {
			// 非法正则（配置层已拦过）→ 退回全部进程
		}
	}

	return {
		collectedAt: snapshot.at,
		diskUsedPct: disk?.usedPct ?? null,
		gpuMemPct: gpu === undefined ? null : gpuMemPct(gpu),
		gpuUtilPct: gpu?.utilPct ?? null,
		relatedProcesses: related.map((p) => ({ ...p })),
		totalProcesses: snapshot.processes.length,
		deadProcesses: snapshot.processes.filter((p) => p.state === "dead" || p.state === "zombie").length,
		recentOomCount: snapshot.oomEvents.length,
	};
}

// ---------- 纯函数：确定性推断（M2-T3 将替换为模型诊断） ----------

/**
 * 模板化诊断：只做"从证据到结论"的确定性映射，不调用模型。
 *
 * 为什么 T2 先做这个？
 *   1. 让完整链路（巡检→开单→分诊→报告→台账）先跑通，故障可复现；
 *   2. 为 T3 的模型诊断立好输出契约（DiagnosisReport），模型只需填同样的结构；
 *   3. 体现分层原则：**"该清理"是规则，"清理哪个文件"才需要模型**。
 */
export function inferReport(input: IncidentInput, evidence: IncidentEvidence): DiagnosisReport {
	// 模板推断不产生处置建议：它只能基于快照判断"是什么问题"，
	// 不足以指认"该动哪个进程/目录"——那需要看日志，是模型（M3）的职责。
	return { ...inferReportCore(input, evidence), proposal: null, escalation: null };
}

function inferReportCore(
	input: IncidentInput,
	evidence: IncidentEvidence,
): Omit<DiagnosisReport, "proposal" | "escalation"> {
	switch (input.kind) {
		case "disk_full": {
			const mount = input.target.mount ?? "未知挂载点";
			const pct = evidence.diskUsedPct === null ? "未知" : `${evidence.diskUsedPct.toFixed(1)}%`;
			return {
				summary: `${mount} 使用率已达 ${pct}，继续增长会让训练任务写入 checkpoint 失败。`,
				evidence: [
					`挂载点 ${mount}: ${pct}`,
					`整机 ${evidence.totalProcesses} 个进程（其中 ${evidence.deadProcesses} 个已退出）`,
					`相关进程：${formatProcesses(evidence.relatedProcesses, { max: 5 })}`,
				],
				suggestion: `清理 ${mount} 下的临时目录与过期 checkpoint（建议保留最近 1–2 个），必要时迁移归档。`,
				confidence: "medium",
			};
		}
		case "proc_dead": {
			return {
				summary: `关键进程（模式 ${input.target.pattern ?? "未知"}）已不可用，相关训练可能中断。`,
				evidence: [
					`匹配到的进程：${formatProcesses(evidence.relatedProcesses, { max: 5 })}`,
					`整机死进程数：${evidence.deadProcesses}`,
					`本拍新增 OOM 事件：${evidence.recentOomCount}`,
				],
				suggestion:
					evidence.recentOomCount > 0
						? "进程疑似被内核 OOM 杀死：调小 batch size / 降低显存占用后重启训练。"
						: "确认进程是否正常退出；若是异常退出，检查日志尾部后重启训练。",
				confidence: evidence.recentOomCount > 0 ? "high" : "medium",
			};
		}
		case "gpu_leak": {
			const idx = input.target.gpuIndex ?? 0;
			return {
				summary: `GPU${idx} 显存占用 ${evidence.gpuMemPct ?? "?"}% 但利用率仅 ${evidence.gpuUtilPct ?? "?"}%，疑似僵尸进程占卡。`,
				evidence: [
					`GPU${idx}: 显存 ${evidence.gpuMemPct ?? "?"}%，利用率 ${evidence.gpuUtilPct ?? "?"}%`,
					`相关进程：${formatProcesses(evidence.relatedProcesses, { max: 5 })}`,
					`整机死进程数：${evidence.deadProcesses}`,
				],
				suggestion: "用 nvidia-smi 确认占用该卡的 PID，核对后终止僵尸进程以释放显存。",
				confidence: "medium",
			};
		}
		case "oom": {
			return {
				summary: `进程 ${input.target.cmd ?? "未知"} 被内核 OOM 杀死，本拍新增 ${evidence.recentOomCount} 次。`,
				evidence: [
					`OOM 事件数：${evidence.recentOomCount}`,
					`相关进程：${formatProcesses(evidence.relatedProcesses, { max: 5 })}`,
					`整机死进程数：${evidence.deadProcesses}`,
				],
				suggestion: "降低单进程内存/显存占用（batch size、数据加载缓存），或增加交换空间后重试。",
				confidence: "high",
			};
		}
		case "systemd_failed": {
			const unit = input.target.unit ?? "未知 unit";
			return {
				summary: `systemd 单元 ${unit} 处于 failed 状态。`,
				evidence: [
					`单元 ${unit} ActiveState=failed`,
					`相关进程：${formatProcesses(evidence.relatedProcesses, { max: 5 })}`,
					`本拍新增 OOM 事件：${evidence.recentOomCount}`,
				],
				suggestion: `查看 systemctl status ${unit} / journalctl -u ${unit}，确认依赖、配置或退出码后再决定是否重启。`,
				confidence: "high",
			};
		}
		case "log_error": {
			const source = input.target.logSource ?? "未知日志源";
			const pattern = input.target.logPattern ?? "未知模式";
			return {
				summary: `日志源 ${source} 命中错误模式 ${pattern}。`,
				evidence: [`日志源：${source}`, `模式：${pattern}`, `整机死进程数：${evidence.deadProcesses}`],
				suggestion: `读取日志源 ${source} 的上下文，确认错误是否持续、是否由单次任务异常引起。`,
				confidence: "medium",
			};
		}
	}
}

// ---------- 任务工厂 ----------

export interface IncidentOptions {
	getMetrics: () => MetricsSource;
	/** 诊断子会话使用的模型（通常比主会话便宜；M2-T3 引入） */
	diagnosticModel: ModelRef;
	/** 诊断超时（毫秒）：超时后降级到模板推断，默认 10 分钟 */
	timeoutMs?: number;
	/** 诊断子代理最多工具轮数；默认 10（工具变多后 6 轮容易 turn_limit） */
	maxTurns?: number;
	/**
	 * 诊断子会话可用的只读工具（read_metrics / read_logs / ps）。
	 * 为空时子代理只能看提示词里的证据摘要；装配后它能主动查日志、定位元凶。
	 */
	diagnosticTools?: readonly ToolRegistration[];
	/** 通知渠道（尽力而为） */
	notifier: Notifier;
	/** 处置动作执行器（M3-T6）：缺省时建议只记录、不执行 */
	actionExecutor?: ActionExecutor;
	/** 审批有效期（毫秒），默认 30 分钟 */
	approvalDeadlineMs?: number;
	/** 动作执行后等待多久验证（毫秒），默认 3 分钟 */
	verificationMs?: number;
	/** 审批卡片里的地址前缀（例如 http://192.168.1.10:4780 或隧道 HTTPS） */
	approvalBaseUrl?: string;
	/** 可选：token 带进审批链接（浏览器无法设置 Authorization 头） */
	approvalToken?: string;
}

const DEFAULT_DIAGNOSIS_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 把"子会话落定信号"翻译成诊断报告，任何失败路径都降级到模板推断。
 *
 * 降级不是妥协，而是关键的可用性设计：agent 挂了 / 模型超时 / 输出不合规时，
 * 分诊仍然产出保守但正确的报告，而不是让整条链路卡死。
 */
async function resolveReport(
	wake: SignalState<SettledSubmissionRecord>,
	input: IncidentInput,
	evidence: IncidentEvidence,
	childId: number | null,
	runtime: TaskRuntime<IncidentInput, IncidentState, IncidentResult, object>,
	context: Context,
): Promise<{ report: DiagnosisReport; source: string }> {
	const fallback = (why: string): { report: DiagnosisReport; source: string } => {
		const base = inferReport(input, evidence);
		return {
			report: { ...base, summary: `[降级诊断·${why}] ${base.summary}`, confidence: "low" },
			source: `降级:${why}`,
		};
	};

	if (wake.kind === "expired") return fallback("诊断超时");
	if (wake.value.status !== "done" || wake.value.type !== "input") {
		// 记录失败的具体原因：真实模型偶发失败时，reason/detail 是唯一线索。
		// reason 取值见 pi-durable 的 RunFailureReason（model_error / turn_limit /
		// nothing_to_answer / interrupted …）；detail 是错误文本或回合数。
		const reason = wake.value.status === "unanswered" ? wake.value.reason : `not-input:${wake.value.type}`;
		const detail = wake.value.status === "unanswered" ? JSON.stringify(wake.value.detail ?? null) : "";
		console.warn(
			`[incident ${input.incidentId}] 诊断子会话未完成：status=${wake.value.status} reason=${reason} detail=${detail}`,
		);
		return fallback(`子会话未作答(${reason})`);
	}
	if (childId === null) return fallback("诊断子会话缺失");

	// ① 首选：模型通过 submit_diagnosis 工具提交的结构化报告。
	//    这条路径不需要解析任何文本——参数已被框架按 JSON Schema 校验过，
	//    类型/必填/枚举都硬约束，也不存在"多给字段就降级"这类脆弱性。
	const submission = await runtime.snapshot(DiagnosisSubmission, childId as never, context);
	if (submission !== undefined && submission.report !== null) {
		return { report: reportFromSubmission(submission.report), source: "模型(结构化提交)" };
	}

	// ② 兜底：模型没调工具，退回解析它的文本输出（保留 M2 的行为，容错但脆弱）
	// ⚠️ 不能用 runtime.entry()：它只读【本任务所在会话】的条目，而答案在子会话里
	// （实测踩过：runtime.entry(AssistantEntry, answer) 恒为 undefined）。
	// runtime.context(conversationId, { at }) 能读任意会话的视图。
	const view = await runtime.context(childId as never, context, { at: wake.value.answer });
	const entry = view.entries.find((e) => e.id === wake.value.answer);
	const text = messageText(entryMessage(entry));
	const parsed = parseDiagnosisReport(text);
	if (parsed === null) {
		// 可观测性：模型不听话时必须看得到原文，否则只能干瞪眼降级
		console.warn(
			`[incident ${input.incidentId}] 模型输出无法解析（长度 ${text.length}；头 200：${JSON.stringify(text.slice(0, 200))}；` +
				`尾 200：${JSON.stringify(text.slice(-200))}）`,
		);
		return fallback("模型输出不合规");
	}
	return { report: parsed, source: "模型" };
}

export interface IncidentBundle {
	task: Task<IncidentInput, IncidentState, IncidentResult, object>;
	extension: Extension;
}

export function createIncidentTask(options: IncidentOptions): IncidentBundle {
	const {
		getMetrics,
		diagnosticModel,
		timeoutMs = DEFAULT_DIAGNOSIS_TIMEOUT_MS,
		maxTurns = 10,
		diagnosticTools = [],
		notifier,
		actionExecutor,
		approvalDeadlineMs = 30 * 60 * 1000,
		verificationMs = 3 * 60 * 1000,
		approvalBaseUrl,
		approvalToken,
	} = options;

	// 未注入执行器时的兜底：建议只记录、永不执行（安全默认——没配置就不动系统）
	const executor: ActionExecutor =
		actionExecutor ?? {
			describeTarget: () => null,
			precheck: () => ({ ok: false, reason: "未配置处置执行器", subject: "" }),
			execute: async () => ({ ok: false, detail: "未配置处置执行器", applied: false }),
		};

	const incidentTask = defineTask<IncidentInput, IncidentState, IncidentResult>({
		name: "sentry.incident",
		version: 1,
		initial: () => ({ phase: "gather" }),

		// ---- 执行建议（M3-T6：系统侧审批 + 执行） ----
		//
		// 模型只给建议，副作用由这里产生。流程与审批门（工具侧）完全对称：
		//   校验建议 → 记录目标身份 → 发卡片(memo 去重) → 停靠 → 读信号 → 身份比对 → 执行
		// 复用了同一个 ApprovalDecision 信号与同一个审批键（操作要素摘要），
		// 所以人在同一个通道里批准"模型的建议"和"模型的工具调用"，心智一致。
		//
		// 为什么放在任务阶段里而不是让模型调工具？——见 diagnosis.ts 顶部说明：
		// flash 拒绝调用高危工具，且"建议-执行分离"的审计链更清晰（建议→批准→执行）。

		phases: {
			// ---- 收集现场 ----
			// 重新采集一拍而不是复用告警时的快照：告警到分诊之间现场可能变了，
			// 诊断要基于"现在的现场"。（只读操作，阶段重跑无害）
			gather: async (task, runtime, context) => {
				const input = task.input;
				const snapshot = await getMetrics().snapshot();
				const evidence = collectEvidence(input, snapshot);
				console.log(
					`[incident ${input.incidentId}] 收集证据: 磁盘 ${evidence.diskUsedPct ?? "-"}% ` +
						`相关进程 ${evidence.relatedProcesses.length} 个 / 整机 ${evidence.totalProcesses} 个`,
				);
				await runtime.commit(
					() => ({ status: "running", checkpoint: { phase: "analyze", evidence, childId: null } }),
					context,
				);
			},

			// ---- 分析（M2-T3：诊断子代理） ----
			//
			// 本阶段是"重入式"的：同一个 analyze 阶段会被执行两次以上——
			//   第 1 次：没有信号 → 建子会话 + 提问 → commit 成 sleeping（停靠）→ 阶段结束
			//   第 2 次（被信号或超时唤醒后）：有信号 → 读结果 → commit 到 propose
			// 阶段崩溃也会从头顶重跑，所以三步都必须幂等：
			//   · 子会话：childId 存 checkpoint + scanConversations 兜底
			//   · 提问：requestId = "diag:<taskId>" 保证 exactly-once
			//   · 结果：readSignal 读的是已提交状态，重跑读到的还是同一份
			//
			// 为什么用停靠而不是 `await submission.wait()`？——等待必须能在进程死亡后存活。
			// await 要求进程活着等；停靠把等待写成数据库里的一行（sleeping + signals），
			// 进程可以死、机器可以重启，信号一到或超时到就继续。
			analyze: async (task, runtime, context) => {
				const input = task.input;
				const { evidence, childId } = task.state.checkpoint;
				const key = "answered";

				// ① 信号已到？（首次进入时为 undefined）
				const wake = await runtime.readSignal(SubmissionSettled, key, context);
				if (wake !== undefined) {
					const { report, source } = await resolveReport(wake, task.input, evidence, childId, runtime, context);
					console.log(`[incident ${input.incidentId}] 诊断结论（${source}）: ${report.summary}`);
					await runtime.commit(
						() => ({ status: "running", checkpoint: { phase: "propose", evidence, childId, report } }),
						context,
					);
					return;
				}

				// ② 确保诊断子会话存在（同一任务只建一个）
				let child = childId;
				if (child === null) {
					// runtime.commit() 返回 void（不是回调的返回值），所以子会话 ID 只能经闭包带出，
					// 同时把 childId 写进 checkpoint —— 崩溃重跑时第 ② 步会被跳过。
					let created: number | null = null;
					await runtime.commit(async (tx) => {
						const existing = (await tx.scanConversations({ ownerTaskId: runtime.taskId }, 1)).items[0];
						const conversation =
							existing ?? (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } }));
						// 子会话的 agent：便宜模型 + 独立指令 + 回合上限（防止自说自话烧钱）。
						// 工具集留给 M2-T4（只读的 read_metrics/read_logs/ps）——那时模型才能主动查。
						await configure(tx, conversation.id, {
							model: diagnosticModel,
							// 只读工具：让子代理能自己翻日志/看进程，而不是只吃提示词里的证据
							tools: [...diagnosticTools],
							maxTurns,
							instructions: DIAGNOSTIC_INSTRUCTIONS,
						});
						created = conversation.id;
						return { status: "running", checkpoint: { phase: "analyze", evidence, childId: conversation.id } };
					}, context);
					child = created;
					if (child === null) throw new Error("创建诊断子会话失败");
				}

				// ③ 提问（notify 让子会话落定时把结果作为信号投递回本任务）
				const handle = await runtime.conversation(child as never, context);
				if (handle === undefined) throw new Error(`诊断子会话 ${child} 不存在`);
				await handle.submit(
					{
						type: "input",
						content: buildDiagnosisPrompt(input, evidence),
						notify: { taskId: runtime.taskId, key },
						requestId: `diag:${runtime.taskId}`,
					},
					context,
				);

				// ④ 停靠：本阶段到此结束，不占用任何进程
				await runtime.commit(
					() => ({
						status: "sleeping",
						signals: [SubmissionSettled.key(key)],
						until: runtime.now() + timeoutMs,
						checkpoint: { phase: "analyze", evidence, childId: child },
					}),
					context,
				);
			},

			// ---- 提案与结单 ----
			// 台账 open → reported 与报告条目在同一次原子提交里：
			// 台账说"已报告"时，对话里必定有这份报告。
			propose: async (task, runtime, context) => {
				const { report } = task.state.checkpoint;
				const input = task.input;
				const log = new DeferredLog();
				/** 只有真正发生 open→reported 迁移时才通知：重跑时状态已是 reported，不会重复推送 */
				let transitioned = false;

				await runtime.commit(
					async (tx) => {
						log.reset(); // 回调可能重跑；真正打印在 commit 成功之后
						const ledger = await tx.doc(Ledger, runtime.conversationId);
						const incident = getIncident(ledger, input.incidentId);

						// 报告条目总是写：即使单据期间被人工关闭，诊断结果仍有价值（可能关早了），
						// 存档在会话里可回查。
						await tx.appendEntry(runtime.conversationId, {
							kind: "sentry.report",
							data: {
								incidentId: input.incidentId,
								fingerprint: input.fingerprint,
								severity: input.severity,
								summary: report.summary,
								evidence: report.evidence,
								suggestion: report.suggestion,
								confidence: report.confidence,
								escalation: report.escalation,
								detectedAt: input.detectedAt,
							},
						});

						// 台账只在单据仍为 open 时推进到 reported；否则保持人工处置后的状态不动。
						transitioned = false;
						if (incident.status === "open") {
							transitionIncident(ledger, input.incidentId, "reported", {
								reportSummary: report.summary,
								escalation: report.escalation,
								at: runtime.now(),
							});
							transitioned = true;
							log.add(`[incident ${input.incidentId}] 📄 报告已提交，台账 open → reported`);
						} else {
							log.add(
								`[incident ${input.incidentId}] 📄 报告已存档（单据当前 ${incident.status}，台账状态不再变更）`,
							);
						}

						// 有处置建议 → 继续走 apply（审批 + 执行）；没有 → 到此结束。
						// 已 closed/dismissed 的单不能再执行：自动结案可能发生在诊断期间，
						// 此时报告仍要存档（审计价值），但处置必须作废。
						const actionable = incident.status === "open" || incident.status === "reported";
						if (report.proposal !== null && !actionable) {
							log.add(
								`[incident ${input.incidentId}] 🛑 单据已是 ${incident.status}，跳过处置建议（报告仅存档）`,
							);
						}
						if (report.proposal !== null && actionable) {
							// 审批键不在 propose 里算：clean_disk 需要先扫描文件系统生成清单，
							// 键要绑定清单摘要（见 apply 阶段）。propose 只负责状态迁移与报告存档。
							log.add(
								`[incident ${input.incidentId}] 🛠 建议 ${report.proposal.tool}(${report.proposal.target})，进入审批`,
							);
							return {
								status: "running",
								checkpoint: {
									phase: "apply",
									evidence: task.state.checkpoint.evidence,
									childId: task.state.checkpoint.childId,
									report,
									proposal: report.proposal,
									clean: null,
									restart: null,
								},
							};
						}

						return {
							status: "terminal",
							outcome: { status: "completed", result: { incidentId: input.incidentId, report } },
						};
					},
					context,
				);

				log.flush();
				if (transitioned) {
					// 中/高优先级升级用独立 kind：运维可以只订阅 escalation，不订阅所有 report。
					// low 仍走普通报告（只进台账/可选通知），避免“什么都升级”造成告警疲劳。
					const escalation = report.escalation;
					const highPriority = escalation !== null && escalation.urgency !== "low";
					const body = formatReportBody({
						summary: report.summary,
						evidence: report.evidence,
						suggestion: report.suggestion,
						confidence: report.confidence,
						escalation,
					});
					await safeNotify(
						notifier,
						highPriority
							? {
									kind: "escalation",
									incidentId: input.incidentId,
									fingerprint: input.fingerprint,
									severity: input.severity,
									title: `需要人工处理（${escalation.urgency}）：${clip(report.summary, 80)}`,
									body,
								}
							: {
									kind: "report",
									incidentId: input.incidentId,
									fingerprint: input.fingerprint,
									severity: input.severity,
									title: clip(report.summary, 80),
									body,
								},
					);
				}
			},

			// ---- 执行建议（M3-T6） ----
			// 模型只给建议，副作用由这里产生。流程与审批门（工具侧）完全对称：
			//   校验建议 → 记录目标身份 → 发卡片(memo 去重) → 停靠 → 读信号 → 身份比对 → 执行
			// 复用同一个 ApprovalDecision 信号与同一个审批键，所以人在同一通道里批准
			// "模型的建议"和"模型的工具调用"，心智一致。
			apply: async (task, runtime, context) => {
				const { report, proposal, clean: storedClean, restart: storedRestart } = task.state.checkpoint;
				const input = task.input;
				const log = new DeferredLog();
				// kill 的键可以立刻算出；clean/restart 在生成/取回计划后用摘要覆盖。
				let key =
					proposal.tool === "kill_pid"
						? approvalKey("kill_pid", { pid: Number(proposal.target) }) ?? ""
						: proposal.tool === "clean_disk"
							? approvalKey("clean_disk", { dir: proposal.target }) ?? ""
							: "";

				/** 收尾：把动作结果写进台账并结束任务（状态推进与动作记录在同一提交里） */
				const finish = async (ok: boolean, detail: string, status: string, needsHuman = false): Promise<void> => {
					await runtime.commit(
						async (tx) => {
							log.reset();
							const ledger = await tx.doc(Ledger, runtime.conversationId);
							const incident = getIncident(ledger, input.incidentId);
							const action: LedgerAction = {
								tool: `${proposal.tool}(${proposal.target})`,
								digest: key,
								at: runtime.now(),
								result: `${status}: ${detail}`,
								approvedBy: null,
							};
							// 只有"真的执行了（applied）+ 单据仍为 reported"才推进到 applied；
							// dry-run / 失败只留动作记录。否则默认配置（dryRun=true）会把每张单
							// 都标成 applied，MTTR 与"是否处置过"全部失真。
							const didApply = ok && status === "applied";
							const actionFailed = status === "failed";
							if (didApply && incident.status === "reported") {
								transitionIncident(ledger, input.incidentId, "applied", {
									action,
									at: runtime.now(),
									lastActionAt: runtime.now(),
									// 动作是否"真的解决问题"要等现场收敛；到点仍命中 → unresolved。
									verifyAt: runtime.now() + verificationMs,
								});
								log.add(
									`[incident ${input.incidentId}] ✅ 已执行 → applied（${Math.round(verificationMs / 1000)}s 后验证）: ${detail}`,
								);
							} else if (actionFailed && incident.status === "reported") {
								// 真实执行失败：不是"已处置"，直接进入 unresolved，等人工 retry/驳回。
								transitionIncident(ledger, input.incidentId, "unresolved", {
									action,
									at: runtime.now(),
									lastActionAt: runtime.now(),
									unresolvedAt: runtime.now(),
								});
								log.add(`[incident ${input.incidentId}] ❌ 动作执行失败 → unresolved: ${detail}`);
							} else {
								recordAction(ledger, input.incidentId, action);
								log.add(`[incident ${input.incidentId}] ⚠ 动作未生效（${status}）: ${detail}`);
							}
							return {
								status: "terminal",
								outcome: {
									status: "completed",
									result: { incidentId: input.incidentId, report, action: { status, detail } },
								},
							};
						},
						context,
					);
					log.flush();
					if (needsHuman || status === "failed") {
						// 动作执行失败：已经尝试过，但结果需要人接手。
						// 只写台账的话 7×24 场景没人会主动翻；这里发 escalation 补上闭环。
						await safeNotify(notifier, {
							kind: "escalation",
							incidentId: input.incidentId,
							fingerprint: input.fingerprint,
							severity: input.severity,
							title: `动作失败，需要人工处理：${proposal.tool}`,
							body: [
								`目标: ${proposal.target}`,
								`结果: ${detail}`,
								`诊断: ${report.summary}`,
								"",
								`建议人工: 检查服务日志 / 进程状态后再决定是否重启。`,
							].join("\n"),
						});
					}
				};

				// ① 单据还活着吗？自动结案（或人 dismiss）可能发生在 analyze 停靠期间。
				// 已关闭/已驳回的单据不得再执行处置——即使模型已经给出了建议。
				const ledger = await runtime.snapshot(Ledger, runtime.conversationId, context);
				const current = ledger?.incidents.find((incident) => incident.id === input.incidentId);
				if (current !== undefined && (current.status === "closed" || current.status === "dismissed")) {
					await finish(
						false,
						`单据已${current.status === "closed" ? "关闭" : "被人驳回"}，跳过执行`,
						"cancelled",
					);
					return;
				}

					// ② 前置检查：白名单 + 目标存在性。不合法就记账结束，不发卡片（不该打扰人）
					const check = executor.precheck(proposal.tool, proposal.target);
					if (!check.ok) {
						await finish(false, `建议未通过校验：${check.reason}`, "invalid_proposal");
						return;
					}
					// restart 必须重启“这张单对应的那个服务”，不能拿 A 故障去重启 B 服务。
					if (proposal.tool === "restart_service") {
						const serviceId = input.target.serviceId ?? null;
						if (serviceId === null || serviceId !== proposal.target) {
							await finish(
								false,
								`重启目标 ${proposal.target} 与本次故障的服务 ${serviceId ?? "（无）"} 不一致`,
								"invalid_proposal",
							);
							return;
						}
					}
				// ③ 目标身份 + clean_disk 清单
				// clean_disk 的审批单位是"这一组文件"：清单在首次进入 apply 时生成并锁进
				// checkpoint，审批键绑定清单摘要。唤醒后复用同一份清单（不重扫），
				// 执行前再逐个重核文件身份；集合变了就要重新审批。
				// `?? null`：兼容升级前已停靠的任务（旧 checkpoint 没有 clean 字段）
				let cleanPlan: CleanPlan | null = storedClean ?? null;
				let restartPlan: RestartPlan | null = storedRestart ?? null;
				let identity: string | null;
				let subject: string;
				const bodyLines = [`结论：${clip(report.summary, 100)}`, `理由：${clip(proposal.reason, 120)}`];

				if (proposal.tool === "restart_service") {
					if (executor.planRestart === undefined) {
						await finish(false, "执行器不支持重启计划（restart_service 需要 planRestart）", "invalid_proposal");
						return;
					}
					if (restartPlan === null) {
						const planned = await executor.planRestart(proposal.target, {
							// 冷却/次数从台账已有动作推导；不需要额外的服务状态文档。
							incidents: ledger?.incidents ?? [],
							now: runtime.now(),
							incidentId: input.incidentId,
						});
						if (!planned.ok) {
							// 服务仍在运行、正常退出、冷却期内、超过尝试次数都走这里：
							// 不发审批卡片，只记账——不该让为“不需重启”打扰人。
							await finish(false, `无法生成重启计划：${planned.reason}`, "restart_blocked");
							return;
						}
						restartPlan = planned.plan;
					}
					const recipeKey = approvalKey("restart_service", {
						serviceId: restartPlan.serviceId,
						recipeDigest: restartPlan.recipeDigest,
					});
					if (recipeKey === null) {
						await finish(false, "重启计划无法形成审批主体", "invalid_proposal");
						return;
					}
					key = recipeKey;
					identity = restartIdentity(restartPlan);
					subject = `service ${restartPlan.serviceId}（unit ${restartPlan.unit}）`;
					bodyLines.push(
						`当前状态：${restartPlan.state} / ${restartPlan.subState || "-"} / Result=${restartPlan.result || "-"}`,
						`执行：systemctl ${restartPlan.scope === "user" ? "--user " : ""}restart ${restartPlan.unit}`,
					);
				} else if (proposal.tool === "clean_disk") {
					if (executor.planClean === undefined) {
						await finish(false, "执行器不支持生成清理清单（clean_disk 需要 planClean）", "invalid_proposal");
						return;
					}
					if (cleanPlan === null) {
						const planned = await executor.planClean(proposal.target);
						if (!planned.ok) {
							await finish(false, `无法生成清理清单：${planned.reason}`, "invalid_proposal");
							return;
						}
						cleanPlan = planned.plan;
						if (cleanPlan.files.length === 0) {
							await finish(
								false,
								"没有符合条件的文件可清理（可能都太新、被 keepNewest 保护或已被清理）",
								"nothing_to_clean",
							);
							return;
						}
					}
					const manifestKey = approvalKey("clean_disk", {
						dir: cleanPlan.requested,
						manifestDigest: cleanPlan.digest,
					});
					if (manifestKey === null) {
						await finish(false, "清理清单无法形成审批主体", "invalid_proposal");
						return;
					}
					key = manifestKey;
					identity = `manifest:${cleanPlan.digest}`;
					subject = `${cleanPlan.requested}：${cleanPlan.files.length} 个文件 / ${formatBytes(cleanPlan.totalBytes)}`;
					bodyLines.push(
						`清单：${manifestSummary(cleanPlan, 5)}`,
						`隔离区：${cleanPlan.quarantineDir}（完整清单见审批页）`,
					);
				} else {
					identity = executor.describeTarget("kill_pid", proposal.target);
					subject = `kill_pid(${proposal.target})`;
				}
				if (identity === null) {
					await finish(false, "无法确认目标身份（可能已退出）", "target_missing");
					return;
				}
				if (key === "") {
					await finish(false, "建议的动作参数无效，无法形成审批键", "invalid_proposal");
					return;
				}

				// ④ 审批决策（与工具侧共用 runApprovalFlow：读信号→身份比对→发卡片→截止时间）
				const decision = await runApprovalFlow(
					{
						now: () => runtime.now(),
						readSignal: (k) => runtime.readSignal(ApprovalDecision, k, context),
						readMemo: (name) => runtime.memo(name, context),
						writeMemo: (name, value) => runtime.memo(name, value, context),
						notify: async (event) => {
							await safeNotify(notifier, event);
						},
					},
					{
						key,
						tool: proposal.tool,
						// 卡片上的"目标"必须包含具体对象（pid / 目录 + 清单规模），人才能判断批的是哪一个
						subject,
						targetIdentity: identity,
						bodyLines,
						deadlineMs: approvalDeadlineMs,
						taskId: String(runtime.taskId),
						approvalBaseUrl,
						approvalToken,
					},
				);

				// ⑤ 按决策收尾
				if (decision.kind === "proceed") {
					const plan =
						proposal.tool === "clean_disk" ? cleanPlan ?? undefined : proposal.tool === "restart_service" ? restartPlan ?? undefined : undefined;
					const result = await executor.execute(proposal.tool, proposal.target, plan);
					await finish(
						result.ok,
						result.detail,
						result.ok ? (result.applied ? "applied" : "dry_run") : "failed",
						result.needsHuman ?? false,
					);
					return;
				}
				if (decision.kind === "block") {
					await finish(false, decision.reason, decision.status);
					return;
				}
				// 让人在日志里也能看到"卡片已发出、在等谁"，不必去翻飞书/通知记录。
				console.log(
					`[incident ${input.incidentId}] ⏳ 等待人工审批：${proposal.tool} key=${key}，` +
						`截止 ${new Date(decision.until).toISOString()}`,
				);
				// 停靠：等人（不占进程）。唤醒后本阶段重跑，复用 checkpoint 里的清单与键。
				await runtime.commit(
					() => ({
						status: "sleeping",
						signals: [ApprovalDecision.key(key)],
						until: decision.until,
						checkpoint: { ...task.state.checkpoint, clean: cleanPlan, restart: restartPlan },
					}),
					context,
				);
			},
		},

		// 中止：单据留在 open（中止不等于误报），由人工决定关闭或驳回
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});

	const extension = defineExtension({
		name: "sentry-incident",
		tasks: [incidentTask],
	});

	return { task: incidentTask, extension };
}
