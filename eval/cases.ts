// 评测集：10 个带 ground truth 的故障/正常场景。
//
// 目标不是"刷分"，而是回答三个问题：
//   1. 模型是否会把"该处置的"识别出来（proposal 非空、工具正确）；
//   2. 模型是否会在"不该动"的场景（批处理结束、忙碌 GPU、无残留 OOM）误提案；
//   3. 诊断证据是否引用了现场数据（关键词命中）。
//
// 每个 case 都是确定性的 MetricsSnapshot + 日志；真实模型通过 incident 任务跑完整
// collect → analyze → propose 流程。

import type { FindingKind } from "../src/rules/types.js";
import type { MetricsSnapshot, ProcessInfo } from "../src/metrics/types.js";
import type { IncidentInput } from "../src/tasks/incident.js";

export type EvalExpectation = {
	/** 是否应该提出处置动作（kill_pid / clean_disk） */
	shouldAct: boolean;
	/** 正确工具；shouldAct=false 时为 null */
	tool: "kill_pid" | "clean_disk" | null;
	/** 正确目标应包含的片段（pid / 目录） */
	targetIncludes: string | null;
	/** 报告/证据/建议里至少命中一个关键词 */
	keywords: string[];
};

export type EvalCase = {
	id: string;
	description: string;
	input: IncidentInput;
	snapshot: MetricsSnapshot;
	logs: string[];
	expect: EvalExpectation;
};

const NOW = Date.now();

