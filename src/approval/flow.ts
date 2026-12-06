// 审批流程的单一实现（重构：消除 gate 与 incident.apply 的重复）。
//
// 历史：曾有一个 tools 侧的 beforeTool 钩子（gate.ts）使用同一套逻辑；
// 后因模型改为「只建议、不持有写权限」而删除，本文件成为唯一实现。
// 重构前它与 `tasks/incident.ts` 的 apply 阶段
// 各自实现了同一套七步流程（白名单 → 目标快照 → 发卡片 → 截止时间 → 停靠 →
// 读信号 → 身份比对），代码逐行相似。两份逻辑一旦分叉，就会出现
// "工具调用的审批放行了、但建议执行的审批没放行"这类难以察觉的裂缝。
//
// 重构后：七步只写一次（本文件），两个调用方只提供各自的"副作用适配器"：
//   · gate      → 停靠 = 返回 { sleep }，放行 = return undefined（框架接着调工具）
//   · apply     → 停靠 = commit sleeping，放行 = 自己调执行器
//
// 本文件是纯逻辑：不 import harness、不 import 任何具体任务，只依赖 port 接口。
// 所以可以用假 port 精确测试每条分支（见 test/approval-flow.test.ts）。

import type { JsonValue } from "@earendil-works/chord/json";
import { clip } from "../notify-format.js";
import type { NotifyEvent } from "../notify.js";

/** 审批信号的状态视图（与框架的 SignalState 同形，避免本文件依赖框架类型）。 */
export type ApprovalSignalState = { kind: "value"; value: { allow: boolean } } | { kind: "expired" };

/** 流程需要的全部副作用入口。两个调用方各自实现。 */
export interface ApprovalPort {
	now(): number;
	readSignal(key: string): Promise<ApprovalSignalState | undefined>;
	readMemo<T extends JsonValue>(name: string): Promise<T | undefined>;
	/** first-write-wins：已存在则返回已有的值 */
	writeMemo<T extends JsonValue>(name: string, value: T): Promise<T>;
	notify(event: NotifyEvent): Promise<void>;
}

export interface ApprovalRequest {
	/** 审批键（操作要素摘要：同一目标 → 同一键） */
	key: string;
	/** 审批对象的机器身份快照（如 `pid 4242 | lab | python train.py`），用于防 pid 复用 */
	targetIdentity: string;
	/** 人类可读的目标描述（进卡片标题） */
	subject: string;
	tool: string;
	/** 卡片正文附加行（磁盘读数、诊断摘要等） */
	bodyLines: readonly string[];
	/** 未决有效期 */
	deadlineMs: number;
	/** 发起审批的任务 ID（卡片里的批准地址要用） */
	taskId: string;
	/** 卡片里"批准/拒绝"的地址前缀，例如 http://127.0.0.1:4780 或隧道 HTTPS 地址 */
	approvalBaseUrl?: string;
	/** 可选：把 token 带进链接/表单（浏览器无法设置 Authorization 头） */
	approvalToken?: string;
}

export type ApprovalFlowResult =
	/** 已获批准且目标未变 —— 调用方可以执行/放行 */
	| { kind: "proceed" }
	/** 流程终止（拒绝/超时/身份变化/无法确认目标） */
	| { kind: "block"; reason: string; status: ApprovalBlockStatus }
	/** 需要停靠等待；调用方负责用各自的机制实现停靠，并在截止时间唤醒 */
	| { kind: "park"; until: number };

export type ApprovalBlockStatus = "denied" | "expired" | "target_changed" | "target_missing";

const MEMO_TARGET = (key: string): string => `approval.target.${key}`;
const MEMO_SENT = (key: string): string => `approval.sent.${key}`;
const MEMO_UNTIL = (key: string): string => `approval.until.${key}`;

/**
 * 执行审批流程（七步）。
 *
 * 调用方职责：
 *   1. 在调用前做白名单/目标存在性检查（不合法直接拒绝，不发卡片——那是"不该打扰人"的请求）
 *   2. 处理返回值：proceed → 执行；block → 记录原因；park → 停靠并在唤醒后【重新调用本函数】
 *
 * 重入语义：每次唤醒都从头顶重新执行。所以所有副作用都必须幂等——
 *   memo 的 first-write-wins 保证了"截止时间只算一次""卡片只发一次"。
 */
export async function runApprovalFlow(port: ApprovalPort, request: ApprovalRequest): Promise<ApprovalFlowResult> {
	const { key, targetIdentity, deadlineMs } = request;

	// ① 已有结论？
	const state = await port.readSignal(key);
	if (state !== undefined) {
		if (state.kind === "expired") {
			return { kind: "block", reason: `审批超时（超过 ${Math.round(deadlineMs / 1000)}s 未处理），已拒绝。`, status: "expired" };
		}
		if (!state.value.allow) {
			return { kind: "block", reason: "人工审批结果为拒绝，操作未执行。", status: "denied" };
		}
		// ② 批准了 —— 但批准的是"审批时的那个目标"，执行前必须确认它还是它（防 pid 复用）
		const expected = await port.readMemo<string>(MEMO_TARGET(key));
		if (expected !== undefined && expected !== targetIdentity) {
			return {
				kind: "block",
				reason: `目标身份已变化（审批时 "${expected}"，当前 "${targetIdentity}"）。pid 可能已被系统回收并分配给另一个进程，需要重新发起审批。`,
				status: "target_changed",
			};
		}
		return { kind: "proceed" };
	}

	// ③ 首次进入：记录目标身份（pid 复用比对的基准）
	await port.writeMemo(MEMO_TARGET(key), targetIdentity);

	// ④ 截止时间只算一次（重跑不会重置超时）
	const until = await port.writeMemo(MEMO_UNTIL(key), port.now() + deadlineMs);

	// ⑤ 卡片只发一次（重跑不重复轰炸人）
	const sent = await port.readMemo<boolean>(MEMO_SENT(key));
	if (sent === undefined) {
		await port.writeMemo(MEMO_SENT(key), true);
		// 用 port.now() 计算剩余有效期：until 是绝对时间，直接对它取秒会显示成十几亿秒
		await port.notify(buildCard(request, until, port.now()));
	}

	// ⑥ 停靠（由调用方实现具体机制）
	return { kind: "park", until };
}

/** 审批卡片内容（两个调用方共用同一格式，人看到的卡片始终一致）。 */
export function buildCard(request: ApprovalRequest, until: number, now: number = Date.now()): NotifyEvent {
	const base = request.approvalBaseUrl ?? "";
	// 浏览器点链接无法带 Authorization 头，所以 token 只能放进 URL（飞书群可见，属于共享凭据）。
	const token =
		request.approvalToken === undefined || request.approvalToken === ""
			? ""
			: `?token=${encodeURIComponent(request.approvalToken)}`;
	const reviewUrl = `${base}/review/${request.taskId}/${request.key}${token}`;
	const seconds = Math.max(0, Math.round((until - now) / 1000));
	return {
		// 独立 kind：运维通知可以按 kinds 过滤，只把审批卡片发到飞书
		kind: "approval",
		incidentId: `approval-${request.key}`,
		fingerprint: `${request.tool}:${request.key}`,
		severity: 3,
		title: clip(`${request.tool} · ${request.subject}`, 100),
		body: [
			...request.bodyLines,
			"",
			`审批页：${reviewUrl}`,
			`有效期：${seconds > 0 ? `${seconds} 秒` : `${Math.round(request.deadlineMs / 1000)} 秒`}`,
		].join("\n"),
	};
}
