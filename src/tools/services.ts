// systemd 服务重启的“只读检查 + 受控执行”。
//
// 设计边界（刻意保守）：
//   1. 只支持 systemd unit，不接任意进程/任意 shell；unit 名由配置声明并校验。
//   2. 只有“已停止/失败”才允许重启；正常退出（Result=success）绝不自动拉起。
//   3. 远端（SSH）目前只做只读 inspect，真正 restart 留给后续版本；
//      dryRun=false 时 LocalActionRunner 会拒绝 remote 计划，避免误动本机同名 unit。
//   4. 不把 unit 名拼进 shell：本地 execFile 传 argv；远端命令中的 unit 已通过白名单字符校验。

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { ServiceConfig } from "../config.js";
import type { CommandRunner } from "../metrics/ssh.js";

const execFileAsync = promisify(execFile);

export type ServiceState = "active" | "inactive" | "failed" | "unknown";

export type ServiceInspection = {
	state: ServiceState;
	subState: string;
	/** systemd 的 Result：success / exit-code / signal / timeout / ... */
	result: string;
	checkedAt: number;
};

export type RestartPlan = {
	serviceId: string;
	unit: string;
	scope: "system" | "user";
	state: ServiceState;
	subState: string;
	result: string;
	/** 绑定配置（unit/scope/restartOn/health）；配置变了必须重新审批 */
	recipeDigest: string;
	/** system scope 下是否用 sudo -n */
	sudo: boolean;
	startupGraceMs: number;
	remote: boolean;
};

export type RestartPlanResult =
	| { ok: true; plan: RestartPlan }
	| { ok: false; reason: string };

export interface ServiceController {
	readonly remote: boolean;
	/** 只读检查；传 ServiceConfig 或 RestartPlan 都只需要 unit/scope */
	inspect(target: { unit: string; scope: "system" | "user" }): Promise<ServiceInspection>;
	/** 仅执行 systemctl restart；健康检查由调用方/runner 负责 */
	restart(plan: RestartPlan): Promise<{ ok: boolean; detail: string }>;
	health(plan: RestartPlan): Promise<{ ok: boolean; detail: string }>;
}

// ---------- 纯函数 ----------

export function recipeDigest(service: ServiceConfig): string {
	const material = JSON.stringify({
		id: service.id,
		unit: service.unit,
		scope: service.scope,
		restartOn: service.restartOn,
		sudo: service.sudo ?? false,
		startupGraceMs: service.startupGraceMs,
		health: service.health,
	});
	return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function parseSystemdShow(stdout: string, at: number = Date.now()): ServiceInspection {
	const values = new Map<string, string>();
	for (const line of stdout.split("\n")) {
		const index = line.indexOf("=");
		if (index <= 0) continue;
		values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
	}
	const active = values.get("ActiveState") ?? "unknown";
	const state: ServiceState =
		active === "active" || active === "inactive" || active === "failed" ? active : "unknown";
	return {
		state,
		subState: values.get("SubState") ?? "",
		result: values.get("Result") ?? "",
		checkedAt: at,
	};
}

/**
 * 是否允许重启。
 *
 * “进程不存在”有两种：失败退出和正常结束。systemd 的 Result=success 表示后者，
 * 绝不能因为“现在没运行”就把它拉起来——训练/批处理正常结束就是这种形态。
 */
export function restartDecision(
	service: ServiceConfig,
	inspection: ServiceInspection,
): { ok: true } | { ok: false; reason: string } {
	if (!service.restartable) return { ok: false, reason: `服务 ${service.id} 未声明为可重启` };
	if (inspection.state === "active") {
		return { ok: false, reason: `服务 ${service.id} 当前仍在运行（${inspection.subState || "active"}），无需重启` };
	}
	if (inspection.state === "unknown") {
		return { ok: false, reason: `无法确认服务 ${service.id} 的状态（systemctl 返回 unknown）` };
	}
	if (inspection.result === "success") {
		return {
			ok: false,
			reason: `服务 ${service.id} 是正常退出（Result=success），不能自动重启；需要人判断是否应该重新启动`,
		};
	}
	if (!service.restartOn.includes(inspection.state)) {
		return {
			ok: false,
			reason: `服务 ${service.id} 当前状态 ${inspection.state} 不在允许重启的集合 [${service.restartOn.join(", ")}] 内`,
		};
	}
	return { ok: true };
}

/** 把服务配置 + 现场状态压成审批绑定的机器身份。 */
export function restartIdentity(plan: RestartPlan): string {
	return [
		`service:${plan.serviceId}`,
		`unit:${plan.unit}`,
		`state:${plan.state}`,
		`result:${plan.result}`,
		`recipe:${plan.recipeDigest}`,
	].join("|");
}

export function findService(services: readonly ServiceConfig[], id: string): ServiceConfig | null {
	return services.find((service) => service.id === id) ?? null;
}

/** 纯配置检查：真正的 systemd 状态检查在 planRestart 里做。 */
export function precheckRestart(
	serviceId: string,
	services: readonly ServiceConfig[],
): { ok: boolean; reason: string; subject: string; service: ServiceConfig | null } {
	const service = findService(services, serviceId);
	if (service === null) {
		const ids = services.map((item) => item.id).join(", ") || "（未配置任何服务）";
		return {
			ok: false,
			reason: `服务 ${serviceId} 不在允许重启清单内。允许：${ids}`,
			subject: "",
			service: null,
		};
	}
	if (!service.restartable) {
		return { ok: false, reason: `服务 ${service.id} 未声明为可重启`, subject: "", service };
	}
	return {
		ok: true,
		reason: "",
		subject: `${service.id}（unit ${service.unit}，scope ${service.scope}）`,
		service,
	};
}

// ---------- 本地 systemd ----------

function systemctlArgs(scope: "system" | "user", command: string[]): string[] {
	return scope === "user" ? ["--user", ...command] : command;
}

export class LocalSystemdServiceController implements ServiceController {
	readonly remote = false;

	async inspect(target: { unit: string; scope: "system" | "user" }): Promise<ServiceInspection> {
		return this.#inspectUnit(target.unit, target.scope);
	}

	async restart(plan: RestartPlan): Promise<{ ok: boolean; detail: string }> {
		const args = systemctlArgs(plan.scope, ["restart", plan.unit]);
		const useSudo = plan.sudo && plan.scope === "system";
		try {
			if (useSudo) {
				await execFileAsync("sudo", ["-n", "systemctl", ...args], { timeout: 30_000 });
			} else {
				await execFileAsync("systemctl", args, { timeout: 30_000 });
			}
			return {
				ok: true,
				detail: `已执行 ${useSudo ? "sudo -n " : ""}systemctl ${plan.scope === "user" ? "--user " : ""}restart ${plan.unit}`,
			};
		} catch (cause) {
			return {
				ok: false,
				detail: `${useSudo ? "sudo -n " : ""}systemctl restart ${plan.unit} 失败：${errorText(cause)}`,
			};
		}
	}

	async health(plan: RestartPlan): Promise<{ ok: boolean; detail: string }> {
		const inspection = await this.#inspectUnit(plan.unit, plan.scope);
		return {
			ok: inspection.state === "active",
			detail: `重启后 ActiveState=${inspection.state} SubState=${inspection.subState || "-"} Result=${inspection.result || "-"}`,
		};
	}

	async #inspectUnit(unit: string, scope: "system" | "user"): Promise<ServiceInspection> {
		try {
			const { stdout } = await execFileAsync(
				"systemctl",
				systemctlArgs(scope, ["show", unit, "--no-pager", "-p", "ActiveState", "-p", "SubState", "-p", "Result"]),
				{ timeout: 10_000 },
			);
			return parseSystemdShow(stdout);
		} catch (cause) {
			return { state: "unknown", subState: "", result: errorText(cause), checkedAt: Date.now() };
		}
	}
}