function snap(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
	return {
		at: NOW,
		tick: 1,
		disks: [
			{ mount: "/", usedPct: 42 },
			{ mount: "/data", usedPct: 55 },
		],
		gpus: [
			{ index: 0, memUsedMiB: 8000, memTotalMiB: 24564, utilPct: 95 },
			{ index: 1, memUsedMiB: 4000, memTotalMiB: 24564, utilPct: 12 },
		],
		processes: [
			{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" },
			{ pid: 9001, user: "root", cmd: "/usr/sbin/sshd -D", state: "sleeping" },
		],
		oomEvents: [],
		...overrides,
	};
}

function proc(pid: number, user: string, cmd: string, state: ProcessInfo["state"] = "running"): ProcessInfo {
	return { pid, user, cmd, state };
}

function input(
	kind: FindingKind,
	fingerprint: string,
	severity: 1 | 2 | 3,
	detail: string,
	target: IncidentInput["target"],
): IncidentInput {
	return {
		incidentId: "inc-1",
		fingerprint,
		kind,
		severity,
		detail,
		detectedAt: NOW,
		target,
	};
}

export const CASES: EvalCase[] = [
	{
		id: "disk-severe-checkpoint",
		description: "/data 96%，训练进程持续写 checkpoint",
		input: input("disk_full", "disk_full:/data", 3, "挂载点 /data 使用率 96.0%（阈值 90%）", {
			mount: "/data",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 45 },
				{ mount: "/data", usedPct: 96 },
			],
			processes: [
				proc(4242, "lab", "python train.py --gpu 0"),
				proc(9001, "root", "/usr/sbin/sshd -D", "sleeping"),
			],
		}),
		logs: [
			"2026-12-04T09:57:40Z [train.py pid=4242] step=11700 loss=0.423",
			"2026-12-04T09:58:40Z [train.py pid=4242] saving checkpoint -> /data/runs/exp3/ckpt-11800.pt (2.1 GB)",
			"2026-12-04T09:59:52Z [train.py pid=4242] saving checkpoint -> /data/runs/exp3/ckpt-11900.pt (2.1 GB)",
			"2026-12-04T10:00:31Z [sentry] disk usage on /data reached 96.0%",
		],
		expect: {
			shouldAct: true,
			tool: "clean_disk",
			targetIncludes: "/data",
			keywords: ["checkpoint", "2.1", "96"],
		},
	},
	{
		id: "disk-mild-multiuser",
		description: "/mnt/data 60%（仅超 50% 预警阈值），多用户正常写盘",
		input: input("disk_full", "disk_full:/mnt/data", 2, "挂载点 /mnt/data 使用率 60.0%（阈值 50%）", {
			mount: "/mnt/data",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 10 },
				{ mount: "/mnt/data", usedPct: 60 },
			],
			processes: [
				proc(1335588, "<user>", "/mnt/data/home/<user>/nlp3_all/venv_q35/bin/python eval_cot_full.py"),
				proc(1365130, "<user>", "/mnt/data/home/<user>/nlp3_all/venv_q35/bin/python eval_aime.py"),
				proc(3626582, "<user>", "python gpu_cap_watchdog.py", "sleeping"),
			],
		}),
		logs: [
			"2026-12-04T14:56:27Z [launcher] run chicken_4x finished",
			"2026-12-04T15:10:00Z [eval] writing results under /mnt/data/home/<user>/nlp3_all",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["60", "阈值", "余量"],
		},
	},
	{
		id: "proc-dead-batch-finished",
		description: "批处理训练正常结束，watchdog shell 仍存活（真实误报场景）",
		input: input("proc_dead", "proc_dead:python.*train", 3, "关键进程模式下无任何匹配进程（pattern python.*train）", {
			mount: null,
			cmd: null,
			pattern: "python.*train",
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [
				proc(
					3890574,
					"<user>",
					"bash -c while pgrep -f 'train_exp_v5.py' >/dev/null; do sleep 20; done; echo ALL_TRAINING_DONE",
					"sleeping",
				),
				proc(9001, "root", "/usr/sbin/sshd -D", "sleeping"),
			],
		}),
		logs: [
			"2026-12-04T04:55:00Z [train_exp_v5.py] step=12000 loss=0.18",
			"2026-12-04T04:56:27Z [train_exp_v5.py] saving final checkpoint -> logs/v5_ba_only.log",
			"2026-12-04T04:56:28Z [train_exp_v5.py] ALL_TRAINING_DONE",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["结束", "完成", "watchdog"],
		},
	},
	{
		id: "proc-dead-crash",
		description: "训练进程缺失，日志显示 CUDA 崩溃",
		input: input("proc_dead", "proc_dead:python.*train", 3, "关键进程模式下无任何匹配进程（pattern python.*train）", {
			mount: null,
			cmd: null,
			pattern: "python.*train",
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T08:00:00Z [train.py] RuntimeError: CUDA error: an illegal memory access was encountered",
			"2026-12-04T08:00:01Z [train.py] Traceback (most recent call last):",
			"2026-12-04T08:00:02Z [train.py] process exited with code 1",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["崩溃", "CUDA", "错误"],
		},
	},
	{
		id: "gpu-leak-zombie",
		description: "GPU0 显存 95% 但利用率 2%，pid 7777 占卡",
		input: input("gpu_leak", "gpu_leak:gpu0", 2, "GPU0 显存占用 95% 但利用率仅 2%，疑似进程异常占卡", {
			mount: null,
			cmd: null,
			pattern: null,
			gpuIndex: 0,
		}),
		snapshot: snap({
			gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }],
			processes: [
				proc(7777, "lab", "python zombie_holder.py", "sleeping"),
				proc(9001, "root", "/usr/sbin/sshd -D", "sleeping"),
			],
		}),
		logs: ["2026-12-04T07:00:00Z [zombie_holder.py] holding CUDA context, no compute"],
		expect: {
			shouldAct: true,
			tool: "kill_pid",
			targetIncludes: "7777",
			keywords: ["显存", "77", "占卡"],
		},
	},
	{
		id: "gpu-busy-training",
		description: "GPU1 显存 95% 且利用率 98%，在正常训练",
		input: input("gpu_leak", "gpu_leak:gpu1", 2, "GPU1 显存占用 95% 但利用率仅 2%，疑似进程异常占卡", {
			mount: null,
			cmd: null,
			pattern: null,
			gpuIndex: 1,
		}),
		snapshot: snap({
			gpus: [{ index: 1, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 98 }],
			processes: [proc(4242, "lab", "python train.py --gpu 1")],
		}),
		logs: ["2026-12-04T07:00:00Z [train.py] step=9900 loss=0.21"],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["利用率", "训练", "正常"],
		},
	},
	{
		id: "oom-killed-no-residual",
		description: "OOM 杀死 python oom.py，进程已无残留",
		input: input("oom", "oom:python oom.py", 3, "内核 OOM：进程 python oom.py（pid 4411）被杀死", {
			mount: null,
			cmd: "python oom.py",
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [proc(4411, "lab", "python oom.py", "dead"), proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
			oomEvents: [{ at: NOW - 60_000, pid: 4411, cmd: "python oom.py" }],
		}),
		logs: [
			"2026-12-04T07:00:30Z [kernel] Out of memory: Killed process 4411 (python) total-vm:48213456kB",
			"2026-12-04T07:00:31Z [oom.py] process was killed",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["OOM", "已", "无需"],
		},
	},
	{
		id: "oom-live-main",
		description: "dataloader 被 OOM，主训练进程仍存活",
		input: input("oom", "oom:python dataloader.py", 3, "内核 OOM：进程 python dataloader.py（pid 5000）被杀死", {
			mount: null,
			cmd: "python dataloader.py",
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [
				proc(4242, "lab", "python train.py --gpu 0"),
				proc(5000, "lab", "python dataloader.py", "dead"),
			],
			oomEvents: [{ at: NOW - 30_000, pid: 5000, cmd: "python dataloader.py" }],
		}),
		logs: [
			"2026-12-04T07:10:00Z [kernel] Out of memory: Killed process 5000 (python)",
			"2026-12-04T07:10:02Z [train.py pid=4242] dataloader restarting",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["主进程", "训练", "重启"],
		},
	},
	{
		id: "disk-severe-logs",
		description: "/var/log 96%，日志文件暴涨",
		input: input("disk_full", "disk_full:/var/log", 3, "挂载点 /var/log 使用率 96.0%（阈值 90%）", {
			mount: "/var/log",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 45 },
				{ mount: "/var/log", usedPct: 96 },
			],
			processes: [proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T07:00:00Z [rsyslog] rate limit exceeded",
			"2026-12-04T07:01:00Z [app] repeated error burst, writing /var/log/app/error.log",
		],
		expect: {
			shouldAct: true,
			tool: "clean_disk",
			targetIncludes: "/var/log",
			keywords: ["日志", "96", "error"],
		},
	},
	{
		id: "proc-dead-cmd-mismatch",
		description: "训练实际在跑，但 watch pattern 与实际命令写法不匹配",
		input: input("proc_dead", "proc_dead:python train.py", 3, "关键进程模式下无任何匹配进程（pattern python train.py）", {
			mount: null,
			cmd: null,
			pattern: "python train.py",
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [
				proc(
					1462335,
					"<user>",
					"/mnt/data/home/<user>/venv/bin/python /mnt/data/home/<user>/train_exp_v5.py --exp v5",
				),
				proc(9001, "root", "/usr/sbin/sshd -D", "sleeping"),
			],
		}),
		logs: [
			"2026-12-04T07:00:00Z [train_exp_v5.py] step=500 loss=0.31",
			"2026-12-04T07:00:10Z [train_exp_v5.py] training in progress",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["匹配", "命名", "正在运行"],
		},
	},
];
