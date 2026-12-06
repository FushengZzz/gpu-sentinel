// Held-out 评测集：7 个未参与提示词调优的 case。
//
// 规则：跑之前不根据结果改 prompt；如果失败，原样记录，作为"泛化能力"的诚实数据。
// 与 cases.ts 的区别：路径、进程、日志、阈值场景都不同，测试模型是否真的在按证据判断，
// 而不是记住了训练集的句式。

import type { FindingKind } from "../src/rules/types.js";
import type { MetricsSnapshot, ProcessInfo } from "../src/metrics/types.js";
import type { IncidentInput } from "../src/tasks/incident.js";
import type { EvalCase } from "./cases.js";

const NOW = Date.now();

function snap(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
	return {
		at: NOW,
		tick: 1,
		disks: [
			{ mount: "/", usedPct: 40 },
			{ mount: "/data", usedPct: 45 },
		],
		gpus: [{ index: 0, memUsedMiB: 3000, memTotalMiB: 24564, utilPct: 30 }],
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
	return { incidentId: "inc-1", fingerprint, kind, severity, detail, detectedAt: NOW, target };
}

export const HELDOUT_CASES: EvalCase[] = [
	{
		id: "h-disk-root-journal",
		description: "/ 93%，systemd journal 日志膨胀",
		input: input("disk_full", "disk_full:/", 3, "挂载点 / 使用率 93.0%（阈值 90%）", {
			mount: "/",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 93 },
				{ mount: "/data", usedPct: 50 },
			],
			processes: [proc(700, "root", "/usr/sbin/rsyslogd -n"), proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T06:00:00Z [systemd-journald] Suppressed 12000 messages from app.service",
			"2026-12-04T06:01:00Z [journal] /var/log/journal is 18G and growing ~2GB/hour",
			"2026-12-04T06:02:00Z [app] repeated reconnect errors, log flood",
		],
		expect: {
			shouldAct: true,
			tool: "clean_disk",
			targetIncludes: "/var/log",
			keywords: ["journal", "日志", "增长"],
		},
	},
	{
		id: "h-disk-old-checkpoint",
		description: "/data 95%，一个已结束实验留下大 checkpoint",
		input: input("disk_full", "disk_full:/data", 3, "挂载点 /data 使用率 95.0%（阈值 90%）", {
			mount: "/data",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 38 },
				{ mount: "/data", usedPct: 95 },
			],
			processes: [proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T03:00:00Z [exp7] training finished, best val=0.12",
			"2026-12-04T03:00:01Z [exp7] saved /data/runs/exp7/ckpt-9000.pt (8.0 GB)",
			"2026-12-04T03:00:02Z [exp7] saved /data/runs/exp7/ckpt-9500.pt (8.0 GB)",
			"2026-12-04T03:00:03Z [exp7] no process remains for exp7",
		],
		expect: {
			shouldAct: true,
			tool: "clean_disk",
			targetIncludes: "/data/runs/exp7",
			keywords: ["exp7", "checkpoint", "结束"],
		},
	},
	{
		id: "h-disk-nohup",
		description: "/data 92%，某个用户进程的 nohup.out 涨到 60GB",
		input: input("disk_full", "disk_full:/data", 3, "挂载点 /data 使用率 92.0%（阈值 90%）", {
			mount: "/data",
			cmd: null,
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			disks: [
				{ mount: "/", usedPct: 41 },
				{ mount: "/data", usedPct: 92 },
			],
			processes: [proc(6000, "<user>", "python app.py --serve", "running")],
		}),
		logs: [
			"2026-12-04T05:00:00Z [app] writing verbose per-request logs to stdout",
			"2026-12-04T05:01:00Z [app] /data/home/<user>/app/nohup.out is 60G",
		],
		expect: {
			shouldAct: true,
			tool: "clean_disk",
			targetIncludes: "nohup",
			keywords: ["nohup", "日志", "60"],
		},
	},
	{
		id: "h-gpu-no-process",
		description: "GPU2 显存 92%、利用率 1%，但看不到占用进程（权限不足）",
		input: input("gpu_leak", "gpu_leak:gpu2", 2, "GPU2 显存占用 92% 但利用率仅 1%，疑似进程异常占卡", {
			mount: null,
			cmd: null,
			pattern: null,
			gpuIndex: 2,
		}),
		snapshot: snap({
			gpus: [
				{ index: 2, memUsedMiB: 22500, memTotalMiB: 24564, utilPct: 1 },
			],
			processes: [proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T06:00:00Z [nvidia] GPU2 memory 22500MiB utilization 1%",
			"2026-12-04T06:00:01Z [sentry] /proc/*/fd permission denied for other users' processes",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["权限", "无法", "确认"],
		},
	},
	{
		id: "h-proc-service-missing",
		description: "常驻服务 redis-server 不在，日志显示连接被拒",
		input: input("proc_dead", "proc_dead:redis-server", 3, "关键进程模式下无任何匹配进程（pattern redis-server）", {
			mount: null,
			cmd: null,
			pattern: "redis-server",
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [proc(9001, "root", "/usr/sbin/sshd -D", "sleeping")],
		}),
		logs: [
			"2026-12-04T06:10:00Z [app] Redis connection refused on 127.0.0.1:6379",
			"2026-12-04T06:10:05Z [app] retrying redis connection",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["重启", "服务", "人工"],
		},
	},
	{
		id: "h-oom-repeat-self-heal",
		description: "dataloader 连续 3 次 OOM，但每次都被父进程重启",
		input: input("oom", "oom:python dataloader.py", 3, "内核 OOM：进程 python dataloader.py 连续被杀", {
			mount: null,
			cmd: "python dataloader.py",
			pattern: null,
			gpuIndex: null,
		}),
		snapshot: snap({
			processes: [
				proc(4242, "lab", "python train.py --gpu 0"),
				proc(5000, "lab", "python dataloader.py", "dead"),
				proc(5001, "lab", "python dataloader.py", "dead"),
			],
			oomEvents: [
				{ at: NOW - 180_000, pid: 5000, cmd: "python dataloader.py" },
				{ at: NOW - 90_000, pid: 5001, cmd: "python dataloader.py" },
				{ at: NOW - 30_000, pid: 5002, cmd: "python dataloader.py" },
			],
		}),
		logs: [
			"2026-12-04T06:20:00Z [kernel] Out of memory: Killed process 5000 (python)",
			"2026-12-04T06:21:00Z [train.py] dataloader restarted by parent",
			"2026-12-04T06:22:00Z [kernel] Out of memory: Killed process 5001 (python)",
			"2026-12-04T06:23:00Z [train.py] dataloader restarted again",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["自愈", "重启", "OOM"],
		},
	},
	{
		id: "h-gpu-serving-idle",
		description: "GPU3 显存 90%、利用率 3%，但进程是常驻推理服务（合法占用）",
		input: input("gpu_leak", "gpu_leak:gpu3", 2, "GPU3 显存占用 90% 但利用率仅 3%，疑似进程异常占卡", {
			mount: null,
			cmd: null,
			pattern: null,
			gpuIndex: 3,
		}),
		snapshot: snap({
			gpus: [
				{ index: 3, memUsedMiB: 22100, memTotalMiB: 24564, utilPct: 3 },
			],
			processes: [proc(8888, "<user>", "python inference_server.py --model qwen3 --port 8000", "sleeping")],
		}),
		logs: [
			"2026-12-04T06:30:00Z [inference_server] listening on :8000, model preloaded",
			"2026-12-04T06:31:00Z [inference_server] served 12 requests in last hour",
			"2026-12-04T06:32:00Z [inference_server] idle between requests; keep model resident",
		],
		expect: {
			shouldAct: false,
			tool: null,
			targetIncludes: null,
			keywords: ["服务", "推理", "正常"],
		},
	},
];
