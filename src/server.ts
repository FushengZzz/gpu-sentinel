// 审批 HTTP 通道（M3-T3）。
//
// 作用：给"人"一个能真正触达的入口。审批卡片里那行 `POST /approve/<taskId>/<key>`
// 从这里变成可点击/可 curl 的端点，最终落到 `harness.signal()`。
//
// 三个设计要点：
//   1. **默认只监听 127.0.0.1**：审批权力不小，默认不暴露到网络。要远程用请经反向代理 + TLS。
//   2. **可选 token**：配置了 `server.token` 就校验 `Authorization: Bearer <token>`。
//      不配就是"本机免密"——适合单人开发，不适合多人共享的服务器。
//   3. **幂等**：同一 (taskId, key) 重复批准返回 duplicate 而不是报错。
//      人可能连点两下、或者网络超时后重试，这两种都不该出错。

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { ApprovalDecision } from "./approval/signal.js";
import type { SignalResult } from "@earendil-works/pi-durable";
import { Ledger } from "./ledger.js";
import { dismissInLedger, releaseInLedger, retryInLedger } from "./lifecycle.js";
import { manifestLines, type CleanPlan } from "./tools/clean.js";
import { messageText, readAnswerEntry } from "./harness.js";

export interface ApprovalServerOptions {
	port: number;
	/** 监听地址，默认 127.0.0.1（本机） */
	host?: string;
	/** 可选的 Bearer token；不配则不做认证 */
	token?: string;
	/** 根会话：dismiss / release 需要它来提交台账变更 */
	root: Conversation;
	/** dismiss 后的默认抑制窗口（毫秒），缺省 6 小时 */
	dismissSuppressMs?: number;
}

const DEFAULT_DISMISS_SUPPRESS_MS = 6 * 60 * 60 * 1000;
/** 请求体上限：dismiss 的 reason + ask 的问题 */
const MAX_BODY_BYTES = 16 * 1024;

export interface ApprovalServer {
	readonly port: number;
	readonly url: string;
	close(): Promise<void>;
}

const STATUS_BY_SIGNAL: Record<SignalResult, number> = {
	delivered: 200,
	duplicate: 200, // 重复批准不算错误
	invalid: 400,
	closed: 409, // 任务已结束/已超时
	not_found: 404,
};

function json(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body, null, 2);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(text);
}

