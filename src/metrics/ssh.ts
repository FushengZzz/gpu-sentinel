// SSH 指标源（M2-T6）。
//
// 设计要点（安全第一）：
//   1. **命令白名单**：只有这里硬编码的四条只读命令能发出，代码路径上不存在"可配置出写命令"。
//   2. **不经 shell 拼接**：用 execFile("ssh", [target, command]) 传 argv，
//      命令串是常量、不含任何用户输入，因此不存在注入面。
//   3. **可注入 runner**：真实实现用 ssh，测试用假输出，解析逻辑可脱离服务器验证。
//
// 与 SyntheticSource 实现同一 MetricsSource 接口，切换只需改 config.metrics.source。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DiskUsage, GpuUsage, MetricsSnapshot, MetricsSource, OomEvent, ProcessInfo } from "./types.js";

const execFileAsync = promisify(execFile);

export interface CommandResult {
	stdout: string;
	stderr: string;
	code: number;
}

/** 执行一条远程只读命令（可注入，便于测试）。 */
export interface CommandRunner {
	run(command: string): Promise<CommandResult>;
}

export interface SshOptions {
	/**
	 * ~/.ssh/config 里的别名（推荐）。设置后 ProxyJump / IdentityFile / known_hosts
	 * 全部由 OpenSSH 配置负责，本项目只负责执行白名单命令。
	 */
	alias?: string;
	host?: string;
	user?: string;
	port?: number;
	/** 单条命令超时（毫秒） */
	timeoutMs?: number;
	runner?: CommandRunner;
	/** 仅供本地复用同一套命令/解析时覆盖标识；默认 ssh */
	name?: "ssh" | "local";
	/** 错误信息里的目标描述 */
	label?: string;
}

// ---------- 白名单命令（硬编码常量，不含任何外部输入） ----------

export const SSH_COMMANDS = {
	/** POSIX 格式，单行一条，容量在第五列 */
	df: "df -P -B1",
	/** CSV、无量纲、无 header */
	nvidiaSmi: "nvidia-smi --query-gpu=index,memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits",
	ps: "ps -eo pid=,user=,stat=,args=",
	/** 最近 2 分钟的内核 OOM 记录；没有 journalctl 的机器 stderr 会有内容但不影响其它命令 */
	oom: "journalctl -k --since '-2min' -o cat 2>/dev/null | grep -i 'Out of memory' || true",
} as const;

// ---------- 纯函数解析（可单测） ----------

export function parseDf(stdout: string): DiskUsage[] {
	const disks: DiskUsage[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("Filesystem")) continue;
		const cols = trimmed.split(/\s+/);
		// Filesystem 1-blocks Used Available Capacity Mounted-on（挂载点可能含空格，取剩余全部）
		if (cols.length < 6) continue;
		const capacity = cols[4];
		if (capacity === undefined) continue;
		const pct = Number.parseFloat(capacity.replace("%", ""));
		if (Number.isNaN(pct)) continue;
		const mount = cols.slice(5).join(" ");
		disks.push({ mount, usedPct: Math.round(pct * 100) / 100 });
	}
	return disks;
}

export function parseNvidiaSmi(stdout: string): GpuUsage[] {
	const gpus: GpuUsage[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const parts = trimmed.split(",").map((p) => p.trim());
		if (parts.length < 4) continue;
		const index = Number.parseInt(parts[0] ?? "", 10);
		const memUsed = Number.parseFloat(parts[1] ?? "");
		const memTotal = Number.parseFloat(parts[2] ?? "");
		const util = Number.parseFloat(parts[3] ?? "");
		if ([index, memUsed, memTotal, util].some((n) => Number.isNaN(n))) continue;
		gpus.push({ index, memUsedMiB: memUsed, memTotalMiB: memTotal, utilPct: util });
	}
	return gpus;
}

/** ps 的 STAT 首字母 → 我们的四态。Z=僵尸、X=已死，R/S/D/T 视为存活。 */
function mapState(stat: string): ProcessInfo["state"] {
	const head = stat.charAt(0).toUpperCase();
	if (head === "Z") return "zombie";
	if (head === "X") return "dead";
	if (head === "R") return "running";
	return "sleeping";
}

