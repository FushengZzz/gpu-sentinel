// 指标类型契约（M1-T4）。
// MetricsSnapshot 是"单次快照"：巡检任务每个周期取一次，规则引擎只消费它，不关心来源。
// oomEvents 语义 = 自上次快照以来的新增事件（由采集方保证），规则层据此做增量判断。

export interface DiskUsage {
	mount: string;
	/** 0-100，可带小数 */
	usedPct: number;
}

export interface GpuUsage {
	index: number;
	memUsedMiB: number;
	memTotalMiB: number;
	utilPct: number;
}

export interface ProcessInfo {
	pid: number;
	user: string;
	cmd: string;
	state: "running" | "sleeping" | "dead" | "zombie";
}

export interface OomEvent {
	at: number;
	pid: number;
	cmd: string;
}

export interface MetricsSnapshot {
	/** 采集时刻（epoch ms） */
	at: number;
	/** 单调递增的快照序号（合成源里即剧本 tick），用于日志与测试断言 */
	tick: number;
	disks: DiskUsage[];
	gpus: GpuUsage[];
	processes: ProcessInfo[];
	/** 本次快照新增的 OOM 事件（不是历史全量） */
	oomEvents: OomEvent[];
}

/** 指标源接口：SyntheticSource（M1）与 SshSource（M2）都实现它。 */
export interface MetricsSource {
	readonly name: string;
	/**
	 * 采集一拍（会推进数据源自身状态，例如合成源的剧本进度）。
	 * 只应由巡检的 collect 阶段调用。
	 */
	snapshot(): Promise<MetricsSnapshot>;
	/**
	 * 最近一次已采集的快照（只读，不推进任何状态）。
	 * 供工具（read_metrics）使用：诊断行为绝不能影响被观测对象。
	 * 尚未采集过时返回 null。
	 */
	last(): MetricsSnapshot | null;
}
