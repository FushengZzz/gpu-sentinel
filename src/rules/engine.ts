// 规则引擎（M1-T7）。
//
// 纯函数：看一拍快照，回答"这一拍有什么异常事实"，不关心异常持续了多久
// （那是聚合器的工作）、不关心要不要通知人（那是分诊/审批的工作）。
// 不做 I/O、不看时间、不持有状态 —— 所以能表驱动单测，能在阶段重跑时安全重放。
//
// ⚠️ 关键纪律：evaluate() 崩溃后会被【重跑】（任务阶段重跑语义），因此它必须是幂等的。
// 这也是"确定性的事不给模型"原则的落点：阈值判断在这里，开放式诊断才交给 agent。

import type { MetricsSnapshot, ProcessInfo } from "../metrics/types.js";
import { diskFingerprint, gpuFingerprint, normalizeCmd, oomFingerprint, procFingerprint } from "./fingerprint.js";
import type { Finding, RuleConfig } from "./types.js";

/** 这些状态视为"进程还活着"。dead/zombie 意味着关键进程已不可用。 */
const ALIVE_STATES: ReadonlySet<ProcessInfo["state"]> = new Set(["running", "sleeping"]);

const DEFAULT_GPU_LEAK_MEM_PCT = 90;
const DEFAULT_GPU_LEAK_IDLE_UTIL_PCT = 5;

/**
 * 配置校验：在巡检启动时调用一次（fail fast），避免"错误配置静默失效"。
 * 返回人类可读的错误列表，空数组表示配置合法。
 */
export function validateRuleConfig(cfg: RuleConfig): string[] {
	const errors: string[] = [];
	for (const pattern of cfg.watchProcesses) {
		try {
			new RegExp(pattern);
		} catch (cause) {
			errors.push(`watchProcesses 中的正则非法 "${pattern}"：${cause instanceof Error ? cause.message : String(cause)}`);
		}
	}
	const units = new Set<string>();
	for (const unit of cfg.watchUnits ?? []) {
		if (!/^[A-Za-z0-9@._:-]+$/.test(unit)) errors.push(`watchUnits 含非法 unit "${unit}"`);
		if (units.has(unit)) errors.push(`watchUnits 重复："${unit}"`);
		units.add(unit);
	}
	if (cfg.diskFullPct <= 0 || cfg.diskFullPct > 100) errors.push(`diskFullPct 必须在 (0,100] 内，当前 ${cfg.diskFullPct}`);
	const mem = cfg.gpuLeakMemPct ?? DEFAULT_GPU_LEAK_MEM_PCT;
	if (mem <= 0 || mem > 100) errors.push(`gpuLeakMemPct 必须在 (0,100] 内，当前 ${mem}`);
	const idle = cfg.gpuLeakIdleUtilPct ?? DEFAULT_GPU_LEAK_IDLE_UTIL_PCT;
	if (idle < 0 || idle > 100) errors.push(`gpuLeakIdleUtilPct 必须在 [0,100] 内，当前 ${idle}`);
	return errors;
}

/**
 * 对一拍快照执行全部规则，返回命中列表。
 * 保证：同一指纹在一拍内最多出现一次（OOM 同类事件在这里合并），聚合器因此可以安全地
 * 按"每拍每指纹一次命中"记账。
 */
export function evaluate(snapshot: MetricsSnapshot, cfg: RuleConfig): Finding[] {
	const findings: Finding[] = [];
	findings.push(...evaluateDisks(snapshot, cfg));
	findings.push(...evaluateProcesses(snapshot, cfg));
	findings.push(...evaluateGpus(snapshot, cfg));
	findings.push(...evaluateOom(snapshot));
	return findings;
}

// ---------- 规则 1：磁盘写满 ----------

/**
 * 为什么按 mount 分别判：/data 满了和 / 满了是两个完全不同的处置动作
 * （前者通常清临时目录，后者可能要清日志/镜像），指纹带上 mount 才能区分。
 * severity 分两级：≥95% 已经会直接导致训练失败，按严重处理。
 */
function evaluateDisks(snapshot: MetricsSnapshot, cfg: RuleConfig): Finding[] {
	const out: Finding[] = [];
	for (const disk of snapshot.disks) {
		if (disk.usedPct < cfg.diskFullPct) continue;
		out.push({
			kind: "disk_full",
			fingerprint: diskFingerprint(disk.mount),
			severity: disk.usedPct >= 95 ? 3 : 2,
			detail: `挂载点 ${disk.mount} 使用率 ${disk.usedPct.toFixed(1)}%（阈值 ${cfg.diskFullPct}%）`,
			target: { mount: disk.mount },
		});
	}
	return out;
}

// ---------- 规则 2：关键进程死亡/消失 ----------