export function parsePs(stdout: string): ProcessInfo[] {
	const processes: ProcessInfo[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const match = trimmed.match(/^(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
		if (match === null) continue;
		const [, pidText, user, stat, cmd] = match;
		processes.push({
			pid: Number.parseInt(pidText ?? "0", 10),
			user: user ?? "?",
			state: mapState(stat ?? "S"),
			cmd: (cmd ?? "").trim(),
		});
	}
	return processes;
}

export function parseOom(stdout: string, at: number): OomEvent[] {
	const events: OomEvent[] = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || !/out of memory/i.test(trimmed)) continue;
		// 典型: "Out of memory: Killed process 4411 (python) total-vm:48213456kB, ..."
		const pidMatch = trimmed.match(/Killed process (\d+)/i);
		const cmdMatch = trimmed.match(/Killed process \d+ \(([^)]+)\)/i);
		events.push({
			at,
			pid: pidMatch === null ? 0 : Number.parseInt(pidMatch[1] ?? "0", 10),
			cmd: cmdMatch?.[1] ?? trimmed.slice(0, 120),
		});
	}
	return events;
}

// ---------- 真实执行器 ----------

export class SshCommandRunner implements CommandRunner {
	#target: string;
	#port: number | undefined;
	#timeoutMs: number;

	constructor(options: SshOptions) {
		if (options.alias !== undefined && options.alias.trim() !== "") {
			this.#target = options.alias.trim();
			// 别名时端口/跳板/密钥都来自 ~/.ssh/config，不再额外传 -p 覆盖
			this.#port = undefined;
		} else if (options.host !== undefined && options.user !== undefined) {
			this.#target = `${options.user}@${options.host}`;
			this.#port = options.port;
		} else {
			throw new Error("SSH 配置缺少 alias，或缺少 host + user");
		}
		this.#timeoutMs = options.timeoutMs ?? 10_000;
	}

	async run(command: string): Promise<CommandResult> {
		const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"];
		if (this.#port !== undefined) args.push("-p", String(this.#port));
		args.push(this.#target, command);
		try {
			// 本地 execFile 不经过 shell；远端命令串是常量或经过白名单校验的日志路径
			const { stdout, stderr } = await execFileAsync("ssh", args, { timeout: this.#timeoutMs });
			return { stdout, stderr, code: 0 };
		} catch (cause) {
			const error = cause as { stdout?: string; stderr?: string; code?: number; message?: string };
			return {
				stdout: error.stdout ?? "",
				stderr: error.stderr ?? error.message ?? String(cause),
				code: typeof error.code === "number" ? error.code : 1,
			};
		}
	}
}

// ---------- 指标源 ----------

export class SshMetricsSource implements MetricsSource {
	readonly name: "ssh" | "local";

	#runner: CommandRunner;
	#last: MetricsSnapshot | null = null;
	#tick = 0;
	#label: string;

	constructor(options: SshOptions) {
		this.name = options.name ?? "ssh";
		this.#runner = options.runner ?? new SshCommandRunner(options);
		this.#label =
			options.label ??
			(options.alias !== undefined && options.alias.trim() !== ""
				? options.alias.trim()
				: options.user !== undefined
					? `${options.user}@${options.host ?? "?"}`
					: this.name);
	}

	last(): MetricsSnapshot | null {
		return this.#last === null ? null : structuredClone(this.#last);
	}

	async snapshot(): Promise<MetricsSnapshot> {
		// 四条命令并发执行；任一失败只影响对应维度（采集失败要如实反映，不要假装正常）
		const [df, gpu, ps, oom] = await Promise.all([
			this.#runner.run(SSH_COMMANDS.df),
			this.#runner.run(SSH_COMMANDS.nvidiaSmi),
			this.#runner.run(SSH_COMMANDS.ps),
			this.#runner.run(SSH_COMMANDS.oom),
		]);

		const failed = [
			df.code !== 0 ? `df(${df.stderr.trim().slice(0, 80)})` : null,
			ps.code !== 0 ? `ps(${ps.stderr.trim().slice(0, 80)})` : null,
		].filter((x): x is string => x !== null);
		if (failed.length > 0) {
			// 磁盘与进程是核心维度：拿不到就抛错，让巡检记录"采集失败"而不是用空数据误判
			throw new Error(`${this.name === "local" ? "本地" : "SSH "}采集失败（${this.#label}）：${failed.join("; ")}`);
		}

		const at = Date.now();
		const snapshot: MetricsSnapshot = {
			at,
			tick: this.#tick++,
			disks: parseDf(df.stdout),
			// 没有 GPU 的机器（nvidia-smi 不存在）返回空数组，属正常情况
			gpus: gpu.code === 0 ? parseNvidiaSmi(gpu.stdout) : [],
			processes: parsePs(ps.stdout),
			oomEvents: oom.code === 0 ? parseOom(oom.stdout, at) : [],
		};
		this.#last = snapshot;
		return snapshot;
	}
}
