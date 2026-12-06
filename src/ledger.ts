// 值班台账（M2-T1）—— 本项目第一个 document。
//
// 为什么是 document 而不是任务 checkpoint？
//   1. 跨任务共享：巡检开单、Incident 任务写报告/执行、将来的 UI 读统计，都要访问它；
//   2. 必须与转录原子提交：台账说"有故障"时，对话里一定找得到对应的诊断——两者同一次 commit，
//      结构上不可能出现"台账有单、对话无记录"的错位；
//   3. 需要被查询与聚合：MTTR、降噪比、拦截率全部从台账统计，禁止事后翻日志。
//
// 三个语义选择：
//   - history: "latest"     —— 台账是追加式记录，不需要时间旅行读旧版本（rewindable 存储成本更高）
//   - fork: "initial"       —— 派生的子会话从空账本开始；账本是"本会话的值班历史"，不该被复制
//   - checkpointWhen: false —— 每次变更都是普通写入，不存完整基底（这些记录本身就是流水）
//
// JSON 类型纪律：字段用 `| null` 而不是 `?`。JsonObject 不接受 undefined，
// 而 null 是明确的"尚未发生"，语义也更精确。

import { defineDoc } from "@earendil-works/pi-durable";
import type { Escalation, EscalationUrgency } from "./escalation.js";
import type { Finding, FindingKind } from "./rules/types.js";

// ---------- 类型 ----------

/**
 * 单据状态机：
 *
 *   open ──report──▶ reported ──apply──▶ applied ──verify──▶ unresolved
 *    │                  │                  │                    │
 *    └──────────────────┴──────────────────┴──dismiss──▶ dismissed
 *                       │                  │                    │
 *                       └──close───────────┴────────────────────┴──▶ closed
 *
 * applied = 动作执行成功；unresolved = 验证窗口后故障仍在（处置无效）。
 * unresolved 不是终态：人可 POST /retry 关掉它，下一拍重新开单；也可 dismiss。
 * 终态 closed / dismissed 不可回退（防止"已关闭的单又被改活"）。
 */
export type IncidentStatus = "open" | "reported" | "applied" | "unresolved" | "closed" | "dismissed";

/** 允许的状态迁移表。空的数组 = 终态。 */
export const INCIDENT_TRANSITIONS: Readonly<Record<IncidentStatus, readonly IncidentStatus[]>> = {
	open: ["reported", "applied", "unresolved", "closed", "dismissed"],
	reported: ["applied", "unresolved", "closed", "dismissed"],
	applied: ["unresolved", "closed", "dismissed"],
	// unresolved 仍占用"进行中"以避免自动重复危险动作；人可 retry（转 closed）或 dismiss。
	unresolved: ["closed", "dismissed"],
	closed: [],
	dismissed: [],
};

/** 一次被批准并执行的动作（M3 填充；现在只有结构）。 */
export type LedgerAction = {
	tool: string;
	/** 审批绑定的参数摘要（sha256），与 M3 的审批门用同一个值 */
	digest: string;
	at: number;
	result: string;
	approvedBy: string | null;
};

/**
 * 指纹抑制记录（M4 生命周期）。
 *
 * 人 dismiss 一张单时写入：同一 fingerprint 在 `until` 之前不再开单。
 * release 不是删除记录，而是把 `releasedAt` 置为释放时刻——保留审计，同时让
 * `activeSuppression()` 立刻失效。释放后若故障仍在，下一拍巡检会开新单。
 */
export type SuppressionRecord = {
	fingerprint: string;
	/** 产生这条抑制的 dismissed 单据号（release 按它定位） */
	incidentId: string;
	/** 有效截止时刻（epoch ms）；`until <= now` 即自然过期 */
	until: number;
	at: number;
	reason: string | null;
	/** 人工释放时刻；null = 仍在抑制期内（或已自然过期但未释放） */
	releasedAt: number | null;
};

