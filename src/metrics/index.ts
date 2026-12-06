// 指标源工厂：按配置选择实现。M1 只有合成源；SSH 源在 M2 接入。
//
// scriptPath 的意义：默认场景（diskClimbScenario）是给单测用的慢节奏剧本；
// 演示/故障注入需要一个"快进到磁盘满"的剧本，写成 JSON 外部文件，
// 改剧本不用改代码——这也是 M4 混沌测试的复用点（同一套剧本语义）。

import type { SentryConfig } from "../config.js";
import type { LogSource } from "./logs.js";
import { SyntheticLogSource } from "./logs.js";
import { SshMetricsSource } from "./ssh.js";
import { SshLogSource } from "./ssh-logs.js";
import { LocalLogSource, LocalMetricsSource } from "./local.js";
import { diskClimbScenario, loadMetricsScript, SyntheticMetricsSource } from "./synthetic.js";
import type { MetricsSource } from "./types.js";

function sshTargetLabel(ssh: NonNullable<SentryConfig["metrics"]["ssh"]>): string {
	return ssh.alias !== undefined && ssh.alias !== "" ? ssh.alias : `${ssh.user}@${ssh.host}:${ssh.port}`;
}

export function createMetricsSource(config: SentryConfig): MetricsSource {
	switch (config.metrics.source) {
		case "synthetic": {
			const scriptPath = config.metrics.synthetic?.scriptPath;
			if (scriptPath === undefined || scriptPath === "") {
				return new SyntheticMetricsSource(diskClimbScenario());
			}
			console.log(`[metrics] 使用剧本文件: ${scriptPath}`);
			return new SyntheticMetricsSource(loadMetricsScript(scriptPath));
		}
		case "ssh": {
			const ssh = config.metrics.ssh;
			if (ssh === undefined) throw new Error("metrics.source=ssh 但缺少 metrics.ssh 配置");
			console.log(`[metrics] SSH 采集: ${sshTargetLabel(ssh)}`);
			return new SshMetricsSource({ alias: ssh.alias, host: ssh.host, user: ssh.user, port: ssh.port });
		}
		case "local": {
			console.log("[metrics] 本地采集（df / nvidia-smi / ps / journalctl）");
			return new LocalMetricsSource();
		}
	}
}

/**
 * 日志源工厂：与指标源同源。
 *   synthetic → 预置日志；ssh → 配置的远端文件 + 内核日志。
 * 注意 last()/tail() 都是只读：诊断绝不能推进被观测对象的状态。
 */
export function createLogSource(config: SentryConfig): LogSource {
	if (config.metrics.source === "ssh") {
		const ssh = config.metrics.ssh;
		if (ssh === undefined) throw new Error("metrics.source=ssh 但缺少 metrics.ssh 配置");
		console.log(
			`[logs] SSH 日志: ${sshTargetLabel(ssh)}（源：${
				config.logs.sources.map((source) => source.name).join(", ") || "无"
			}）`,
		);
		return new SshLogSource({
			alias: ssh.alias,
			host: ssh.host,
			user: ssh.user,
			port: ssh.port,
			sources: config.logs.sources,
			maxTotalLines: config.logs.maxTotalLines,
			maxBytes: config.logs.maxBytes,
		});
	}
	if (config.metrics.source === "local") {
		console.log(`[logs] 本地日志（源：${config.logs.sources.map((source) => source.name).join(", ") || "无"}）`);
		return new LocalLogSource({
			sources: config.logs.sources,
			maxTotalLines: config.logs.maxTotalLines,
			maxBytes: config.logs.maxBytes,
		});
	}
	return new SyntheticLogSource();
}
