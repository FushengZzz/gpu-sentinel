// 单据生命周期（M4）：自动结案 + 人工驳回/释放。
//
// 两个判断的不对称性是这个文件的核心：
//   · close 断言"故障已消失"——可被观测证伪（连续 quietMs 无命中 + 采集维度健康），
//     所以交给系统自动完成；
//   · dismiss 断言"这不算问题"——是价值判断，系统无从观测，只能由人经 server 提交。
//
// 本文件是纯逻辑（就地修改 Draft / 返回决策），不 import harness，便于单测。
// 真正落库由调用方放进同一次 commit：巡检的 judge 阶段 / server 的 root.commit。

import {
	addSuppression,
	releaseSuppressions,
	transitionIncident,
	type IncidentRecord,
	type LedgerState,
} from "./ledger.js";
import type { MetricsSnapshot } from "./metrics/types.js";
import { diskFingerprint, gpuFingerprint } from "./rules/fingerprint.js";
import type { Finding } from "./rules/types.js";

/** 仍可能被结案的"进行中"状态。closed/dismissed 是终态，不参与。 */
const ACTIVE_STATUSES: ReadonlySet<IncidentRecord["status"]> = new Set([
	"open",
	"reported",
	"applied",
	// unresolved 仍占着"进行中"：不能自动重开新单（否则动作会循环），
	// 但如果故障后来恢复，仍可按 quiet 窗口自动结案。
	"unresolved",
]);

export interface RecoveryCandidate {
	incidentId: string;
	fingerprint: string;
}

/** 本拍哪些外部维度真的被探测到了；用于 log_error / systemd_failed 的结案判据。 */
export type ExternalObservation = {
	systemdUnits: ReadonlySet<string>;
	logSources: ReadonlySet<string>;
};

/**
 * 该故障维度在本拍是否真的"被观测到了"。
 *
 * 为什么需要这道闸？——"没有异常"和"没看到"在 MetricsSnapshot 里长得一样：
 * SSH 源在 nvidia-smi 不存在时返回空 gpus（合法），挂载点被卸载后 df 不再列出它。
 * 如果只看"本拍无该 fingerprint 命中"就结案，会把"观测缺失"误判成"故障恢复"。
 */
export function isDimensionObservable(
	incident: IncidentRecord,
	snapshot: MetricsSnapshot,
	observation?: ExternalObservation,
): boolean {
	switch (incident.kind) {
		case "disk_full":
			return snapshot.disks.some((disk) => diskFingerprint(disk.mount) === incident.fingerprint);
		case "gpu_leak":
			return snapshot.gpus.some((gpu) => gpuFingerprint(gpu.index) === incident.fingerprint);
		case "proc_dead":
			// 进程表为空说明采集异常（正常机器至少有几个进程），不据此结案
			return snapshot.processes.length > 0;
		case "oom":
			// OOM 是事件型故障：没有"持续状态"可观测，quiet 窗口本身就是判据
			return true;
		case "systemd_failed":
			return incident.unit !== null && (observation?.systemdUnits.has(incident.unit) ?? false);
		case "log_error":
			return incident.logSource !== null && (observation?.logSources.has(incident.logSource) ?? false);
	}
}

/**
 * 规划本拍应自动结案的单据。调用方在 judge 的同一提交里执行迁移。
 *
 * 条件（全部满足）：
 *   1. 进行中状态；
 *   2. 本拍无该指纹命中；
 *   3. now - lastSeenAt >= quietMs（静默足够久，避免阈值边界抖动）；
 *   4. 维度可观测。
 *
 * 注意：调用前必须已用 touchSeen() 更新过本拍仍命中的单据，否则 lastSeenAt
 * 会停在开单时刻，持续故障会在一个 quiet 窗口后被误关。
 */
export function planRecoveries(
	ledger: LedgerState,
	findings: readonly Finding[],
	snapshot: MetricsSnapshot,
	now: number,
	quietMs: number,
	observation?: ExternalObservation,
): RecoveryCandidate[] {
	const seen = new Set(findings.map((finding) => finding.fingerprint));
	const candidates: RecoveryCandidate[] = [];
	for (const incident of ledger.incidents) {
		if (!ACTIVE_STATUSES.has(incident.status)) continue;
		if (seen.has(incident.fingerprint)) continue;
		if (typeof incident.lastSeenAt !== "number") continue;
		if (now - incident.lastSeenAt < quietMs) continue;
		if (!isDimensionObservable(incident, snapshot, observation)) continue;
		candidates.push({ incidentId: incident.id, fingerprint: incident.fingerprint });
	}
	return candidates;
}

export interface VerificationFailure {
	incidentId: string;
	fingerprint: string;
	detail: string;
}

/**
 * 找出"动作执行成功、验证窗口已到、但故障仍在"的单据。
 *
 * 为什么不在 apply 里立即判定？——kill/clean/restart 的效果需要时间：
 * 进程退出、磁盘删除、服务重启都不是同步生效；太早判定会把正常延迟当失败。
 *
 * 调用方负责把结果转为 unresolved 并发 escalation；这里只做纯筛选。
 */
