// 故障指纹生成（M1-T7）。
//
// 指纹的三条设计原则（见 docs/design.md §5.2）：
//   1. 稳定：同一问题在连续拍里必须得到同一字符串，否则聚合器无法累计；
//   2. 可区分：不同挂载点/不同进程/不同 GPU 是不同的问题，必须得到不同指纹；
//   3. 参数敏感：参数变了 → 指纹变了 → 天然成为"新问题"。
//      这条与 M3 审批"换参数就要重新审批"的语义在底层天然对齐，不需要额外机制。
//
// 格式 `kind:identifier`。只用于相等比较，任何代码都不要去 split 它。


/**
 * 命令行归一化：只取前两个 token（`python train.py --gpu 0 --seed 42` → `python train.py`）。
 * 为什么？参数里常带随机种子/批次号/时间戳，用完整命令行会让"同一个 OOM 问题"
 * 每次得到不同指纹，聚合永远凑不够次数。
 */
export function normalizeCmd(cmd: string): string {
	return cmd.trim().split(/\s+/).slice(0, 2).join(" ");
}

export function diskFingerprint(mount: string): string {
	return `disk_full:${mount}`;
}

/** 用配置里的 pattern 而非实际 cmd：pattern 是"运维的意图单元"，cmd 会随参数漂移。 */
export function procFingerprint(pattern: string): string {
	return `proc_dead:${pattern}`;
}

export function gpuFingerprint(index: number): string {
	return `gpu_leak:gpu${index}`;
}

export function oomFingerprint(cmd: string): string {
	return `oom:${normalizeCmd(cmd)}`;
}