export type IncidentRecord = {
	/** 单据号 `inc-<n>`，台账内唯一且稳定（记录不删除，所以序号可复用为标识） */
	id: string;
	/** 问题身份证：与聚合器、审批摘要共用同一个值 */
	fingerprint: string;
	kind: FindingKind;
	severity: 1 | 2 | 3;
	/** 首次升级时的那条命中描述 */
	detail: string;
	/** 首次升级时刻（来自 metrics.at，不是机器当前时间） */
	openedAt: number;
	/** 最近一次仍在命中的时刻 */
	lastSeenAt: number;
	/** 升级次数：故障消失后复发会再升一次，台账据此判断"反复发作" */
	hits: number;
	status: IncidentStatus;
	/** 诊断报告摘要（M2-T2 的诊断子代理产出） */
	reportSummary: string | null;
	/** 报告产出的时刻：检测→报告时延的终点（M2 的核心量化口径） */
	reportedAt: number | null;
	actions: LedgerAction[];
	closedAt: number | null;
	/** 结案原因：recovered = 系统观测到恢复；manual = 停服维护工具人工关闭；null = 未知 */
	closeReason: "recovered" | "manual" | null;
	/** 人工驳回时刻（server /dismiss 写入） */
	dismissedAt: number | null;
	/** 驳回理由（人写的，帮助后续调阈值） */
	dismissReason: string | null;
	/** 人工升级时刻；null = 本次诊断没有要求人工处理 */
	escalatedAt: number | null;
	/** 升级紧迫度；null = 未升级 */
	escalationUrgency: EscalationUrgency | null;
	/** 人具体要做什么（模型填表产出） */
	humanAction: string | null;
	/** 最近一次真实动作的执行时刻 */
	lastActionAt: number | null;
	/** 动作执行后等待验证的时刻；null = 没有待验证动作 */
	verifyAt: number | null;
	/** 处置验证失败、转为 unresolved 的时刻 */
	unresolvedAt: number | null;
	/** systemd_failed 单据对应的 unit（用于观测性判断；其它 kind 为 null） */
	unit: string | null;
	/** log_error 单据对应的日志源（用于观测性判断；其它 kind 为 null） */
	logSource: string | null;
};

/**
 * 为什么用 type 而不是 interface？——这两个类型要满足 pi-durable 的 `JsonObject` 约束
 * （文档值必须是 JSON 兼容），而 TS 只有对【类型别名】做隐式索引签名推断：
 *   type Foo = { a: string }   → 可赋给 Record<string, JsonValue>  ✓
 *   interface Foo { a: string } → 缺少 index signature，报错      ✗
 * 这是进文档的类型的硬性建模约束。
 */
export type LedgerState = {
	incidents: IncidentRecord[];
	/** 指纹抑制窗口（dismiss 产生、release 解除、到期自然失效） */
	suppressions: SuppressionRecord[];
};

/** 空台账（文档 initial() 与单测共用）。 */
export function emptyState(): LedgerState {
	return { incidents: [], suppressions: [] };
}

/**
 * 只关心单据数组的最小形状。
 * 单据操作（开单/迁移/计数）不需要 suppressions，因此接受局部对象，
 * 单测可以只构造 `{ incidents: [...] }`。抑制相关的函数才要求完整 LedgerState。
 */
export type IncidentStore = { incidents: IncidentRecord[] };

// ---------- 文档定义 ----------

/** 台账文档 token 类型（tx.doc / harness.snapshot 的入参）。 */
export type LedgerToken = typeof Ledger;

