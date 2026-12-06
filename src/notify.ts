// 通知投递（M2-T5）。
//
// 设计原则：**通知是"尽力而为"的旁路，绝不能影响主流程**。
//   - 没配 webhook → 只记本地日志（开发/演示环境的正常状态）
//   - 网络失败 → 重试一次，仍失败就记日志降级，任务照常继续
//   - 幂等由调用方保证：只在台账状态真正迁移的那一次提交后调用
//
// 为什么不做成"必须成功才算完成"？——值班服务的核心职责是检测与诊断，
// 通知渠道（IM、邮件）本身是易失败的外部依赖，让它阻塞分诊是本末倒置。

import { clip } from "./notify-format.js";

export type NotifyKind = "alert" | "report" | "resolved" | "approval" | "escalation" | "system";

export interface NotifyEvent {
	kind: NotifyKind;
	incidentId: string;
	fingerprint: string;
	severity: number;
	/** 一行标题（卡片首行） */
	title: string;
	/** 正文（多行） */
	body: string;
}

export interface NotifyResult {
	delivered: boolean;
	/** 失败或跳过的人类可读原因 */
	note: string;
}

export interface Notifier {
	send(event: NotifyEvent): Promise<NotifyResult>;
}

export interface WebhookNotifierOptions {
	url: string;
	/** 单次请求超时（毫秒），默认 5s */
	timeoutMs?: number;
	/** 失败重试次数，默认 1 */
	retries?: number;
	/** 测试注入点 */
	fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * 有些 IM（飞书/企业微信）在业务失败时仍返回 HTTP 200，错误码在 body 里。
 * 例如飞书签名校验失败是 `{"code":19002,"msg":"sign match fail"}`。
 * 只看 HTTP 状态会把"没送达"记成"已送达"，所以这里解析常见的 code/StatusCode 字段。
 */
function providerErrorCode(text: string): number | null {
	const trimmed = text.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const body = JSON.parse(trimmed) as { code?: unknown; StatusCode?: unknown };
		if (typeof body.code === "number") return body.code;
		if (typeof body.StatusCode === "number") return body.StatusCode;
		return null;
	} catch {
		return null;
	}
}

export class WebhookNotifier implements Notifier {
	#url: string;
	#timeoutMs: number;
	#retries: number;
	#fetch: typeof fetch;

	constructor(options: WebhookNotifierOptions) {
		this.#url = options.url;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#retries = options.retries ?? 1;
		this.#fetch = options.fetchImpl ?? fetch;
	}

	async send(event: NotifyEvent): Promise<NotifyResult> {
		const payload = JSON.stringify({
			msg_type: "text",
			content: { text: formatEvent(event) },
			// 结构化字段同时带上，便于自建服务按 incident 归档
			sentry: event,
		});

		let lastError = "";
		for (let attempt = 0; attempt <= this.#retries; attempt++) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
			try {
				const response = await this.#fetch(this.#url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: payload,
					signal: controller.signal,
				});
				if (response.ok) {
					const text = await response.text().catch(() => "");
					const code = providerErrorCode(text);
					if (code === null || code === 0) return { delivered: true, note: `HTTP ${response.status}` };
					// 飞书签名/关键词校验失败等业务错误：HTTP 200 但 code != 0
					lastError = `HTTP ${response.status}，provider code ${code}`;
					continue;
				}
				lastError = `HTTP ${response.status}`;
			} catch (cause) {
				lastError = cause instanceof Error ? cause.message : String(cause);
			} finally {
				clearTimeout(timer);
			}
		}
		return { delivered: false, note: `投递失败（已重试 ${this.#retries} 次）：${lastError}` };
	}
}

/** 未配置 webhook 时使用：只写本地日志，行为与"送达"一致（不阻塞、不报错）。 */
export class LogNotifier implements Notifier {
	async send(event: NotifyEvent): Promise<NotifyResult> {
		console.log(`[notify] ${formatEvent(event)}`);
		return { delivered: false, note: "未配置 webhook，已降级为本地日志" };
	}
}

export interface CreateNotifierOptions {
	webhookUrl: string;
	localFallback: boolean;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	/** 只投递这些 kind；缺省/空数组 = 全部投递 */
	kinds?: readonly NotifyKind[];
}

/** 按 kind 过滤：被过滤的事件视为"已处理"（不告警、不重试），避免刷屏。 */
export class FilteredNotifier implements Notifier {
	#inner: Notifier;
	#kinds: ReadonlySet<NotifyKind>;

	constructor(inner: Notifier, kinds: ReadonlySet<NotifyKind>) {
		this.#inner = inner;
		this.#kinds = kinds;
	}

	async send(event: NotifyEvent): Promise<NotifyResult> {
		if (this.#kinds.has(event.kind)) return await this.#inner.send(event);
		return { delivered: true, note: `按 notify.kinds 过滤（${event.kind}）` };
	}
}

export function createNotifier(options: CreateNotifierOptions): Notifier {
	const base =
		options.webhookUrl.trim() === ""
			? new LogNotifier()
			: new WebhookNotifier({
					url: options.webhookUrl,
					timeoutMs: options.timeoutMs,
					fetchImpl: options.fetchImpl,
				});
	if (options.kinds === undefined || options.kinds.length === 0) return base;
	return new FilteredNotifier(base, new Set(options.kinds));
}

const KIND_LABEL: Record<NotifyKind, string> = {
	alert: "🚨 新告警",
	report: "📄 诊断报告",
	resolved: "✅ 已结案",
	approval: "🛡 需要审批",
	escalation: "🚨 需要人工处理",
	system: "⚠ 系统事件",
};

export function formatEvent(event: NotifyEvent): string {
	const sev = `P${event.severity}`;
	return [`${KIND_LABEL[event.kind]} [${sev}] ${clip(event.title, 100)}`, `单据 ${event.incidentId}`, "", event.body]
		.filter((line, i) => i < 3 || line !== "")
		.join("\n");
}

/**
 * 安全发送：把 Notifier 包一层，保证任何异常都不冒泡到任务阶段。
 * 任务阶段抛异常会让任务 faulted —— 通知失败绝不该有这种后果。
 */
export async function safeNotify(notifier: Notifier, event: NotifyEvent): Promise<NotifyResult> {
	try {
		const result = await notifier.send(event);
		if (!result.delivered) console.warn(`[notify] ${event.incidentId} 未送达：${result.note}`);
		return result;
	} catch (cause) {
		const note = cause instanceof Error ? cause.message : String(cause);
		console.warn(`[notify] ${event.incidentId} 通知异常（已忽略）：${note}`);
		return { delivered: false, note };
	}
}
