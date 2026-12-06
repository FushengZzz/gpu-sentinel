// 规则层的类型契约（M1-T7）。
// 这些类型是"检测→聚合→分诊→审批→台账"整条链路的公共语言，所以刻意与框架解耦：
// 本目录下全部是纯函数，不 import 任何 pi-durable API —— 它们能脱离 Harness 单独测试。

/** 六类故障：四个指标规则 + 日志错误 + systemd unit failed。 */
export type FindingKind =
	| "disk_full"
	| "proc_dead"
	| "gpu_leak"
	| "oom"
	| "log_error"
	| "systemd_failed";

/**
 * 结构化定位信息。为什么结构化而不是只放在 detail 字符串里？
 * - M2 的诊断子代理要拿它去查日志/定位进程（需要机器可读）
 * - M3 的审批要按参数摘要绑定（kill 哪个 pid 必须是字段，不能从自然语言里抠）
 */
export interface FindingTarget {
	mount?: string;
	pid?: number;
	cmd?: string;
	pattern?: string;
	gpuIndex?: number;
	/** 与配置 services 精确匹配后的可重启服务 id；没有唯一映射时不填 */
	serviceId?: string;
	/** systemd 单元名（systemd_failed） */
	unit?: string;
	/** 日志源名与命中的模式（log_error） */
	logSource?: string;
	logPattern?: string;
}

/**
 * 一条命中。
 * `fingerprint` 是"问题身份证"：同一问题的连续命中共享同一指纹（聚合计数、台账去重、审批绑定都用它）。
 */
export interface Finding {
	kind: FindingKind;
	/** 稳定标识，格式 `kind:identifier`。只用于相等比较，不做字符串解析。 */
	fingerprint: string;
	/** 1=提示 2=警告 3=严重。M1 阶段仅用于日志与报告分级，升级门槛统一由聚合器控制。 */
	severity: 1 | 2 | 3;
	/** 给人看的一句话（进报告） */
	detail: string;
	/** 给机器用的定位信息（进诊断上下文/审批摘要） */
	target?: FindingTarget;
}

/** 规则引擎的输入配置（config.rules 的超集：含引擎内部阈值，给默认值便于单测）。 */
export interface RuleConfig {
	/** 磁盘使用率超过此值（百分比）报 disk_full */
	diskFullPct: number;
	/** 关键进程正则清单：清单中的每一项若匹配不到"存活"进程，报 proc_dead */
	watchProcesses: readonly string[];
	/** 可重启服务与 watch pattern 的精确映射（pattern 必须完全相同，不能模糊） */
	servicePatterns?: readonly { id: string; watchPattern: string }[];
	/** 需要监控 ActiveState=failed 的 systemd unit（system scope） */
	watchUnits?: readonly string[];
	/** gpu_leak 判定：显存占用率 ≥ 此值（百分比，默认 90） */
	gpuLeakMemPct?: number;
	/** gpu_leak 判定：GPU 利用率 ≤ 此值（百分比，默认 5）即视为"占着显存不干活" */
	gpuLeakIdleUtilPct?: number;
}
