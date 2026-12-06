// 高危动作工具（M3-T1）：kill_pid / clean_disk。
//
// ⚠️ 这两个工具是本项目里唯一能改变世界的地方。安全设计遵循三道防线：
//
//   ① 白名单（本文件）：参数必须先通过配置白名单，否则直接拒绝——连审批都不发起。
//      为什么？"误点批准"是人在回路里最常见的失误，所以不合法请求根本不该走到人面前。
//   ② 审批（src/approval/flow.ts）：人看到具体参数并批准，批准绑定目标身份快照。
//   ③ 执行前二次校验（本文件）：批准到执行之间可能有时间差，pid 会被系统复用
//      （审批时 4242 是 python train.py，执行时可能已是别人的进程）——必须重核。
//
// 另一条硬规则：**dryRun 默认 true**。不显式配置 "actions.dryRun": false 就只做模拟。
// 危险能力的默认值必须是关闭的（fail-safe），否则一次误配置就是生产事故。
//
// replay 语义：这两个工具都【不标 replay: "safe"】——副作用不可逆，
// 崩溃后必须报告 interrupted 让上层决策，绝不能自动重跑（否则可能杀两次）。

import type { MetricsSource } from "../metrics/types.js";
import type { CleanDir, ServiceConfig } from "../config.js";
import type { IncidentRecord, LedgerAction } from "../ledger.js";
import {
	formatBytes,
	planClean as buildCleanPlan,
	quarantine,
	type CleanPlan,
	type CleanPlanResult,
} from "./clean.js";
import type { RemoteCleanPlanner } from "./clean-ssh.js";
import {
	findService,
	precheckRestart,
	recipeDigest,
	restartDecision,
	type RestartPlan,
	type RestartPlanResult,
	type ServiceController,
} from "./services.js";

/** 会改变世界的动作类型；report_only 不在此列。 */
export type ActionTool = "kill_pid" | "clean_disk" | "restart_service";

// ---------- 动作执行器（可注入，测试与 dry-run 都靠它） ----------

export interface ActionResult {
	ok: boolean;
	/** 给人看的结果描述（进工具输出与台账） */
	detail: string;
	/** 是否真的执行了（false = dry-run 模拟） */
	applied: boolean;
	/** true = 已经尝试执行但结果需要人接手（例如重启后健康检查失败） */
	needsHuman?: boolean;
}

export interface ActionRunner {
	kill(pid: number): Promise<ActionResult>;
	/** 清理的单位是审批时锁定的清单（不是目录字符串） */
	clean(plan: CleanPlan): Promise<ActionResult>;
	/** 重启的单位是审批时锁定的服务计划（含 recipeDigest） */
	restart(plan: RestartPlan): Promise<ActionResult>;
}

/** dry-run 执行器：只描述"将会做什么"，绝不触碰系统。默认使用它。 */
export class DryRunActionRunner implements ActionRunner {
	async kill(pid: number): Promise<ActionResult> {
		return { ok: true, applied: false, detail: `[dry-run] 将向 pid ${pid} 发送 SIGTERM（未实际执行）` };
	}
	async clean(plan: CleanPlan): Promise<ActionResult> {
		const preview = plan.files
			.slice(0, 3)
			.map((file) => file.relPath)
			.join(", ");
		return {
			ok: true,
			applied: false,
			detail:
				`[dry-run] 将隔离 ${plan.files.length} 个文件 / ${formatBytes(plan.totalBytes)} 到 ${plan.quarantineDir}` +
				(preview === "" ? "" : `（例如 ${preview}${plan.files.length > 3 ? " …" : ""}）`),
		};
	}
	async restart(plan: RestartPlan): Promise<ActionResult> {
		return {
			ok: true,
			applied: false,
			detail:
				`[dry-run] 将对 service ${plan.serviceId} 执行 systemctl restart ${plan.unit}` +
				`（当前 state=${plan.state} result=${plan.result}；未实际执行）`,
		};
	}
}

/** 真实执行器：只在配置显式 dryRun:false 且参数通过全部校验后才会被调用。 */
export class LocalActionRunner implements ActionRunner {
	#serviceController: ServiceController | null;

	constructor(serviceController?: ServiceController) {
		this.#serviceController = serviceController ?? null;
	}

	async kill(pid: number): Promise<ActionResult> {
		try {
			process.kill(pid, "SIGTERM");
			return { ok: true, applied: true, detail: `已向 pid ${pid} 发送 SIGTERM` };
		} catch (cause) {
			return { ok: false, applied: false, detail: `kill 失败：${cause instanceof Error ? cause.message : String(cause)}` };
		}
	}

