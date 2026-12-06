// 日志错误扫描：把“诊断时才读日志”扩展为“巡检查错误线索”。
//
// 只做固定模式匹配，不调用模型；命中后仍走规则聚合/开单/诊断。
// 默认模式保持高信号，避免 Traceback / Permission denied 这类日常噪声直接开单。

import { createHash } from "node:crypto";
import type { LogSource } from "./logs.js";
import type { LogErrorSignal, LogScanCursor } from "../rules/external.js";

export type LogErrorPattern = {
	/** 稳定 id，用于 fingerprint，不随文案变化 */
	id: string;
	regex: RegExp;
	severity: 1 | 2 | 3;
};

export const DEFAULT_LOG_ERROR_PATTERNS: readonly LogErrorPattern[] = [
	{ id: "cuda_oom", regex: /CUDA out of memory|CUDA OOM/i, severity: 3 },
	{ id: "cuda_error", regex: /CUDA error(?:[: ]|:)/i, severity: 3 },
	{ id: "nccl_error", regex: /NCCL.*(?:error|timeout|unhandled)/i, severity: 3 },
	{ id: "no_space", regex: /No space left on device/i, severity: 3 },
	{ id: "io_error", regex: /I\/O error|Input\/output error/i, severity: 2 },
	{ id: "segfault", regex: /Segmentation fault|core dumped/i, severity: 3 },
	{ id: "xid", regex: /\bXid\b.*(?:error|fatal|timeout)/i, severity: 3 },
];

export interface LogErrorScanOptions {
	enabled: boolean;
	/** 每个源读取的最近行数 */
	lines: number;
	/** 时间窗口，例如 -10min */
	since: string;
	/** 自定义模式：非空时替换默认模式；按固定子串匹配，severity=2 */
	patterns: readonly string[];
	/** 两次实际扫描之间的最小间隔；默认 5min，避免每个巡检拍都对大目录做 find */
	intervalMs?: number;
}

export type LogErrorScanResult = {
	errors: LogErrorSignal[];
	observedSources: string[];
	errorsFromScan: string[];
	/** 下一个巡检拍应使用的游标（已处理错误行的 hash） */
	logCursor: LogScanCursor;
};

const MAX_SEEN_LINES_PER_SOURCE = 500;

function lineHash(line: string): string {
	return createHash("sha1").update(line).digest("hex");
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePatterns(custom: readonly string[]): readonly LogErrorPattern[] {
	if (custom.length === 0) return DEFAULT_LOG_ERROR_PATTERNS;
	return custom
		.map((value) => value.trim())
		.filter((value) => value !== "")
		.map((value) => ({ id: value, regex: new RegExp(escapeRegExp(value), "i"), severity: 2 as const }));
}

function isContentLine(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed === "") return false;
	if (trimmed.startsWith("===")) return false;
	if (trimmed.startsWith("[warn]") || trimmed.startsWith("[error]") || trimmed.startsWith("[empty]")) return false;
	if (trimmed.startsWith("[truncated]")) return false;
	return true;
}

export class LogErrorScanner {
	#logs: LogSource;
	#options: LogErrorScanOptions;
	#lastResult: LogErrorScanResult | null = null;
	#lastScanAt = 0;

	constructor(logs: LogSource, options: LogErrorScanOptions) {
		this.#logs = logs;
		this.#options = options;
	}

	async scan(cursor: LogScanCursor = {}): Promise<LogErrorScanResult> {
		const out: LogErrorScanResult = {
			errors: [],
			observedSources: [],
			errorsFromScan: [],
			logCursor: { ...cursor },
		};
		if (!this.#options.enabled) return out;
		// 合成日志是演示数据，不参与真实告警。
		if (this.#logs.name === "synthetic") return out;

		const intervalMs = Math.max(0, this.#options.intervalMs ?? 5 * 60 * 1000);
		const now = Date.now();
		if (this.#lastResult !== null && now - this.#lastScanAt < intervalMs) {
			// 节流期间不要复用上一次的 errors：那会让旧错误每个巡检拍都“再命中一次”。
			// 保留 observedSources 用于恢复判据；新错误会在下一次实际扫描时按游标判断。
			return {
				errors: [],
				observedSources: this.#lastResult.observedSources,
				errorsFromScan: [],
				logCursor: this.#lastResult.logCursor,
			};
		}

		let descriptors;
		try {
			descriptors = await this.#logs.list();
		} catch (cause) {
			out.errorsFromScan.push(`list: ${cause instanceof Error ? cause.message : String(cause)}`);
			return out;
		}
		const sources = [...new Set(descriptors.filter((item) => item.kind !== "synthetic" && item.kind !== "pid").map((item) => item.name))];
		const patterns = compilePatterns(this.#options.patterns);
		const seenKeys = new Set<string>();

		for (const source of sources) {
			let result;
			try {
				result = await this.#logs.tail({
					source,
					lines: Math.max(1, Math.min(1000, this.#options.lines)),
					since: this.#options.since,
				});
			} catch (cause) {
				out.errorsFromScan.push(`${source}: ${cause instanceof Error ? cause.message : String(cause)}`);
				continue;
			}
			const readable = result.sources.some((item) => item.readable);
			const hasError = result.text.startsWith("[error]");
			if (readable && !hasError) out.observedSources.push(source);

			const sourceSeen = new Set(cursor[source]?.seen ?? []);
			for (const rawLine of result.text.split(/\r?\n/)) {
				if (!isContentLine(rawLine)) continue;
				const line = rawLine.trim().slice(0, 300);
				const matches = patterns.filter((pattern) => pattern.regex.test(line));
				if (matches.length === 0) continue;

				// 旧错误行已经在游标里：整行跳过，避免每次扫描都重复产 finding。
				const hash = lineHash(line);
				if (sourceSeen.has(hash)) continue;
				sourceSeen.add(hash);

				for (const pattern of matches) {
					const key = `${source}\0${pattern.id}`;
					if (seenKeys.has(key)) continue;
					seenKeys.add(key);
					out.errors.push({ source, pattern: pattern.id, severity: pattern.severity, line });
				}
			}
			out.logCursor[source] = { seen: [...sourceSeen].slice(-MAX_SEEN_LINES_PER_SOURCE) };
		}
		this.#lastResult = out;
		this.#lastScanAt = now;
		return out;
	}
}
