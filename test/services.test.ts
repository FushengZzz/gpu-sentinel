// restart_service 的安全边界测试。
//
// 不依赖真实 systemd：控制器用假的，只验证“什么情况下允许重启、什么情况下拒绝、
// 审批计划里绑定什么身份、dry-run/远端是否真的不动系统”。

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServiceConfig } from "../src/config.js";
import type { MetricsSource } from "../src/metrics/types.js";
import {
	createActionExecutor,
	DryRunActionRunner,
	LocalActionRunner,
} from "../src/tools/actions.js";
import {
	parseSystemdShow,
	precheckRestart,
	recipeDigest,
	restartDecision,
	type RestartPlan,
	type ServiceController,
	type ServiceState,
} from "../src/tools/services.js";

const metrics: MetricsSource = {
	name: "fake",
	last: () => null,
	snapshot: async () => ({ at: 0, tick: 0, disks: [], gpus: [], processes: [], oomEvents: [] }),
};

function service(overrides: Partial<ServiceConfig> = {}): ServiceConfig {
	return {
		id: "redis",
		unit: "redis-server.service",
		scope: "system",
		watchPattern: "^redis-server",
		restartable: true,
		restartOn: ["failed"],
		startupGraceMs: 0,
		health: { kind: "systemd-active", timeoutMs: 1_000 },
		maxAttemptsPerIncident: 1,
		cooldownMs: 60_000,
		...overrides,
	};
}

function controllerWith(initial: ServiceState): ServiceController & { restarts: number } {
	let state = initial;
	const fake = {
		remote: false,
		restarts: 0,
		inspect: async () => ({
			state,
			subState: state === "failed" ? "failed" : state === "active" ? "running" : "dead",
			result: state === "failed" ? "exit-code" : "success",
			checkedAt: 1,
		}),
		restart: async (plan: RestartPlan) => {
			fake.restarts += 1;
			state = "active";
			return { ok: true, detail: `restarted ${plan.unit}` };
		},
		health: async () => ({ ok: state === "active", detail: "ActiveState=active" }),
	};
	return fake;
}

test("parseSystemdShow：解析 ActiveState/SubState/Result", () => {
	const parsed = parseSystemdShow("ActiveState=failed\nSubState=failed\nResult=exit-code\n", 123);
	assert.deepEqual(parsed, { state: "failed", subState: "failed", result: "exit-code", checkedAt: 123 });
});

test("restartDecision：运行中不重启；失败退出才重启", () => {
	const svc = service();
	assert.equal(
		restartDecision(svc, { state: "active", subState: "running", result: "success", checkedAt: 1 }).ok,
		false,
	);
	assert.equal(
		restartDecision(svc, { state: "failed", subState: "failed", result: "exit-code", checkedAt: 1 }).ok,
		true,
	);
});

test("restartDecision：Result=success 的正常退出绝不自动重启", () => {
	const svc = service({ restartOn: ["failed", "inactive"] });
	const decision = restartDecision(svc, { state: "inactive", subState: "dead", result: "success", checkedAt: 1 });
	assert.equal(decision.ok, false);
	assert.match(decision.reason, /正常退出/);
});

test("restartDecision：inactive 只有显式配置才允许；未知状态拒绝", () => {
	const inactive = { state: "inactive" as const, subState: "dead", result: "exit-code", checkedAt: 1 };
	assert.equal(restartDecision(service(), inactive).ok, false, "默认只重启 failed");
	assert.equal(restartDecision(service({ restartOn: ["failed", "inactive"] }), inactive).ok, true);

	const unknown = restartDecision(service(), { state: "unknown", subState: "", result: "", checkedAt: 1 });
	assert.equal(unknown.ok, false);
	assert.match(unknown.reason, /无法确认/);
});

test("precheckRestart：未配置/未声明可重启都拒绝", () => {
	const blocked = precheckRestart("redis", []);
	assert.equal(blocked.ok, false);
	assert.match(blocked.reason, /不在允许重启清单/);

	const disabled = precheckRestart("redis", [service({ restartable: false })]);
	assert.equal(disabled.ok, false);
	assert.match(disabled.reason, /未声明为可重启/);

	const ok = precheckRestart("redis", [service()]);
	assert.equal(ok.ok, true);
	assert.match(ok.subject, /unit redis-server\.service/);
});

test("planRestart：失败状态生成计划，recipe 绑定配置", async () => {
	const controller = controllerWith("failed");
	const executor = createActionExecutor(
		{ allowKillPatterns: [], cleanDirs: [] },
		new DryRunActionRunner(),
		() => metrics,
		undefined,
		{ services: [service()], controller },
	);
	const result = await executor.planRestart("redis", { incidents: [], now: 10_000, incidentId: "inc-1" });
	assert.equal(result.ok, true);
	if (!result.ok) return;
	assert.equal(result.plan.state, "failed");
	assert.equal(result.plan.recipeDigest, recipeDigest(service()));
	assert.match(result.plan.unit, /redis-server/);
});