/**
 * 判断口径：对每个配置的 pattern，在进程表里找匹配的进程，只要有【任意一个存活】就算正常。
 * 两种情况都报：
 *   a) 一个都匹配不到 —— 进程彻底消失（或根本没启动）
 *   b) 匹配到的全是 dead/zombie —— 进程在表里但已不可用
 * 为什么用 pattern 做指纹、不用 pid：pid 每次重启都变；pattern 是运维意图的稳定标识。
 */
function evaluateProcesses(snapshot: MetricsSnapshot, cfg: RuleConfig): Finding[] {
	const out: Finding[] = [];
	for (const pattern of cfg.watchProcesses) {
		let re: RegExp;
		try {
			re = new RegExp(pattern);
		} catch {
			continue; // validateRuleConfig 已在启动时拦截；这里防御性跳过
		}
		const matched = snapshot.processes.filter((p) => re.test(p.cmd));
		const alive = matched.filter((p) => ALIVE_STATES.has(p.state));
		if (alive.length > 0) continue;

		const detail =
			matched.length === 0
				? `关键进程模式下无任何匹配进程（pattern ${pattern}）`
				: `关键进程全部不可用（pattern ${pattern}）：${matched.map((p) => `pid ${p.pid}=${p.state}`).join(", ")}`;
		// 只有 pattern 字符串完全相等才映射到服务：正则可以匹配很多进程，
		// 但“重启谁”必须是精确身份，不能靠模糊匹配猜。
		const service = cfg.servicePatterns?.find((item) => item.watchPattern === pattern);
		out.push({
			kind: "proc_dead",
			fingerprint: procFingerprint(pattern),
			severity: 3,
			detail,
			target: { pattern, pid: matched[0]?.pid, cmd: matched[0]?.cmd, serviceId: service?.id },
		});
	}
	return out;
}

// ---------- 规则 3：GPU 显存被僵尸进程占用 ----------

/**
 * "占着显存不干活"：显存占用高 + 利用率低。
 * 为什么不在这一层判断"持续 60 分钟"？因为那需要时间维度，而本函数刻意无状态。
 * 持续时长由聚合器的时间窗间接保证（窗口内多次命中才升级）——见 aggregate.ts。
 *
 * 与"正在训练"的区分是本规则的全部价值：训练时显存高但利用率也高，不报。
 */
function evaluateGpus(snapshot: MetricsSnapshot, cfg: RuleConfig): Finding[] {
	const out: Finding[] = [];
	const memThreshold = cfg.gpuLeakMemPct ?? DEFAULT_GPU_LEAK_MEM_PCT;
	const idleThreshold = cfg.gpuLeakIdleUtilPct ?? DEFAULT_GPU_LEAK_IDLE_UTIL_PCT;
	for (const gpu of snapshot.gpus) {
		if (gpu.memTotalMiB <= 0) continue; // 除零防御（schema 已要求 ≥1）
		const memPct = (gpu.memUsedMiB / gpu.memTotalMiB) * 100;
		if (memPct < memThreshold || gpu.utilPct > idleThreshold) continue;
		out.push({
			kind: "gpu_leak",
			fingerprint: gpuFingerprint(gpu.index),
			severity: 2,
			detail: `GPU${gpu.index} 显存占用 ${memPct.toFixed(0)}% 但利用率仅 ${gpu.utilPct.toFixed(0)}%，疑似进程异常占卡`,
			target: { gpuIndex: gpu.index },
		});
	}
	return out;
}

// ---------- 规则 4：内核 OOM 事件 ----------

/**
 * OOM 事件是"已经发生的事实"（不像前面三条是状态），所以逐条处理。
 * 合并策略：同一归一化 cmd 的多条 OOM 合并为一条 finding —— 一次内存炸裂往往伴随
 * 连续多条内核日志，逐条报会瞬间刷屏（这是降噪的第一道闸，第二道是聚合器）。
 */
function evaluateOom(snapshot: MetricsSnapshot): Finding[] {
	const grouped = new Map<string, { cmd: string; pids: number[]; count: number }>();
	for (const event of snapshot.oomEvents) {
		const fingerprint = oomFingerprint(event.cmd);
		const existing = grouped.get(fingerprint);
		if (existing === undefined) {
			grouped.set(fingerprint, { cmd: normalizeCmd(event.cmd), pids: [event.pid], count: 1 });
		} else {
			existing.count += 1;
			if (!existing.pids.includes(event.pid)) existing.pids.push(event.pid);
		}
	}
	const out: Finding[] = [];
	for (const [fingerprint, info] of grouped) {
		out.push({
			kind: "oom",
			fingerprint,
			severity: 3,
			detail:
				info.count === 1
					? `内核 OOM：进程 ${info.cmd}（pid ${info.pids[0]}）被杀死`
					: `内核 OOM：进程 ${info.cmd} 共 ${info.count} 次被杀（pid ${info.pids.join(", ")}）`,
			target: { pid: info.pids[0], cmd: info.cmd },
		});
	}
	return out;
}
