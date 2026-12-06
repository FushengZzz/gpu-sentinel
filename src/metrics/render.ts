// 指标渲染（统一三处重复：巡检日志摘要 / 工具输出详情 / 证据里的进程与百分比）。
//
// 为什么要集中？——之前同一件事算了三遍：
//   · patrol.ts 的 snapshotSummary（日志，紧凑一行）
//   · tools/index.ts 的 renderSnapshot（给模型看，多行详细）
//   · incident.ts 里内联的 GPU 百分比
// 而且 GPU 百分比的除零保护还不一致（一处有 memTotalMiB <= 0 判断，一处没有）。
// 模型看到的进程格式也不一致（证据里是 `pid 4242(lab, running)`，ps 工具里是表格）。
// 统一后：算法只有一处，格式由 style 参数决定。

import type { GpuUsage, MetricsSnapshot, ProcessInfo } from "./types.js";

/** GPU 显存占用百分比。集中在这里，避免各处重复实现（含除零保护）。 */
export function gpuMemPct(gpu: GpuUsage): number {
	return gpu.memTotalMiB <= 0 ? 0 : Math.round((gpu.memUsedMiB / gpu.memTotalMiB) * 100);
}

function deadCount(snapshot: MetricsSnapshot): number {
	return snapshot.processes.filter((p) => p.state === "dead" || p.state === "zombie").length;
}

/** 巡检日志的一行摘要：`磁盘[/data=96.0%] GPU0=95% 死进程:0 新OOM:0` */
export function formatSnapshotCompact(snapshot: MetricsSnapshot): string {
	const disk = snapshot.disks.map((d) => `${d.mount}=${d.usedPct.toFixed(1)}%`).join(" ");
	const gpu = snapshot.gpus.map((g) => `GPU${g.index}=${gpuMemPct(g)}%`).join(" ");
	return `磁盘[${disk}] ${gpu} 死进程:${deadCount(snapshot)} 新OOM:${snapshot.oomEvents.length}`;
}

/** 给模型/人看的详细快照（read_metrics 工具输出）。 */
export function formatSnapshotDetailed(snapshot: MetricsSnapshot): string {
	const lines: string[] = [];
	lines.push(`采集时刻: ${new Date(snapshot.at).toISOString()}（第 ${snapshot.tick} 拍）`);
	lines.push("磁盘:");
	for (const d of snapshot.disks) lines.push(`  ${d.mount} ${d.usedPct.toFixed(1)}%`);
	lines.push("GPU:");
	for (const g of snapshot.gpus) {
		lines.push(`  GPU${g.index} 显存 ${gpuMemPct(g)}% (${g.memUsedMiB}/${g.memTotalMiB} MiB), 利用率 ${g.utilPct}%`);
	}
	lines.push(`进程: 共 ${snapshot.processes.length} 个，已退出 ${deadCount(snapshot)} 个`);
	if (snapshot.oomEvents.length > 0) {
		lines.push("本拍新增 OOM:");
		for (const e of snapshot.oomEvents) lines.push(`  pid ${e.pid} ${e.cmd}`);
	}
	return lines.join("\n");
}

export interface ProcessFormatOptions {
	/** 按命令行子串或精确 pid 过滤；null/省略 = 全部 */
	filter?: string | null;
	/** 最多输出几行 */
	max?: number;
	/**
	 * compact: `pid 4242(lab, running) python train.py`   —— 证据/日志，紧凑
	 * table:   `pid 4242  lab  running  python train.py`   —— 工具输出，便于扫读
	 */
	style?: "compact" | "table";
	emptyText?: string;
}

/** 渲染进程列表（证据与 ps 工具共用）。 */
export function formatProcesses(list: readonly ProcessInfo[], options?: ProcessFormatOptions): string {
	const style = options?.style ?? "compact";
	const needle = options?.filter === null || options?.filter === undefined ? null : options.filter.trim();

	const matched =
		needle === null || needle === ""
			? list
			: list.filter((p) => p.cmd.includes(needle) || String(p.pid) === needle);

	const limited = options?.max === undefined ? matched : matched.slice(0, options.max);
	if (limited.length === 0) return options?.emptyText ?? "无匹配进程";

	return limited
		.map((p) =>
			style === "table"
				? `pid ${String(p.pid).padStart(6)} ${p.user.padEnd(8)} ${p.state.padEnd(8)} ${p.cmd}`
				: `pid ${p.pid}(${p.user}, ${p.state}) ${p.cmd}`,
		)
		.join(style === "table" ? "\n" : "；");
}