// ---------- SSH systemd（只读检查；执行留给后续版本） ----------

export class SshSystemdServiceController implements ServiceController {
	readonly remote = true;
	#runner: CommandRunner;

	constructor(runner: CommandRunner) {
		this.#runner = runner;
	}

	async inspect(target: { unit: string; scope: "system" | "user" }): Promise<ServiceInspection> {
		return this.#inspectUnit(target.unit, target.scope);
	}

	async restart(plan: RestartPlan): Promise<{ ok: boolean; detail: string }> {
		// unit 已通过配置字符白名单校验；scope 是枚举；sudo 只用于 system scope。
		const command =
			`${plan.sudo && plan.scope === "system" ? "sudo -n " : ""}` +
			`systemctl ${plan.scope === "user" ? "--user " : ""}restart ${plan.unit}`;
		const result = await this.#runner.run(command);
		if (result.code !== 0) {
			return {
				ok: false,
				detail: `远端 ${command} 失败（exit ${result.code}）：${result.stderr.trim().slice(0, 300)}`,
			};
		}
		return { ok: true, detail: `已远程执行 ${command}` };
	}

	async health(plan: RestartPlan): Promise<{ ok: boolean; detail: string }> {
		const inspection = await this.#inspectUnit(plan.unit, plan.scope);
		return {
			ok: inspection.state === "active",
			detail: `重启后 ActiveState=${inspection.state} SubState=${inspection.subState || "-"} Result=${inspection.result || "-"}`,
		};
	}

	async #inspectUnit(unit: string, scope: "system" | "user"): Promise<ServiceInspection> {
		// unit 已由 config 的字符白名单校验，不含 shell 元字符。
		const command =
			`systemctl ${scope === "user" ? "--user " : ""}show ${unit} --no-pager ` +
			"-p ActiveState -p SubState -p Result";
		const result = await this.#runner.run(command);
		if (result.code !== 0) {
			return { state: "unknown", subState: "", result: result.stderr.trim() || `exit ${result.code}`, checkedAt: Date.now() };
		}
		return parseSystemdShow(result.stdout);
	}
}

function errorText(cause: unknown): string {
	if (cause instanceof Error) return cause.message;
	if (typeof cause === "object" && cause !== null && "stderr" in cause) {
		return String((cause as { stderr?: unknown }).stderr ?? "");
	}
	return String(cause);
}