	async clean(plan: CleanPlan): Promise<ActionResult> {
		if (plan.remote === true) {
			// 远端清单里的路径只存在于 SSH 服务器；本地 rename 会误操作本机同名路径。
			// 远端执行（mv）尚未实现，fail-safe：只允许 dry-run。
			return {
				ok: false,
				applied: false,
				detail: "远端清理清单只能在 dry-run 下模拟；远端 mv 执行尚未实现，未做任何操作",
			};
		}
		// 不是 unlink，而是 rename 到同一文件系统下的隔离区：可人工移回，
		// 真正的永久清除留给独立的 purge 步骤（P1）。
		const result = await quarantine(plan);
		return { ok: result.ok, applied: result.applied, detail: result.detail };
	}

	async restart(plan: RestartPlan): Promise<ActionResult> {
		if (plan.remote) {
			// 与 clean 同理：远端 unit 只存在于 SSH 服务器，本机 systemctl 可能碰到同名服务。
			// 远端重启执行尚未实现，fail-safe：只允许 dry-run。
			return {
				ok: false,
				applied: false,
				detail: "远端重启只能在 dry-run 下模拟；远端 systemctl restart 尚未实现，未做任何操作",
			};
		}
		if (this.#serviceController === null) {
			return { ok: false, applied: false, detail: "未配置服务控制器，无法执行重启" };
		}
		// 批准到执行之间服务可能已经被人拉起；再核一次，避免把刚恢复的服务又重启一遍。
		const current = await this.#serviceController.inspect(plan);
		if (current.state === "active") {
			return { ok: false, applied: false, detail: `服务 ${plan.serviceId} 已处于 active，跳过重启` };
		}
		if (current.state === "unknown") {
			return { ok: false, applied: false, detail: `无法确认服务 ${plan.serviceId} 当前状态，拒绝执行` };
		}
		const restarted = await this.#serviceController.restart(plan);
		if (!restarted.ok) {
			return { ok: false, applied: false, detail: restarted.detail, needsHuman: true };
		}
		// 重启命令成功不等于服务可用；等启动窗口后做一次 systemd-active 健康检查。
		if (plan.startupGraceMs > 0) await sleep(plan.startupGraceMs);
		const health = await this.#serviceController.health(plan);
		return {
			ok: health.ok,
			// 即使健康检查失败，进程确实被重启过——applied 如实为 true，但 ok=false 让台账记 failed。
			applied: true,
			needsHuman: !health.ok,
			detail: health.ok ? `${restarted.detail}；${health.detail}` : `${restarted.detail}；健康检查失败：${health.detail}`,
		};
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- 校验辅助（纯函数，可单测） ----------

export interface ActionPolicy {
	/** 允许 kill 的命令行正则（空数组 = 禁止一切 kill） */
	allowKillPatterns: readonly string[];
	/** 允许清理的目录 */
	cleanDirs: readonly CleanDir[];
}

/** 判断命令行是否命中白名单。空白名单 → 一律不匹配（默认禁止）。 */
export function matchesAllowList(cmd: string, patterns: readonly string[]): boolean {
	for (const pattern of patterns) {
		try {
			if (new RegExp(pattern).test(cmd)) return true;
		} catch {
			// 非法正则由配置校验层拦截；这里防御性跳过
		}
	}
	return false;
}

/**
 * 判断路径是否落在允许清理的目录内。
 * 用路径前缀比较而不是字符串前缀：/data/scratch-other 不应匹配 /data/scratch。
 */
export function findCleanDir(path: string, dirs: readonly CleanDir[]): CleanDir | null {
	const normalized = normalizePath(path);
	for (const entry of dirs) {
		const root = normalizePath(entry.path);
		if (normalized === root || normalized.startsWith(`${root}/`)) return entry;
	}
	return null;
}

function normalizePath(path: string): string {
	// 统一分隔符：配置与提议路径在 Windows 上可能混用 \ 与 /，不统一会导致前缀比较失败。
	return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "") || "/";
}

// ---------- 统一预检（工具与审批门共用，避免两处判断不一致） ----------

export interface PrecheckResult {
	ok: boolean;
	/** 拒绝理由（ok=false 时） */
	reason: string;
	/** 通过时的目标描述（进审批卡片，帮人判断） */
	subject: string;
}

/**
 * 高危动作的前置检查：白名单 + 目标存在性。
 * 审批门在发卡片【之前】调用它（白名单外不发卡片）；工具在执行前再调用一次（TOCTOU 防护）。
 * 两处共用同一函数，才能保证"门放行的"与"工具接受的"完全一致。
 */
export function precheckAction(
	toolName: string,
	args: unknown,
	policy: ActionPolicy,
	metrics: MetricsSource,
): PrecheckResult {
	const record = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;

	if (toolName === "kill_pid") {
		const pid = record.pid;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
			return { ok: false, reason: "kill_pid 参数不合法", subject: "" };
		}
		const snapshot = metrics.last();
		if (snapshot === null) return { ok: false, reason: "尚无指标快照，无法核对进程身份", subject: "" };
		const proc = snapshot.processes.find((p) => p.pid === pid);
		if (proc === undefined) {
			return { ok: false, reason: `当前进程表中不存在 pid ${pid}（可能已退出，或 pid 已被复用）`, subject: "" };
		}
		if (!matchesAllowList(proc.cmd, policy.allowKillPatterns)) {
			return {
				ok: false,
				reason: `pid ${pid} 的命令行不在白名单内（当前：${proc.cmd}；允许模式：${policy.allowKillPatterns.join(", ") || "无"}）`,
				subject: "",
			};
		}
		return { ok: true, reason: "", subject: `pid ${pid}（${proc.user}, ${proc.state}）${proc.cmd}` };
	}