export const Ledger = defineDoc<LedgerState>({
	kind: "sentry.ledger",
	// v2（M4 生命周期）：incidents 增加 closeReason/dismissedAt/dismissReason，新增 suppressions。
	// v3（M5）：incidents 增加 escalatedAt/escalationUrgency/humanAction（report_only）。
	// v4：incidents 增加 lastActionAt/verifyAt/unresolvedAt（处置后验证）。
	// 旧库在读取时由 migrate 逐级补齐字段——pi-durable 在 materialize 时应用迁移，
	// 下一次写入即以当前版本落盘。注意迁移不可逆：新库不要再用旧版代码打开。
	version: 4,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => emptyState(),
	migrate: (value, fromVersion): LedgerState => {
		if (fromVersion >= 4) return value as unknown as LedgerState;
		const old = value as { incidents?: unknown; suppressions?: unknown };
		const incidents = Array.isArray(old.incidents) ? old.incidents : [];
		const migrated: IncidentRecord[] = incidents.map((raw) => {
			const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
			// 默认值在前、旧值在后：已存在的字段（包括未来版本里可能出现的同名字段）优先
			const v2Defaults =
				fromVersion < 2 ? { closeReason: null, dismissedAt: null, dismissReason: null } : {};
			return {
					...v2Defaults,
					escalatedAt: null,
					escalationUrgency: null,
					humanAction: null,
					lastActionAt: null,
					verifyAt: null,
					unresolvedAt: null,
					unit: null,
					logSource: null,
					...record,
				} as unknown as IncidentRecord;
		});
		// v1 没有 suppressions；v2 已有，必须保留（否则升级会丢掉人工驳回窗口）。
		const suppressions = fromVersion >= 2 && Array.isArray(old.suppressions) ? old.suppressions : [];
		return { incidents: migrated, suppressions: suppressions as LedgerState["suppressions"] };
	},
	// 必填策略：false = 每次变更作为普通写入（流水记录不需要完整基底快照）
	checkpointWhen: () => false,
});

// ---------- 错误 ----------

export class LedgerTransitionError extends Error {
	constructor(
		readonly incidentId: string,
		readonly from: IncidentStatus,
		readonly to: IncidentStatus,
	) {
		super(`非法状态迁移：${incidentId} 不能从 ${from} 变为 ${to}（${from} 是终态或不允许该去向）`);
		this.name = "LedgerTransitionError";
	}
}

export class LedgerNotFoundError extends Error {
	constructor(readonly incidentId: string) {
		super(`台账中没有单据 ${incidentId}`);
		this.name = "LedgerNotFoundError";
	}
}

// ---------- 纯函数（全部就地修改 Draft；便于单测，无需框架） ----------

export function canTransition(from: IncidentStatus, to: IncidentStatus): boolean {
	return INCIDENT_TRANSITIONS[from].includes(to);
}

/** 进行中的单据（open/reported/applied）：用于去重，避免同一问题反复开单。 */
export function findActiveIncident(ledger: IncidentStore, fingerprint: string): IncidentRecord | null {
	return ledger.incidents.find((i) => i.fingerprint === fingerprint && i.status !== "closed" && i.status !== "dismissed") ?? null;
}

export function getIncident(ledger: IncidentStore, id: string): IncidentRecord {
	const found = ledger.incidents.find((i) => i.id === id);
	if (found === undefined) throw new LedgerNotFoundError(id);
	return found;
}

export interface OpenIncidentInput {
	finding: Finding;
	openedAt: number;
}

/** 开新单（就地追加）。调用方负责先去重（findActiveIncident）。 */
export function openIncident(ledger: IncidentStore, input: OpenIncidentInput): IncidentRecord {
	const { finding, openedAt } = input;
	const record: IncidentRecord = {
		id: `inc-${ledger.incidents.length + 1}`,
		fingerprint: finding.fingerprint,
		kind: finding.kind,
		severity: finding.severity,
		detail: finding.detail,
		openedAt,
		lastSeenAt: openedAt,
		hits: 1,
		status: "open",
		reportSummary: null,
		reportedAt: null,
		actions: [],
		closedAt: null,
		closeReason: null,
		dismissedAt: null,
		dismissReason: null,
		escalatedAt: null,
		escalationUrgency: null,
		humanAction: null,
		lastActionAt: null,
		verifyAt: null,
		unresolvedAt: null,
		unit: finding.target?.unit ?? null,
		logSource: finding.target?.logSource ?? null,
	};
	ledger.incidents.push(record);
	return record;
}

/**
 * 记录一次动作尝试但不改变单据状态（M3-T6）。
 * 用于"建议被拒/执行失败/目标身份变化"这类事件——它们不推进状态机，
 * 但必须留痕（审计链：建议 → 批准/拒绝 → 执行结果）。
 */