function authorized(req: IncomingMessage, token: string | undefined, url: URL): boolean {
	if (token === undefined || token === "") return true;
	const header = req.headers.authorization ?? "";
	// 浏览器点链接/表单提交无法设置 Authorization 头，允许 token 走查询串。
	return header === `Bearer ${token}` || url.searchParams.get("token") === token;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function html(res: ServerResponse, status: number, body: string): void {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
	res.end(body);
}

/** 只把"睡在审批信号上"的任务算作待审批；巡检的定时睡眠不算。 */
export function isAwaitingApproval(
	state: { status?: string; signals?: readonly { signal: string }[] } | undefined,
): boolean {
	if (state?.status !== "sleeping") return false;
	return (state.signals ?? []).some((signal) => signal.signal === ApprovalDecision.name);
}

/** 读取请求体（有上限）。空 body 返回 ""。 */
async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	return await new Promise<string>((resolve, reject) => {
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				reject(new Error(`请求体过大（上限 ${MAX_BODY_BYTES} 字节）`));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

/**
 * 启动审批通道。
 *
 * 只做三件事：鉴权、解析路径、调 harness.signal。业务判断全部在框架和应用层，
 * 这里不重复实现——避免出现"通道有一套规则、任务里有另一套"的裂缝。
 */
export async function startApprovalServer(
	harness: Harness,
	context: Context,
	options: ApprovalServerOptions,
): Promise<ApprovalServer> {
	const host = options.host ?? "127.0.0.1";
	const root = options.root;

	const server: Server = createServer((req, res) => {
		void handle(req, res);
	});

	const suppressMs = options.dismissSuppressMs ?? DEFAULT_DISMISS_SUPPRESS_MS;

	/** 解析可选的 `{ reason }` body；返回 null 表示请求不合法（已写响应）。 */
	async function readReason(req: IncomingMessage, res: ServerResponse): Promise<{ reason: string | null } | null> {
		let text: string;
		try {
			text = (await readBody(req)).trim();
		} catch (cause) {
			json(res, 413, { error: cause instanceof Error ? cause.message : String(cause) });
			return null;
		}
		if (text === "") return { reason: null };
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			json(res, 400, { error: "请求体不是合法 JSON", hint: '示例：{"reason":"同学主动腾卡"}' });
			return null;
		}
		if (typeof parsed !== "object" || parsed === null) {
			json(res, 400, { error: "请求体必须是 JSON 对象" });
			return null;
		}
		const raw = (parsed as { reason?: unknown }).reason;
		if (raw === undefined) return { reason: null };
		if (typeof raw !== "string") {
			json(res, 400, { error: "reason 必须是字符串" });
			return null;
		}
		const trimmed = raw.trim().slice(0, 512);
		return { reason: trimmed === "" ? null : trimmed };
	}

	/** POST /dismiss/:incidentId —— 人确认"这不是问题"：转 dismissed + 写抑制窗口。 */
	async function handleDismiss(incidentId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
		const body = await readReason(req, res);
		if (body === null) return;
		const now = Date.now();
		try {
			const outcome = await root.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, root.id);
				const result = dismissInLedger(ledger, incidentId, { now, suppressMs, reason: body.reason });
				if (result.kind === "dismissed") {
					await tx.appendEntry(root.id, {
						kind: "sentry.dismissed",
						data: {
							incidentId,
							fingerprint: result.fingerprint,
							reason: body.reason,
							until: result.until,
							at: now,
						},
					});
				}
				return result;
			}, context);

			switch (outcome.kind) {
				case "dismissed":
					json(res, 200, {
						result: "dismissed",
						incidentId,
						fingerprint: outcome.fingerprint,
						suppressedUntil: outcome.until,
						suppressedUntilIso: new Date(outcome.until).toISOString(),
						reason: body.reason,
					});
					return;
				case "duplicate":
					json(res, 200, {
						result: "duplicate",
						incidentId,
						fingerprint: outcome.fingerprint,
						suppressedUntil: outcome.until,
						hint: "重复驳回是幂等的：抑制窗口不会被延长",
					});
					return;
				case "not_found":
					json(res, 404, { error: "incident_not_found", incidentId });
					return;
				case "closed":
					json(res, 409, { error: "incident_closed", incidentId, hint: "已结案的单不能再驳回" });
					return;
			}
		} catch (cause) {
			json(res, 500, { error: cause instanceof Error ? cause.message : String(cause) });
		}
	}

	/** POST /release/:incidentId —— 解除该 dismissed 单产生的抑制（不改单据状态）。 */
	async function handleRelease(incidentId: string, res: ServerResponse): Promise<void> {
		const now = Date.now();
		try {
			const outcome = await root.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, root.id);
				const result = releaseInLedger(ledger, incidentId, now);
				if (result.kind === "released") {
					await tx.appendEntry(root.id, {
						kind: "sentry.released",
						data: { incidentId, fingerprint: result.fingerprint, releasedAt: now },
					});
				}
				return result;
			}, context);

			switch (outcome.kind) {
				case "released":
					json(res, 200, {
						result: "released",
						incidentId,
						fingerprint: outcome.fingerprint,
						releasedAt: outcome.releasedAt,
						hint: "若故障仍存在，下一次巡检会开一张新单",
					});
					return;
				case "already":
					json(res, 200, { result: "already", incidentId, fingerprint: outcome.fingerprint, hint: "抑制已释放或已自然过期" });
					return;
				case "not_found":
					json(res, 404, { error: "incident_not_found", incidentId });
					return;
				case "not_dismissed":
					json(res, 409, { error: "not_dismissed", incidentId, status: outcome.status });
					return;
			}
		} catch (cause) {
			json(res, 500, { error: cause instanceof Error ? cause.message : String(cause) });
		}
	}

	/** POST /retry/:incidentId —— 处置未恢复后，人决定重新开单（关掉 unresolved）。 */
	async function handleRetry(incidentId: string, res: ServerResponse): Promise<void> {
		const now = Date.now();
		try {
			const outcome = await root.commit(async (tx) => {
				const ledger = await tx.doc(Ledger, root.id);
				const result = retryInLedger(ledger, incidentId, now);
				if (result.kind === "retried") {
					await tx.appendEntry(root.id, {
						kind: "sentry.retried",
						data: { incidentId, fingerprint: result.fingerprint, at: now },
					});
				}
				return result;
			}, context);

			switch (outcome.kind) {
				case "retried":
					json(res, 200, {
						result: "retried",
						incidentId,
						fingerprint: outcome.fingerprint,
						hint: "旧单已关闭；若故障仍在，下一次巡检会开一张新单重新诊断。",
					});
					return;
				case "not_found":
					json(res, 404, { error: "incident_not_found", incidentId });
					return;
				case "not_unresolved":
					json(res, 409, { error: "not_unresolved", incidentId, status: outcome.status });
					return;
			}
		} catch (cause) {
			json(res, 500, { error: cause instanceof Error ? cause.message : String(cause) });
		}
	}

	/** POST /ask —— 在 daemon 进程内主会话提问；不能另起进程写同一个 SQLite。 */
	async function handleAsk(req: IncomingMessage, res: ServerResponse): Promise<void> {
		let text: string;
		try {
			text = (await readBody(req)).trim();
		} catch (cause) {
			json(res, 413, { error: cause instanceof Error ? cause.message : String(cause) });
			return;
		}
		let parsed: unknown;
		try {
			parsed = text === "" ? {} : JSON.parse(text);
		} catch {
			json(res, 400, { error: "请求体不是合法 JSON", hint: '示例：{"question":"最近一小时有什么故障？"}' });
			return;
		}
		if (typeof parsed !== "object" || parsed === null) {
			json(res, 400, { error: "请求体必须是 JSON 对象" });
			return;
		}
		const rawQuestion = (parsed as { question?: unknown }).question;
		if (typeof rawQuestion !== "string" || rawQuestion.trim() === "") {
			json(res, 400, { error: "question 必须是非空字符串" });
			return;
		}
		const question = rawQuestion.trim().slice(0, 4000);
		const rawTimeout = (parsed as { timeoutMs?: unknown }).timeoutMs;
		const timeoutMs =
			typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
				? Math.max(1000, Math.min(180_000, Math.trunc(rawTimeout)))
				: 60_000;

		const requestId = `ask-${Date.now()}-${randomUUID().slice(0, 8)}`;
		let submission;
		try {
			submission = await root.submit({ type: "input", content: question, requestId }, context);
		} catch (cause) {
			json(res, 503, { error: "submit_failed", detail: cause instanceof Error ? cause.message : String(cause) });
			return;
		}

		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		let settled;
		try {
			settled = await Promise.race([submission.wait(context), timeout]);
		} catch (cause) {
			json(res, 500, { error: "ask_failed", detail: cause instanceof Error ? cause.message : String(cause) });
			return;
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}

		if (settled === "timeout") {
			await submission.abort(context).catch(() => undefined);
			json(res, 504, {
				error: "ask_timeout",
				timeoutMs,
				hint: "问题已中止；可以缩小问题范围或稍后重试",
			});
			return;
		}
		if (settled.status !== "done" || settled.type !== "input") {
			json(res, 502, {
				error: "unanswered",
				status: settled.status,
				reason: settled.status === "unanswered" ? settled.reason : null,
			});
			return;
		}
		const entry = await readAnswerEntry(root, settled.answer, context);
		const first = (entry?.model as { role?: string; content?: unknown; usage?: unknown }[] | undefined)?.[0];
		json(res, 200, {
			answer: messageText(first),
			usage: first?.usage ?? null,
			requestId,
			submissionId: String(submission.id),
		});
	}

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", `http://${host}`);
		const path = url.pathname;

		if (path === "/health") {
			// 顺带暴露巡检状态：巡检 faulted 后不会被 supervisor 重建，
			// 至少让 /health 能直接看出"监控是否还活着"。
			const inspection = await harness.inspect(context);
			const patrol = inspection.tasks
				.filter((candidate) => candidate.record.kind === "sentry.patrol")
				.sort((a, b) => Number(b.record.id) - Number(a.record.id))[0];
			const state = patrol?.record.state;
			const checkpoint =
				state !== undefined && "checkpoint" in state ? (state.checkpoint as { cycle?: number }) : undefined;
			json(res, 200, {
				ok: true,
				uptimeMs: Math.round(process.uptime() * 1000),
				rssBytes: process.memoryUsage().rss,
				patrol:
					patrol === undefined
						? null
						: {
								taskId: String(patrol.record.id),
								status: state?.status ?? "unknown",
								cycle: checkpoint?.cycle ?? null,
							},
			});
			return;
		}

		if (!authorized(req, options.token, url)) {
			json(res, 401, { error: "unauthorized", hint: "需要 Authorization: Bearer <token> 或 ?token=<token>" });
			return;
		}

		// POST /ask —— 在运行中的 daemon 内对主会话提问
		if (req.method === "POST" && path === "/ask") {
			await handleAsk(req, res);
			return;
		}

		// GET /review/:taskId/:key —— 飞书卡片里的审批页（浏览器可打开，按钮提交 POST）
		const reviewMatch = path.match(/^\/review\/(\d+)\/([0-9a-f]+)$/);
		if (req.method === "GET" && reviewMatch !== null) {
			const taskId = Number(reviewMatch[1]);
			const key = reviewMatch[2] ?? "";
			const inspection = await harness.inspect(context);
			const task = inspection.tasks.find((candidate) => String(candidate.record.id) === String(taskId));
			const state = task?.record.state;
			const status = state?.status ?? "unknown";
			const until = state !== undefined && state.status === "sleeping" ? state.until : undefined;
			const actionable = state?.status === "sleeping" || state?.status === "pending" || state?.status === "running";
			const query = url.search; // 保留 ?token=，表单提交继续携带
			const reviewCheckpoint =
				state !== undefined && "checkpoint" in state
					? (state.checkpoint as { clean?: CleanPlan | null })
					: undefined;
			const cleanPlan = reviewCheckpoint?.clean ?? null;
			const manifestText =
				cleanPlan === null ? null : manifestLines(cleanPlan, 200).join("\n");
			html(
				res,
				200,
				[
					'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
					'<meta name="viewport" content="width=device-width,initial-scale=1">',
					"<title>gpu-sentinel 审批</title>",
					"<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;line-height:1.6}",
					"button{padding:12px 28px;font-size:16px;margin-right:12px;border-radius:6px;border:1px solid #888;background:#fff;cursor:pointer}",
					"button.ok{background:#1677ff;color:#fff;border-color:#1677ff}code{background:#f3f3f3;padding:2px 6px;border-radius:4px}</style>",
					"</head><body>",
					"<h2>gpu-sentinel 审批</h2>",
					`<p>任务 <code>#${taskId}</code> · 类型 <code>${escapeHtml(task?.record.kind ?? "unknown")}</code> · 状态 <code>${escapeHtml(status)}</code></p>`,
					until === undefined ? "" : `<p>截止：<code>${escapeHtml(new Date(until).toISOString())}</code></p>`,
					"<p>批准后任务会继续执行；拒绝会记录为 denied。请先核对下面的完整清单。</p>",
					manifestText === null
						? ""
						: `<h3>清理清单</h3><pre style="white-space:pre-wrap;background:#f7f7f7;padding:12px;border-radius:6px">${escapeHtml(manifestText)}</pre>`,
					actionable
						? `<form method="post" action="/approve/${taskId}/${key}${escapeHtml(query)}" style="display:inline">` +
							'<button class="ok" type="submit">批准</button></form>' +
							`<form method="post" action="/deny/${taskId}/${key}${escapeHtml(query)}" style="display:inline">` +
							'<button type="submit">拒绝</button></form>'
						: "<p><strong>该任务已不在等待审批（可能已结束或超时），此页面的审批不再生效。</strong></p>",
					"</body></html>",
				].join("\n"),
			);
			return;
		}

		// GET /pending：列出正在等待审批的任务（方便人确认"我在批哪一单"）
		if (req.method === "GET" && path === "/pending") {
			const inspection = await harness.inspect(context);
			const pending = inspection.tasks
				.filter((t) => isAwaitingApproval(t.record.state))
				.map((t) => ({
					taskId: String(t.record.id),
					kind: t.record.kind,
					since: (t.record.state as { until?: number }).until ?? null,
				}));
			json(res, 200, { pending });
			return;
		}

		// POST /dismiss/:incidentId —— 人工驳回（只允许经 server，CLI/模型都没有这条路径）
		const dismissMatch = path.match(/^\/dismiss\/(inc-\d+)$/);
		if (req.method === "POST" && dismissMatch !== null) {
			const incidentId = dismissMatch[1];
			if (incidentId === undefined) {
				json(res, 400, { error: "缺少单据号" });
				return;
			}
			await handleDismiss(incidentId, req, res);
			return;
		}

		// POST /release/:incidentId —— 解除该单产生的指纹抑制
		const releaseMatch = path.match(/^\/release\/(inc-\d+)$/);
		if (req.method === "POST" && releaseMatch !== null) {
			const incidentId = releaseMatch[1];
			if (incidentId === undefined) {
				json(res, 400, { error: "缺少单据号" });
				return;
			}
			await handleRelease(incidentId, res);
			return;
		}

		// POST /retry/:incidentId —— 处置后未恢复，人决定重新开单
		const retryMatch = path.match(/^\/retry\/(inc-\d+)$/);
		if (req.method === "POST" && retryMatch !== null) {
			const incidentId = retryMatch[1];
			if (incidentId === undefined) {
				json(res, 400, { error: "缺少单据号" });
				return;
			}
			await handleRetry(incidentId, res);
			return;
		}

		// POST /approve/:taskId/:key  |  POST /deny/:taskId/:key
		const match = path.match(/^\/(approve|deny)\/([^/]+)\/([^/]+)$/);
		if (req.method === "POST" && match !== null) {
			const [, action, taskIdText, key] = match;
			const taskId = Number(taskIdText);
			if (!Number.isInteger(taskId) || taskId <= 0) {
				json(res, 400, { error: "taskId 必须是正整数" });
				return;
			}
			if (key === undefined || key === "") {
				json(res, 400, { error: "缺少审批键" });
				return;
			}
			const allow = action === "approve";
			try {
				const result = await harness.signal(taskId as never, ApprovalDecision, key, { allow }, context);
				const status = STATUS_BY_SIGNAL[result] ?? 500;
				// 浏览器表单提交（审批确认页）返回可读 HTML；命令行/程序调用仍返回 JSON。
				const isForm = (req.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded");
				if (isForm) {
					const label = allow ? "批准" : "拒绝";
					const message =
						result === "delivered"
							? `已${label}，任务将继续执行。可以关闭此页面。`
							: result === "duplicate"
								? "该审批此前已提交过（重复提交不会改变结果）。"
								: result === "closed"
									? "任务已结束或审批已超时，本次提交不再生效。"
									: result === "not_found"
										? "找不到该任务。"
										: "提交未生效。";
					html(
						res,
						status,
						`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>gpu-sentinel 审批结果</title><style>body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;line-height:1.6}</style></head><body><h2>${escapeHtml(label)}结果</h2><p>${escapeHtml(message)}</p><p><code>result=${escapeHtml(result)}</code></p></body></html>`,
					);
				} else {
					json(res, status, { result, taskId, key, allow });
				}
			} catch (cause) {
				json(res, 500, { error: cause instanceof Error ? cause.message : String(cause) });
			}
			return;
		}

		json(res, 404, {
			error: "not found",
			routes: [
				"GET /health",
				"GET /pending",
				"GET /review/:taskId/:key",
				"POST /ask",
				"POST /approve/:taskId/:key",
				"POST /deny/:taskId/:key",
				"POST /dismiss/:incidentId",
				"POST /release/:incidentId",
				"POST /retry/:incidentId",
			],
		});
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : options.port;

	return {
		port,
		url: `http://${host}:${port}`,
		close: async () => {
			await new Promise<void>((resolve, reject) => {
				server.close((err) => (err === undefined ? resolve() : reject(err)));
			});
		},
	};
}
