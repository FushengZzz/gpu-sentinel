// 外部信号规则：日志错误 + systemd unit failed。
//
// 这两类都不在 MetricsSnapshot 里：日志要读 LogSource，unit 状态要跑 systemctl。
// 采集发生在巡检 collect 阶段，这里只做纯函数转换，保证 judge 可重放、可单测。

import type { Finding, FindingKind, RuleConfig } from "./types.js";

export type SystemdSignal = {
	unit: string;
	state: "active" | "inactive" | "failed" | "unknown";
	subState: string;
	result: string;
};

export type LogErrorSignal = {
	source: string;
	/** pattern id（默认模式的稳定 id，或自定义模式原文） */
	pattern: string;
	severity: 1 | 2 | 3;
	/** 命中的第一条日志行（截断） */
	line: string;
};

/** 每个日志源已经处理过的错误行 hash；持久化在巡检 checkpoint，避免旧行反复命中。 */
export type LogScanCursor = Record<string, { seen: string[] }>;

export type ExternalSignals = {
	systemd: SystemdSignal[];
	logErrors: LogErrorSignal[];
	/** 本拍成功探测到的 unit / 日志源；用于自动结案时判断“没看到”不是“恢复了” */
	observedUnits: string[];
	observedLogSources: string[];
	/** 非致命探测错误（权限/命令失败），只用于日志，不影响其它维度 */
	errors: string[];
	/** 日志扫描游标（可选：旧 checkpoint 没有） */
	logCursor?: LogScanCursor;
};

export function emptyExternalSignals(): ExternalSignals {
	return { systemd: [], logErrors: [], observedUnits: [], observedLogSources: [], errors: [] };
}

export function mergeExternalSignals(parts: readonly ExternalSignals[]): ExternalSignals {
	const out = emptyExternalSignals();
	for (const part of parts) {
		out.systemd.push(...part.systemd);
		out.logErrors.push(...part.logErrors);
		out.observedUnits.push(...part.observedUnits);
		out.observedLogSources.push(...part.observedLogSources);
		out.errors.push(...part.errors);
		if (part.logCursor !== undefined) {
			out.logCursor = { ...(out.logCursor ?? {}), ...part.logCursor };
		}
	}
	out.observedUnits = [...new Set(out.observedUnits)];
	out.observedLogSources = [...new Set(out.observedLogSources)];
	return out;
}

function systemdFinding(signal: SystemdSignal): Finding {
	return {
		kind: "systemd_failed" satisfies FindingKind,
		fingerprint: `systemd_failed:${signal.unit}`,
		severity: 3,
		detail: `systemd 单元 ${signal.unit} 处于 failed（SubState ${signal.subState || "-"}，Result ${signal.result || "-"}）`,
		target: { unit: signal.unit },
	};
}

function logFinding(signal: LogErrorSignal): Finding {
	return {
		kind: "log_error" satisfies FindingKind,
		fingerprint: `log_error:${signal.source}:${signal.pattern}`,
		severity: signal.severity,
		detail: `日志源 ${signal.source} 命中错误模式 "${signal.pattern}"：${signal.line}`,
		target: { logSource: signal.source, logPattern: signal.pattern },
	};
}

export function evaluateExternal(signals: ExternalSignals, cfg: RuleConfig): Finding[] {
	const out: Finding[] = [];
	const watched = new Set(cfg.watchUnits ?? []);
	for (const signal of signals.systemd) {
		if (watched.size > 0 && !watched.has(signal.unit)) continue;
		if (signal.state === "failed") out.push(systemdFinding(signal));
	}
	for (const signal of signals.logErrors) {
		// 同一 source+pattern 一拍只产出一条；scanner 已去重，这里防御性去重。
		const fingerprint = `log_error:${signal.source}:${signal.pattern}`;
		if (out.some((finding) => finding.fingerprint === fingerprint)) continue;
		out.push(logFinding(signal));
	}
	return out;
}