export function recordAction(ledger: IncidentStore, id: string, action: LedgerAction): IncidentRecord {
	const incident = getIncident(ledger, id);
	incident.actions.push(action);
	return incident;
}

/** 已存在单据再次被聚合器升级（故障复发）：只累加计数，不改状态。 */
export function recordHit(ledger: IncidentStore, id: string, at: number): IncidentRecord {
	const incident = getIncident(ledger, id);
	incident.hits += 1;
	incident.lastSeenAt = at;
	return incident;
}

/**
 * 标记"本拍仍观测到该故障"：只推进 lastSeenAt，不改 hits、不改状态。
 *
 * 为什么单独需要它？——聚合器的 escalated 一旦置位就不再产生 escalation，
 * 若只在 recordHit 时更新 lastSeenAt，持续故障的 lastSeenAt 会停在开单时刻，
 * 自动结案会把正在发生的故障误关。所以 judge 每拍都要 touch 一次。
 * hits 仍保持"升级轮次"语义（recurrent = hits > 1 依赖它），不能在这里累加。
 */
export function touchSeen(ledger: IncidentStore, id: string, at: number): IncidentRecord {
	const incident = getIncident(ledger, id);
	if (at > incident.lastSeenAt) incident.lastSeenAt = at;
	return incident;
}

// ---------- 指纹抑制（dismiss 产生 / release 解除） ----------

/** 当前仍生效的抑制（同指纹多条时取最新创建的一条）；null = 未抑制。 */
export function activeSuppression(ledger: LedgerState, fingerprint: string, now: number): SuppressionRecord | null {
	let best: SuppressionRecord | null = null;
	for (const record of ledger.suppressions) {
		if (record.fingerprint !== fingerprint) continue;
		if (record.releasedAt !== null) continue;
		if (record.until <= now) continue;
		if (best === null || record.at >= best.at) best = record;
	}
	return best;
}

export interface AddSuppressionInput {
	fingerprint: string;
	incidentId: string;
	until: number;
	at: number;
	reason: string | null;
}

/** 写入一条抑制记录（就地追加）。 */
export function addSuppression(ledger: LedgerState, input: AddSuppressionInput): SuppressionRecord {
	const record: SuppressionRecord = { ...input, releasedAt: null };
	ledger.suppressions.push(record);
	return record;
}

/**
 * 释放某张 dismissed 单产生的抑制（就地修改）。
 * 返回被释放的条数；已释放/不存在的记录跳过（幂等）。
 */
export function releaseSuppressions(ledger: LedgerState, incidentId: string, at: number): number {
	let released = 0;
	for (const record of ledger.suppressions) {
		if (record.incidentId !== incidentId) continue;
		if (record.releasedAt !== null) continue;
		record.releasedAt = at;
		released += 1;
	}
	return released;
}

export interface TransitionPatch {
	reportSummary?: string;
	action?: LedgerAction;
	/** 迁移时刻（默认 Date.now()）；显式传入便于用 Harness 时钟或 metrics.at 保持时间口径一致 */
	at?: number;
	closedAt?: number;
	/** 仅 closed 生效：结案原因 */
	closeReason?: "recovered" | "manual";
	/** 仅 dismissed 生效：驳回时刻（缺省用 at 或 Date.now()） */
	dismissedAt?: number;
	/** 仅 dismissed 生效：驳回理由 */
	dismissReason?: string | null;
	/** 仅 reported 生效：诊断要求人工处理时的升级信息 */
	escalation?: Escalation | null;
	/** 动作执行时刻（applied / unresolved） */
	lastActionAt?: number;
	/** 动作后验证时刻（applied） */
	verifyAt?: number | null;
	/** 转为 unresolved 的时刻 */
	unresolvedAt?: number;
}

/**
 * 状态迁移（就地修改）。非法迁移抛 LedgerTransitionError ——
 * 在 commit 回调里抛出会让整个提交回滚，所以"非法迁移"不会留下半截状态。
 */