	if (toolName === "clean_disk") {
		const dir = record.dir;
		if (typeof dir !== "string" || dir.trim() === "") {
			return { ok: false, reason: "clean_disk 缺少目录参数", subject: "" };
		}
		const allowed = findCleanDir(dir, policy.cleanDirs);
		if (allowed === null) {
			const list = policy.cleanDirs.map((d) => d.path).join(", ") || "（未配置任何允许目录）";
			return { ok: false, reason: `目录 ${dir} 不在允许清单内。允许：${list}`, subject: "" };
		}
		// 注意：subject 用【请求的路径】而不是配置根——审批人看到的是"清哪个目录"，
		// 实际清单由 planClean 扫描这个路径生成（不会再被放大到配置根）。
		return {
			ok: true,
			reason: "",
			subject: `${dir.trim()}（允许根 ${allowed.path}，清理超过 ${allowed.minAgeDays} 天的文件）`,
		};
	}

	return { ok: false, reason: `未知高危工具 ${toolName}`, subject: "" };
}

// ---------- 供任务侧使用的执行器门面（M3 重构） ----------
//
// incident 的 apply 阶段需要"校验 + 身份快照 + 执行"三件事，
// 但它是按 (tool, target字符串) 调用的，而工具侧是 (tool, args对象)。
// 这个工厂把两种形态接起来，避免 harness 里内联一坨适配代码、
// 也保证"建议执行"与"工具调用"用的是同一套 precheck 与 runner。

export interface ServiceActionOptions {
	services: readonly ServiceConfig[];
	controller: ServiceController;
}

/** planRestart 需要的台账上下文：冷却/单张单次数限制都从已有动作记录推导。 */
export interface RestartContext {
	incidents: readonly IncidentRecord[];
	now: number;
	incidentId: string;
}

export interface ActionExecutorFacade {
	describeTarget(tool: ActionTool, target: string): string | null;
	precheck(tool: ActionTool, target: string): { ok: boolean; reason: string; subject: string };
	/** clean_disk：只读扫描请求的路径，生成审批清单（不推进任何状态） */
	planClean(target: string): Promise<CleanPlanResult>;
	/** restart_service：检查配置 + 冷却 + systemd 现场状态，生成审批计划 */
	planRestart(target: string, context: RestartContext): Promise<RestartPlanResult>;
	execute(tool: ActionTool, target: string, plan?: CleanPlan | RestartPlan): Promise<ActionResult>;
}

function isRealRestartAttempt(action: LedgerAction): boolean {
	// 只统计真正尝试过的重启；invalid_proposal / denied / expired / dry_run 不消耗冷却。
	return /^(applied|failed|unhealthy):/.test(action.result);
}

function restartAttempts(incidents: readonly IncidentRecord[], serviceId: string): LedgerAction[] {
	const tool = `restart_service(${serviceId})`;
	return incidents.flatMap((incident) => incident.actions).filter((action) => action.tool === tool && isRealRestartAttempt(action));
}

