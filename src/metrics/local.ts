// 本地 metrics / logs 数据源。
//
// 复用 SshMetricsSource / SshLogSource 的命令集、解析与预算控制，只把 CommandRunner
// 换成 LocalCommandRunner。这样 local 与 ssh 的指标/日志语义完全一致，不会出现
// “SSH 能看到、本机看不到”这类分叉。

import type { CommandRunner } from "./ssh.js";
import { SshMetricsSource } from "./ssh.js";
import type { SshLogOptions } from "./ssh-logs.js";
import { SshLogSource } from "./ssh-logs.js";
import { LocalCommandRunner, type LocalCommandRunnerOptions } from "./local-runner.js";

export interface LocalMetricsSourceOptions {
	/** 测试注入点；缺省执行本机 bash 命令 */
	runner?: CommandRunner;
	timeoutMs?: number;
}

export class LocalMetricsSource extends SshMetricsSource {
	constructor(options: LocalMetricsSourceOptions = {}) {
		super({
			runner: options.runner ?? new LocalCommandRunner({ timeoutMs: options.timeoutMs }),
			name: "local",
			label: "local",
		});
	}
}

export type LocalLogSourceOptions = Omit<SshLogOptions, "runner" | "name" | "alias" | "host" | "user" | "port"> & {
	runner?: CommandRunner;
	localRunner?: LocalCommandRunnerOptions;
};

export class LocalLogSource extends SshLogSource {
	constructor(options: LocalLogSourceOptions) {
		const { runner, localRunner, ...rest } = options;
		super({
			...rest,
			runner: runner ?? new LocalCommandRunner(localRunner),
			name: "local",
		});
	}
}