export function transitionIncident(
	ledger: IncidentStore,
	id: string,
	to: IncidentStatus,
	patch?: TransitionPatch,
): IncidentRecord {
	const incident = getIncident(ledger, id);
	if (!canTransition(incident.status, to)) {
		throw new LedgerTransitionError(id, incident.status, to);
	}
	incident.status = to;
	if (to === "reported") incident.reportedAt = patch?.at ?? Date.now();
	if (patch?.reportSummary !== undefined) incident.reportSummary = patch.reportSummary;
	if (patch?.escalation !== undefined && patch.escalation !== null) {
		incident.escalatedAt = patch.at ?? Date.now();
		incident.escalationUrgency = patch.escalation.urgency;
		incident.humanAction = patch.escalation.humanAction;
	}
	if (patch?.lastActionAt !== undefined) incident.lastActionAt = patch.lastActionAt;
	if (patch?.verifyAt !== undefined) incident.verifyAt = patch.verifyAt;
	if (patch?.action !== undefined) incident.actions.push(patch.action);
	if (to === "unresolved") {
		incident.unresolvedAt = patch?.unresolvedAt ?? patch?.at ?? Date.now();
		// 已经落在 unresolved，不再保留待验证时间，避免重复触发。
		incident.verifyAt = null;
	}
	if (to === "closed") {
		incident.closedAt = patch?.closedAt ?? incident.lastSeenAt;
		if (patch?.closeReason !== undefined) incident.closeReason = patch.closeReason;
	}
	if (to === "dismissed") {
		incident.dismissedAt = patch?.dismissedAt ?? patch?.at ?? Date.now();
		if (patch?.dismissReason !== undefined) incident.dismissReason = patch.dismissReason;
	}
	return incident;
}

// ---------- 统计（量化指标的数据源） ----------

export interface LedgerSummary {
	total: number;
	open: number;
	reported: number;
	applied: number;
	unresolved: number;
	closed: number;
	dismissed: number;
	/** 已关闭单据的平均处置时长（毫秒）；无已关闭单据时为 null（M3 有处置动作后才会有值） */
	avgMttrMs: number | null;
	/** 已报告单据的平均「检测→报告」时延（毫秒）；M2 的核心量化指标 */
	avgTimeToReportMs: number | null;
	/** 反复发作的单据数（hits > 1） */
	recurrent: number;
	/** 当前仍在生效的指纹抑制数 */
	activeSuppressions: number;
}

export function summarize(ledger: LedgerState, now: number = Date.now()): LedgerSummary {
	const byStatus: Record<IncidentStatus, number> = {
		open: 0,
		reported: 0,
		applied: 0,
		unresolved: 0,
		closed: 0,
		dismissed: 0,
	};
	let mttrSum = 0;
	let mttrCount = 0;
	let ttrSum = 0;
	let ttrCount = 0;
	let recurrent = 0;
	for (const incident of ledger.incidents) {
		byStatus[incident.status] += 1;
		if (incident.hits > 1) recurrent += 1;
		if (incident.status === "closed" && typeof incident.closedAt === "number") {
			mttrSum += incident.closedAt - incident.openedAt;
			mttrCount += 1;
		}
		// typeof 检查而非 !== null：兼容早期版本写入的、尚无该字段的记录（undefined）
		if (typeof incident.reportedAt === "number" && typeof incident.openedAt === "number") {
			ttrSum += incident.reportedAt - incident.openedAt;
			ttrCount += 1;
		}
	}
	let activeSuppressions = 0;
	for (const record of ledger.suppressions) {
		if (record.releasedAt === null && record.until > now) activeSuppressions += 1;
	}

	return {
		total: ledger.incidents.length,
		...byStatus,
		avgMttrMs: mttrCount === 0 ? null : Math.round(mttrSum / mttrCount),
		avgTimeToReportMs: ttrCount === 0 ? null : Math.round(ttrSum / ttrCount),
		recurrent,
		activeSuppressions,
	};
}