export function createActionExecutor(
	policy: ActionPolicy,
	runner: ActionRunner,
	getMetrics: () => MetricsSource,
	/** SSH 指标源时注入远端 clean 规划器；缺省走本地文件系统 */
	remoteCleanPlanner?: RemoteCleanPlanner,
	serviceOptions?: ServiceActionOptions,
): ActionExecutorFacade {
	return {
		describeTarget(tool, target) {
			if (tool === "clean_disk") return `dir ${target}`;
			if (tool === "restart_service") {
				const service = findService(serviceOptions?.services ?? [], target);
				return service === null ? null : `service ${service.id} | unit ${service.unit} | scope ${service.scope}`;
			}
			const pid = Number(target);
			const proc = getMetrics().last()?.processes.find((p) => p.pid === pid);
			return proc === undefined ? null : `pid ${proc.pid} | ${proc.user} | ${proc.cmd}`;
		},
		precheck(tool, target) {
			if (tool === "restart_service") {
				const check = precheckRestart(target, serviceOptions?.services ?? []);
				return { ok: check.ok, reason: check.reason, subject: check.subject };
			}
			const args = tool === "kill_pid" ? { pid: Number(target) } : { dir: target };
			return precheckAction(tool, args, policy, getMetrics());
		},
		async planClean(target) {
			const allowed = findCleanDir(target, policy.cleanDirs);
			if (allowed === null) {
				const list = policy.cleanDirs.map((entry) => entry.path).join(", ") || "（未配置任何允许目录）";
				return { ok: false, reason: `目录 ${target} 不在允许清单内。允许：${list}` };
			}
			// 扫描请求的路径（而不是 allowed.path）：/data/scratch/exp3 只会清 exp3。
			if (remoteCleanPlanner !== undefined) return remoteCleanPlanner(target, allowed);
			return buildCleanPlan(target, allowed);
		},
		async planRestart(target, context) {
			if (serviceOptions === undefined) {
				return { ok: false, reason: "未配置可重启服务（services）" };
			}
			const check = precheckRestart(target, serviceOptions.services);
			if (!check.ok || check.service === null) return { ok: false, reason: check.reason };
			const service = check.service;

			// 单张单最多 N 次：防止重复审批/重跑把同一服务反复拉起。
			const current = context.incidents.find((incident) => incident.id === context.incidentId);
			const currentAttempts = current === undefined
				? 0
				: current.actions.filter(
						(action) => action.tool === `restart_service(${service.id})` && isRealRestartAttempt(action),
					).length;
			if (currentAttempts >= service.maxAttemptsPerIncident) {
				return {
					ok: false,
					reason: `服务 ${service.id} 在本单已尝试重启 ${currentAttempts} 次（上限 ${service.maxAttemptsPerIncident}）`,
				};
			}
			// 跨单冷却：同一服务刚重启过就不允许再次重启，避免崩溃循环。
			const recent = restartAttempts(context.incidents, service.id).filter(
				(action) => action.at >= context.now - service.cooldownMs,
			);
			if (recent.length > 0) {
				return {
					ok: false,
					reason: `服务 ${service.id} 在冷却期内（最近一次 ${new Date(Math.max(...recent.map((a) => a.at))).toISOString()}）`,
				};
			}

			const inspection = await serviceOptions.controller.inspect(service);
			const decision = restartDecision(service, inspection);
			if (!decision.ok) return { ok: false, reason: decision.reason };
			const plan: RestartPlan = {
				serviceId: service.id,
				unit: service.unit,
				scope: service.scope,
				state: inspection.state,
				subState: inspection.subState,
				result: inspection.result,
				recipeDigest: recipeDigest(service),
				sudo: service.sudo ?? false,
				startupGraceMs: service.startupGraceMs,
				remote: serviceOptions.controller.remote,
			};
			return { ok: true, plan };
		},
		async execute(tool, target, plan) {
			if (tool === "kill_pid") return runner.kill(Number(target));
			if (tool === "restart_service") {
				if (plan === undefined || !("serviceId" in plan)) {
					return { ok: false, applied: false, detail: "缺少重启计划（必须先 planRestart）" };
				}
				// 执行前再核一次配置身份：checkpoint 里的计划不能被篡改成其他服务。
				const check = precheckRestart(target, serviceOptions?.services ?? []);
				if (!check.ok || check.service === null) {
					return { ok: false, applied: false, detail: `服务 ${target} 不在允许清单内` };
				}
				if (check.service.unit !== plan.unit || recipeDigest(check.service) !== plan.recipeDigest) {
					return { ok: false, applied: false, detail: "服务配置已变化，计划失效，需要重新审批" };
				}
				return runner.restart(plan);
			}
			// 执行前再核一次范围：清单可能来自 checkpoint，不能只信它自己的声称。
			const allowed = findCleanDir(target, policy.cleanDirs);
			if (allowed === null) return { ok: false, applied: false, detail: `目录 ${target} 不在允许清单内` };
			if (plan === undefined || !("files" in plan)) {
				return { ok: false, applied: false, detail: "缺少清理清单（必须先 planClean）" };
			}
			return runner.clean(plan);
		},
	};
}
