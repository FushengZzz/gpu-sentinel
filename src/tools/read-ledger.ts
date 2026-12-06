// read_ledger 的输出格式化：按时间窗口筛选台账，生成有界的模型可读文本。
//
// 只读：调用方通过 api.snapshot(Ledger, conversationId) 拿到 Readonly<LedgerState>，
// 这里不修改任何状态。输出进模型上下文，所以限制条数与单条长度。

import type { IncidentRecord, IncidentStatus } from "../ledger.js";

export interface LedgerWindowOptions {
	/** 最近多少小时 */
	hours: number;
	/** 当前时刻（epoch ms） */
	now: number;
	/** 最多列多少单 */
	maxIncidents?: number;
}

const DEFAULT_MAX_INCIDENTS = 30;
const STATUS_ORDER: readonly IncidentStatus[] = ["open", "reported", "applied", "unresolved", "closed", "dismissed"];

function clip(text: string, max: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length <= max ? compact : `${compact.slice(0, Math.max(1, max - 1))}…`;
}

function iso(ms: number | null): string {
	return ms === null ? "-" : new Date(ms).toISOString();
}

function inWindow(incident: IncidentRecord, cutoff: number): boolean {
	return (
		incident.openedAt >= cutoff ||
		incident.lastSeenAt >= cutoff ||
		(incident.closedAt !== null && incident.closedAt >= cutoff) ||
		(incident.reportedAt !== null && incident.reportedAt >= cutoff)
	);
}

function formatIncident(incident: IncidentRecord): string[] {
	const head = [
		`${incident.id} [P${incident.severity}] ${incident.status} ${incident.fingerprint}`,
		`打开 ${iso(incident.openedAt)} · 最近命中 ${iso(incident.lastSeenAt)}` +
			(incident.closedAt === null ? "" : ` · 结案 ${iso(incident.closedAt)}`),
		`内容：${clip(incident.detail, 220)}`,
	];
	const report = incident.reportSummary === null ? "尚未出报告" : clip(incident.reportSummary, 240);
	head.push(`报告：${report}`);
	if (incident.closeReason !== null) head.push(`结案原因：${incident.closeReason}`);
	if (incident.dismissReason !== null) head.push(`驳回理由：${clip(incident.dismissReason, 160)}`);
	if (incident.escalationUrgency !== null) {
		head.push(`升级：${incident.escalationUrgency}${incident.humanAction === null ? "" : ` · ${clip(incident.humanAction, 120)}`}`);
	}
	if (incident.actions.length > 0) {
		const actions = incident.actions
			.slice(-3)
			.map((action) => `${action.tool} → ${clip(action.result, 100)}`)
			.join("；");
		head.push(`动作：${actions}`);
	}
	return head;
}

export type LedgerView = { incidents: readonly IncidentRecord[] };

export function formatLedgerWindow(ledger: LedgerView | undefined, options: LedgerWindowOptions): string {
	if (ledger === undefined) return "台账尚未初始化（主会话还没有开过单）。";
	const cutoff = options.now - Math.max(1, options.hours) * 3_600_000;
	const matches = ledger.incidents
		.filter((incident) => inWindow(incident, cutoff))
		.sort((a, b) => b.openedAt - a.openedAt);
	if (matches.length === 0) {
		return `最近 ${options.hours} 小时没有台账记录（cutoff ${new Date(cutoff).toISOString()}）。`;
	}

	const counts: Record<IncidentStatus, number> = {
		open: 0,
		reported: 0,
		applied: 0,
		unresolved: 0,
		closed: 0,
		dismissed: 0,
	};
	for (const incident of matches) counts[incident.status] += 1;
	const max = Math.max(1, options.maxIncidents ?? DEFAULT_MAX_INCIDENTS);
	const lines = [
		`台账：最近 ${options.hours} 小时匹配 ${matches.length} 单（${STATUS_ORDER.map((status) => `${status} ${counts[status]}`).join(" / ")}）`,
		`窗口起点：${new Date(cutoff).toISOString()}`,
	];
	for (const incident of matches.slice(0, max)) {
		lines.push("", ...formatIncident(incident));
	}
	if (matches.length > max) lines.push("", `…另有 ${matches.length - max} 单未展开`);
	return lines.join("\n");
}
