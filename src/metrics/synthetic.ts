// 合成指标源（M1-T4）。
// 目的：在接真实服务器（M2 的 SshSource）之前，用"剧本"驱动确定性、可复现的指标流，
// 让巡检/规则/分诊/混沌测试都能离线开发与测试。剧本支持：
//   - 分段（stage）：每段持续 ticks 个快照，带标签
//   - 磁盘线性爬升（fromPct → toPct）——验收要求"磁盘爬升到 95%"
//   - 杀进程（按 cmd 正则置 dead，持久生效）、加进程
//   - GPU 指标平移补丁
//   - 阶段首拍注入 OOM 事件
// 剧本可编程构造（diskClimbScenario）或从 JSON 文件加载（loadMetricsScript）。

import { readFileSync } from "node:fs";
import { arr, bool, compile, int, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import {
	type DiskUsage,
	type GpuUsage,
	type MetricsSnapshot,
	type MetricsSource,
	type OomEvent,
	type ProcessInfo,
} from "./types.js";

// ---------- 剧本类型 ----------

export interface ScriptStage {
	label: string;
	/** 本阶段持续多少个快照 */
	ticks: number;
	/** 磁盘补丁：fromPct 起步，toPct 缺省 = 保持 fromPct；跨 ticks 线性插值 */
	disks?: { mount: string; fromPct: number; toPct?: number }[];
	/** 阶段首拍追加进程 */
	addProcesses?: ProcessInfo[];
	/** 阶段首拍按 cmd 正则置 dead（持久生效） */
	killProcesses?: string[];
	/** 平移补丁 GPU 指标（无插值） */
	gpuPatch?: { index: number; memUsedMiB?: number; utilPct?: number }[];
	/** 阶段首拍注入 OOM 事件（仅该拍可见） */
	oomAtTick?: { pid: number; cmd: string }[];
}

export interface MetricsScript {
	base: { disks: DiskUsage[]; gpus: GpuUsage[]; processes: ProcessInfo[] };
	stages: ScriptStage[];
	/** 剧本播完是否回到开头重播（状态重置为 base）。默认 true */
	loop?: boolean;
}

// ---------- JSON 剧本校验 ----------

const processSchema = obj({
	pid: int({ minimum: 0 }),
	user: str(),
	cmd: str(),
	state: oneOf(["running", "sleeping", "dead", "zombie"]),
});

const stageSchema = obj({
	label: str(),
	ticks: int({ minimum: 1 }),
	disks: opt(arr(obj({ mount: str(), fromPct: num({ minimum: 0, maximum: 100 }), toPct: opt(num({ minimum: 0, maximum: 100 })) }))),
	addProcesses: opt(arr(processSchema)),
	killProcesses: opt(arr(str())),
	gpuPatch: opt(
		arr(obj({ index: int({ minimum: 0 }), memUsedMiB: opt(int({ minimum: 0 })), utilPct: opt(num({ minimum: 0, maximum: 100 })) })),
	),
	oomAtTick: opt(arr(obj({ pid: int({ minimum: 0 }), cmd: str() }))),
});

const scriptSchema = obj({
	base: obj({
		disks: arr(obj({ mount: str(), usedPct: num({ minimum: 0, maximum: 100 }) })),
		gpus: arr(
			obj({
				index: int({ minimum: 0 }),
				memUsedMiB: num({ minimum: 0 }),
				memTotalMiB: int({ minimum: 1 }),
				utilPct: num({ minimum: 0, maximum: 100 }),
			}),
		),
		processes: arr(processSchema),
	}),
	stages: arr(stageSchema),
	loop: opt(bool()),
});

type RawScript = Static<typeof scriptSchema>;

const scriptValidator = compile(scriptSchema, { coerce: true });

function formatErrors(errors: readonly { path: string; message: string }[]): string {
	return errors.map((e) => `  - ${e.path === "" ? "<根>" : e.path}: ${e.message}`).join("\n");
}

/** 从 JSON 文件加载剧本并校验；loop 缺省为 true。 */
export function loadMetricsScript(path: string): MetricsScript {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (cause) {
		throw new Error(`剧本文件读取/解析失败：${path}（${cause instanceof Error ? cause.message : String(cause)}）`);
	}
	const result = scriptValidator.parse(raw);
	if (!result.ok) {
		throw new Error(`剧本校验失败 ${path}（${result.errors.length} 处）：\n${formatErrors(result.errors)}`);
	}
	const value: RawScript = result.value;
	return { base: value.base, stages: value.stages, loop: value.loop ?? true };
}

// ---------- 便捷场景构造器 ----------

/** 验收场景：磁盘从 fromPct 线性爬升到 toPct（默认 60 → 95）。 */
export function diskClimbScenario(options?: {
	mount?: string;
	fromPct?: number;
	toPct?: number;
	climbTicks?: number;
	holdTicks?: number;
}): MetricsScript {
	const mount = options?.mount ?? "/data";
	const fromPct = options?.fromPct ?? 60;
	const toPct = options?.toPct ?? 95;
	const climbTicks = options?.climbTicks ?? 10;
	const holdTicks = options?.holdTicks ?? 3;
	return {
		base: {
			disks: [
				{ mount, usedPct: fromPct },
				{ mount: "/", usedPct: 45 },
			],
			gpus: [{ index: 0, memUsedMiB: 8000, memTotalMiB: 24564, utilPct: 95 }],
			processes: [{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" }],
		},
		stages: [
			{ label: "healthy", ticks: 3 },
			{ label: "disk-climbing", ticks: climbTicks, disks: [{ mount, fromPct, toPct }] },
			{ label: "disk-full-hold", ticks: holdTicks, disks: [{ mount, fromPct: toPct }] },
		],
		loop: true,
	};
}

// ---------- 引擎 ----------

/**
 * 合成指标源：每次 snapshot() 推进一拍。
 * 语义约定：
 *  - 首拍返回 stage[0] 的第 0 拍状态（先取值后推进）
 *  - 阶段首拍应用进入效果（杀/加进程、OOM 注入）
 *  - 磁盘补丁按 tickInStage/(ticks-1) 线性插值，保留两位小数
 *  - loop=true 时播完重置回 base 重播
 */
export class SyntheticMetricsSource implements MetricsSource {
	readonly name = "synthetic" as const;

	#script: MetricsScript;
	#clock: () => number;
	#last: MetricsSnapshot | null = null;
	#stageIndex = 0;
	#tickInStage = 0;
	#globalTick = 0;
	#exhausted = false;
	#disks: DiskUsage[] = [];
	#gpus: GpuUsage[] = [];
	#processes: ProcessInfo[] = [];

	constructor(script: MetricsScript, options?: { clock?: () => number }) {
		this.#script = script;
		this.#clock = options?.clock ?? Date.now;
		this.#resetToBase();
		for (const stage of script.stages) {
			for (const patch of stage.disks ?? []) {
				if (!this.#disks.some((d) => d.mount === patch.mount)) {
					throw new Error(`剧本校验失败：stage "${stage.label}" 的磁盘补丁指向不存在的挂载点 "${patch.mount}"`);
				}
			}
			for (const patch of stage.gpuPatch ?? []) {
				if (!this.#gpus.some((g) => g.index === patch.index)) {
					throw new Error(`剧本校验失败：stage "${stage.label}" 的 GPU 补丁指向不存在的卡 index=${patch.index}`);
				}
			}
		}
	}

	#resetToBase(): void {
		this.#disks = this.#script.base.disks.map((d) => ({ ...d }));
		this.#gpus = this.#script.base.gpus.map((g) => ({ ...g }));
		this.#processes = this.#script.base.processes.map((p) => ({ ...p }));
	}

	last(): MetricsSnapshot | null {
		return this.#last === null ? null : structuredClone(this.#last);
	}

	async snapshot(): Promise<MetricsSnapshot> {
		if (this.#exhausted) throw new Error("剧本已耗尽且 loop=false，无法继续产出快照");
		const stage: ScriptStage | undefined = this.#script.stages[this.#stageIndex];
		if (stage === undefined) throw new Error("内部错误：stageIndex 越界");

		const oomEvents: OomEvent[] = [];

		// 阶段首拍：进入效果
		if (this.#tickInStage === 0) {
			for (const pattern of stage.killProcesses ?? []) {
				const re = new RegExp(pattern);
				for (const proc of this.#processes) {
					if (proc.state !== "dead" && re.test(proc.cmd)) proc.state = "dead";
				}
			}
			for (const proc of stage.addProcesses ?? []) this.#processes.push({ ...proc });
			for (const ev of stage.oomAtTick ?? []) {
				oomEvents.push({ at: this.#clock(), pid: ev.pid, cmd: ev.cmd });
			}
		}

		// 磁盘线性插值
		const ticks = stage.ticks;
		const progress = ticks > 1 ? this.#tickInStage / (ticks - 1) : 1;
		for (const patch of stage.disks ?? []) {
			const disk = this.#disks.find((d) => d.mount === patch.mount);
			if (disk === undefined) continue; // 构造时已校验，防御性跳过
			const to = patch.toPct ?? patch.fromPct;
			disk.usedPct = Math.round((patch.fromPct + (to - patch.fromPct) * progress) * 100) / 100;
		}

		// GPU 平移补丁
		for (const patch of stage.gpuPatch ?? []) {
			const gpu = this.#gpus.find((g) => g.index === patch.index);
			if (gpu === undefined) continue;
			if (patch.memUsedMiB !== undefined) gpu.memUsedMiB = patch.memUsedMiB;
			if (patch.utilPct !== undefined) gpu.utilPct = patch.utilPct;
		}

		const snapshot: MetricsSnapshot = {
			at: this.#clock(),
			tick: this.#globalTick,
			disks: this.#disks.map((d) => ({ ...d })),
			gpus: this.#gpus.map((g) => ({ ...g })),
			processes: this.#processes.map((p) => ({ ...p })),
			oomEvents,
		};

		this.#last = snapshot;

		// 推进到下一拍
		this.#globalTick += 1;
		this.#tickInStage += 1;
		if (this.#tickInStage >= ticks) {
			this.#tickInStage = 0;
			this.#stageIndex += 1;
			if (this.#stageIndex >= this.#script.stages.length) {
				if (this.#script.loop) {
					this.#stageIndex = 0;
					this.#resetToBase();
				} else {
					this.#exhausted = true;
				}
			}
		}
		return snapshot;
	}
}