test("planRestart：运行中不生成计划；冷却期/单张单次数上限都拦截", async () => {
	const active = controllerWith("active");
	const executor = createActionExecutor(
		{ allowKillPatterns: [], cleanDirs: [] },
		new DryRunActionRunner(),
		() => metrics,
		undefined,
		{ services: [service()], controller: active },
	);
	const running = await executor.planRestart("redis", { incidents: [], now: 10_000, incidentId: "inc-1" });
	assert.equal(running.ok, false);
	assert.match(running.reason, /仍在运行/);

	const failed = controllerWith("failed");
	const cooling = createActionExecutor(
		{ allowKillPatterns: [], cleanDirs: [] },
		new DryRunActionRunner(),
		() => metrics,
		undefined,
		{ services: [service()], controller: failed },
	);
	const incident = {
		id: "inc-1",
		actions: [{ tool: "restart_service(redis)", digest: "d", at: 9_000, result: "applied: ok", approvedBy: null }],
	} as never;
	const cooldown = await cooling.planRestart("redis", {
		incidents: [incident],
		now: 10_000,
		incidentId: "inc-2",
	});
	assert.equal(cooldown.ok, false);
	assert.match(cooldown.reason, /冷却期/);

	const maxed = await cooling.planRestart("redis", {
		incidents: [incident],
		now: 100_000,
		incidentId: "inc-1",
	});
	assert.equal(maxed.ok, false);
	assert.match(maxed.reason, /已尝试重启/);
});

test("DryRunActionRunner.restart：只描述，不执行", async () => {
	const plan: RestartPlan = {
		serviceId: "redis",
		unit: "redis-server.service",
		scope: "system",
		state: "failed",
		subState: "failed",
		result: "exit-code",
		recipeDigest: "abc",
		sudo: false,
		startupGraceMs: 0,
		remote: false,
	};
	const result = await new DryRunActionRunner().restart(plan);
	assert.equal(result.ok, true);
	assert.equal(result.applied, false);
	assert.match(result.detail, /dry-run/);
});

test("LocalActionRunner.restart：重新确认状态后执行，并做健康检查", async () => {
	const controller = controllerWith("failed");
	const runner = new LocalActionRunner(controller);
	const plan: RestartPlan = {
		serviceId: "redis",
		unit: "redis-server.service",
		scope: "system",
		state: "failed",
		subState: "failed",
		result: "exit-code",
		recipeDigest: "abc",
		sudo: false,
		startupGraceMs: 0,
		remote: false,
	};
	const result = await runner.restart(plan);
	assert.equal(result.ok, true);
	assert.equal(result.applied, true);
	assert.equal(controller.restarts, 1);
});

test("LocalActionRunner.restart：健康检查失败时 applied=true 且 needsHuman=true", async () => {
	const controller: ServiceController = {
		remote: false,
		inspect: async () => ({ state: "failed", subState: "failed", result: "exit-code", checkedAt: 1 }),
		restart: async () => ({ ok: true, detail: "restarted" }),
		health: async () => ({ ok: false, detail: "ActiveState=failed" }),
	};
	const runner = new LocalActionRunner(controller);
	const plan: RestartPlan = {
		serviceId: "redis",
		unit: "redis-server.service",
		scope: "system",
		state: "failed",
		subState: "failed",
		result: "exit-code",
		recipeDigest: "abc",
		sudo: false,
		startupGraceMs: 0,
		remote: false,
	};
	const result = await runner.restart(plan);
	assert.equal(result.ok, false);
	assert.equal(result.applied, true);
	assert.equal(result.needsHuman, true);
	assert.match(result.detail, /健康检查失败/);
});

test("LocalActionRunner.restart：远端计划拒绝执行（不会误动本机同名 unit）", async () => {
	const controller = controllerWith("failed");
	const runner = new LocalActionRunner(controller);
	const plan: RestartPlan = {
		serviceId: "redis",
		unit: "redis-server.service",
		scope: "system",
		state: "failed",
		subState: "failed",
		result: "exit-code",
		recipeDigest: "abc",
		sudo: false,
		startupGraceMs: 0,
		remote: true,
	};
	const result = await runner.restart(plan);
	assert.equal(result.ok, false);
	assert.equal(result.applied, false);
	assert.equal(controller.restarts, 0);
	assert.match(result.detail, /远端重启只能在 dry-run/);
});