export function planVerificationFailures(
	ledger: LedgerState,
	findings: readonly Finding[],
	now: number,
): VerificationFailure[] {
	const seen = new Set(findings.map((finding) => finding.fingerprint));
	const out: VerificationFailure[] = [];
	for (const incident of ledger.incidents) {
		if (incident.status !== "applied") continue;
		if (typeof incident.verifyAt !== "number") continue;
		if (now < incident.verifyAt) continue;
		if (!seen.has(incident.fingerprint)) continue;
		out.push({
			incidentId: incident.id,
			fingerprint: incident.fingerprint,
			detail: incident.detail,
		});
	}
	return out;
}

/** POST /retry：人确认处置无效后，关掉 unresolved，下一拍允许重新开单。 */
export type RetryOutcome =
	| { kind: "retried"; incidentId: string; fingerprint: string }
	| { kind: "not_found" }
	| { kind: "not_unresolved"; incidentId: string; status: IncidentRecord["status"] };

export function retryInLedger(ledger: LedgerState, incidentId: string, now: number): RetryOutcome {
	const incident = ledger.incidents.find((candidate) => candidate.id === incidentId);
	if (incident === undefined) return { kind: "not_found" };
	if (incident.status !== "unresolved") {
		return { kind: "not_unresolved", incidentId, status: incident.status };
	}
	transitionIncident(ledger, incidentId, "closed", {
		at: now,
		closedAt: now,
		closeReason: "manual",
	});
	return { kind: "retried", incidentId, fingerprint: incident.fingerprint };
}

// ---------- 人工驳回 / 释放（server 在事务内调用） ----------

export type DismissOutcome =
	| { kind: "dismissed"; incidentId: string; fingerprint: string; until: number }
	| { kind: "duplicate"; incidentId: string; fingerprint: string; until: number }
	| { kind: "not_found" }
	| { kind: "closed"; incidentId: string };

export interface DismissOptions {
	now: number;
	/** 抑制窗口长度（毫秒） */
	suppressMs: number;
	reason: string | null;
}

/**
 * 把单据标记为 dismissed 并写入抑制窗口（就地修改）。
 *
 * 幂等：重复 dismiss 同一张单返回 duplicate，且**不延长**已存在的抑制窗口
 * （与审批 memo 的 first-write-wins 同一原则：重试不该改变语义）。
 */
export function dismissInLedger(ledger: LedgerState, incidentId: string, options: DismissOptions): DismissOutcome {
	const incident = ledger.incidents.find((candidate) => candidate.id === incidentId);
	if (incident === undefined) return { kind: "not_found" };
	if (incident.status === "closed") return { kind: "closed", incidentId };
	if (incident.status === "dismissed") {
		// 返回当初设置的窗口（即使已过期），让重复请求看到稳定结果；
		// 不重新计算 now + suppressMs —— 重试不得延长抑制。
		let latest: { until: number; at: number } | null = null;
		for (const record of ledger.suppressions) {
			if (record.fingerprint !== incident.fingerprint) continue;
			if (latest === null || record.at >= latest.at) latest = record;
		}
		return {
			kind: "duplicate",
			incidentId,
			fingerprint: incident.fingerprint,
			until: latest?.until ?? incident.dismissedAt ?? options.now,
		};
	}

	transitionIncident(ledger, incidentId, "dismissed", {
		at: options.now,
		dismissedAt: options.now,
		dismissReason: options.reason,
	});
	const suppression = addSuppression(ledger, {
		fingerprint: incident.fingerprint,
		incidentId,
		until: options.now + options.suppressMs,
		at: options.now,
		reason: options.reason,
	});
	return {
		kind: "dismissed",
		incidentId,
		fingerprint: incident.fingerprint,
		until: suppression.until,
	};
}

export type ReleaseOutcome =
	| { kind: "released"; incidentId: string; fingerprint: string; releasedAt: number }
	| { kind: "already"; incidentId: string; fingerprint: string }
	| { kind: "not_found" }
	| { kind: "not_dismissed"; incidentId: string; status: IncidentRecord["status"] };

/**
 * 解除某张 dismissed 单产生的抑制。
 *
 * 不改单据状态（dismissed 仍是终态）：下一次巡检若仍命中该指纹，
 * 没有 active incident + 没有 active suppression → 开一张新单，历史保持完整。
 */
export function releaseInLedger(ledger: LedgerState, incidentId: string, now: number): ReleaseOutcome {
	const incident = ledger.incidents.find((candidate) => candidate.id === incidentId);
	if (incident === undefined) return { kind: "not_found" };
	if (incident.status !== "dismissed") {
		return { kind: "not_dismissed", incidentId, status: incident.status };
	}
	const released = releaseSuppressions(ledger, incidentId, now);
	if (released === 0) return { kind: "already", incidentId, fingerprint: incident.fingerprint };
	return { kind: "released", incidentId, fingerprint: incident.fingerprint, releasedAt: now };
}
