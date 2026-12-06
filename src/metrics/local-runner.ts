// 本地命令执行器（local 数据源专用）。
//
// 与 SshCommandRunner 的区别：不经过 ssh，直接在本机 bash 执行。
// 命令仍然只来自本项目的硬编码常量 / 经白名单校验的日志路径，不接受模型输入。
//
// 为什么用 bash -lc 而不是 execFile 逐个 argv？
//   指标和日志的既有命令本来就是 POSIX 管道/条件表达式（journalctl ... | grep 等）；
//   复用同一套命令能保证 local 与 ssh 行为一致。命令串不含用户可注入内容。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CommandResult, CommandRunner } from "./ssh.js";

const execFileAsync = promisify(execFile);

export interface LocalCommandRunnerOptions {
	/** 单条命令超时（毫秒），默认 15s */
	timeoutMs?: number;
	/** shell 可执行文件，默认 bash */
	shell?: string;
	/** 单条命令输出上限，默认 4 MiB */
	maxBuffer?: number;
}

export class LocalCommandRunner implements CommandRunner {
	#timeoutMs: number;
	#shell: string;
	#maxBuffer: number;

	constructor(options: LocalCommandRunnerOptions = {}) {
		this.#timeoutMs = options.timeoutMs ?? 15_000;
		this.#shell = options.shell ?? "bash";
		this.#maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024;
	}

	async run(command: string): Promise<CommandResult> {
		try {
			const { stdout, stderr } = await execFileAsync(this.#shell, ["-lc", command], {
				timeout: this.#timeoutMs,
				maxBuffer: this.#maxBuffer,
			});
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
