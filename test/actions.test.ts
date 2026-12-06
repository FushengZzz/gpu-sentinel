// 高危动作安全层测试（M3-T1；重构后模型不再直调工具，测试对象收敛到"执行前校验"）
//
// 现在留在这里的都是真正被执行路径使用的函数：
//   · precheckAction —— 白名单 + 目标存在性（apply 阶段调用）
//   · findCleanDir   —— 目录范围（按路径段匹配）
//   · matchesAllowList
//   · LocalActionRunner —— 真实执行器
//   · createActionExecutor —— 任务侧门面

import assert from "node:assert/strict";
import { test } from "node:test";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsScript } from "../src/metrics/synthetic.js";
import {
	createActionExecutor,
	DryRunActionRunner,
	findCleanDir,
	LocalActionRunner,
	matchesAllowList,
	precheckAction,
	type ActionRunner,
} from "../src/tools/actions.js";
import type { CleanPlan } from "../src/tools/clean.js";

const policy = {
	allowKillPatterns: ["^python .*train"],
	cleanDirs: [{ path: "/data/scratch", minAgeDays: 3 }],
};

function script(): MetricsScript {
	return {
		base: {
			disks: [{ mount: "/data", usedPct: 96 }],
			gpus: [],
			processes: [
				{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" },
				{ pid: 9001, user: "root", cmd: "/usr/sbin/sshd -D", state: "sleeping" },
			],
		},
		stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
		loop: true,
	};
}

async function readySource(): Promise<SyntheticMetricsSource> {
	const source = new SyntheticMetricsSource(script());
	await source.snapshot();
	return source;
}

// ---------- 白名单与目录（纯函数） ----------

test("matchesAllowList：空白名单一律不匹配（默认禁止）", () => {
	assert.equal(matchesAllowList("python train.py", []), false);
});

test("matchesAllowList：命中/未命中/非法正则都不抛错", () => {
	assert.equal(matchesAllowList("python train.py --gpu 0", policy.allowKillPatterns), true);
	assert.equal(matchesAllowList("/usr/sbin/sshd -D", policy.allowKillPatterns), false);
	assert.equal(matchesAllowList("anything", ["[bad"]), false);
});

test("findCleanDir：按路径段匹配，/data/scratch-other 不算 /data/scratch", () => {
	assert.ok(findCleanDir("/data/scratch", policy.cleanDirs));
	assert.ok(findCleanDir("/data/scratch/run3", policy.cleanDirs), "子目录允许");
	assert.equal(findCleanDir("/data/scratch-other", policy.cleanDirs), null, "前缀相似但不同目录必须拒绝");
	assert.equal(findCleanDir("/data/other", policy.cleanDirs), null);
});

test("findCleanDir：多余斜杠被归一化", () => {
	assert.ok(findCleanDir("/data//scratch///run1", policy.cleanDirs));
});

// ---------- precheckAction：白名单 + 目标存在性 ----------

test("precheckAction(kill_pid)：白名单内的存活进程 → 通过，subject 带身份", async () => {
	const source = await readySource();
	const check = precheckAction("kill_pid", { pid: 4242 }, policy, source);
	assert.equal(check.ok, true);
	assert.match(check.subject, /pid 4242/);
	assert.match(check.subject, /python train\.py/);
});

test("precheckAction(kill_pid)：白名单外的进程 → 拒绝（模型建议越界时挡在这里）", async () => {
	const source = await readySource();
	const check = precheckAction("kill_pid", { pid: 9001 }, policy, source);
	assert.equal(check.ok, false);
	assert.match(check.reason, /不在白名单/);
});

test("precheckAction(kill_pid)：进程不存在 → 拒绝", async () => {
	const source = await readySource();
	const check = precheckAction("kill_pid", { pid: 55555 }, policy, source);
	assert.equal(check.ok, false);
	assert.match(check.reason, /不存在|已被复用/);
});

test("precheckAction(kill_pid)：尚无快照 → 拒绝（不拿空数据做判断）", () => {
	const source = new SyntheticMetricsSource(script());
	const check = precheckAction("kill_pid", { pid: 4242 }, policy, source);
	assert.equal(check.ok, false);
	assert.match(check.reason, /尚无指标快照/);
});

test("precheckAction(clean_disk)：允许目录通过，越界拒绝", async () => {
	const source = await readySource();
	assert.equal(precheckAction("clean_disk", { dir: "/data/scratch/run3" }, policy, source).ok, true);
	const blocked = precheckAction("clean_disk", { dir: "/etc" }, policy, source);
	assert.equal(blocked.ok, false);
	assert.match(blocked.reason, /不在允许清单/);
});

test("precheckAction：参数缺失 → 拒绝并说明", async () => {
	const source = await readySource();
	assert.equal(precheckAction("kill_pid", {}, policy, source).ok, false);
	assert.equal(precheckAction("clean_disk", { dir: "  " }, policy, source).ok, false);
});

// ---------- 执行器 ----------

test("LocalActionRunner.kill：目标不存在时返回失败而不是抛异常", async () => {
	const result = await new LocalActionRunner().kill(999_999);
	assert.equal(result.ok, false);
	assert.match(result.detail, /kill 失败/);
});

function fakePlan(requested: string): CleanPlan {
	const file = {
		path: `${requested}/ckpt-1.pt`,
		relPath: "ckpt-1.pt",
		size: 100,
		mtimeMs: 0,
		ino: 1,
		dev: 1,
	};
	return {
		requested,
		scannedDir: requested,
		allowedRoot: "/data/scratch",
		files: [file],
		totalBytes: 100,
		digest: "d".repeat(64),
		quarantineDir: "/data/scratch/.sentry-trash/dddddddddddddddd",
		skipped: { tooYoung: 0, excluded: 0, nonRegular: 0, unreadable: 0, overLimit: 0, protectedNewest: 0 },
	};
}

test("DryRunActionRunner：只描述、不执行", async () => {
	const kill = await new DryRunActionRunner().kill(4242);
	assert.equal(kill.applied, false);
	assert.match(kill.detail, /dry-run/);

	const clean = await new DryRunActionRunner().clean(fakePlan("/data/scratch/run3"));
	assert.equal(clean.applied, false, "dry-run 隔离也不得移动文件");
	assert.match(clean.detail, /将隔离 1 个文件/);
});

// ---------- createActionExecutor（任务侧门面） ----------

function recordingRunner(): ActionRunner & { killed: number[]; cleaned: string[] } {
	const killed: number[] = [];
	const cleaned: string[] = [];
	return {
		killed,
		cleaned,
		kill: async (pid) => {
			killed.push(pid);
			return { ok: true, applied: true, detail: `killed ${pid}` };
		},
		clean: async (plan) => {
			cleaned.push(plan.requested);
			return { ok: true, applied: true, detail: `cleaned ${plan.requested}` };
		},
		restart: async (plan) => ({ ok: true, applied: true, detail: `restarted ${plan.serviceId}` }),
	};
}

test("createActionExecutor：clean 执行的是审批清单的请求路径，不再放大到配置根", async () => {
	const source = await readySource();
	const runner = recordingRunner();
	const executor = createActionExecutor(policy, runner, () => source);

	await executor.execute("kill_pid", "4242");
	assert.deepEqual(runner.killed, [4242]);

	const plan = fakePlan("/data/scratch/run3");
	await executor.execute("clean_disk", "/data/scratch/run3", plan);
	assert.deepEqual(runner.cleaned, ["/data/scratch/run3"], "清 run3 就只清 run3");
});

test("LocalActionRunner：拒绝远程 clean 清单（不会在本地误 rename 远端路径）", async () => {
	const plan = { ...fakePlan("/data/scratch/run3"), remote: true };
	const result = await new LocalActionRunner().clean(plan);
	assert.equal(result.ok, false);
	assert.equal(result.applied, false);
	assert.match(result.detail, /远端清理清单只能在 dry-run/);
});

test("DryRunActionRunner：远程清单照常描述（模拟不落盘）", async () => {
	const plan = { ...fakePlan("/data/scratch/run3"), remote: true };
	const result = await new DryRunActionRunner().clean(plan);
	assert.equal(result.applied, false);
	assert.match(result.detail, /将隔离/);
});

test("createActionExecutor：注入 remote planner 时优先使用", async () => {
	const source = await readySource();
	const calls: string[] = [];
	const executor = createActionExecutor(
		policy,
		new DryRunActionRunner(),
		() => source,
		async (target, allowed) => {
			calls.push(`${target}|${allowed.path}`);
			return { ok: true, plan: { ...fakePlan(target), remote: true } };
		},
	);
	const result = await executor.planClean("/data/scratch/run3");
	assert.equal(result.ok, true);
	assert.deepEqual(calls, ["/data/scratch/run3|/data/scratch"]);
	assert.equal(result.ok ? result.plan.remote : undefined, true);
});

test("createActionExecutor：clean 缺清单 → 拒绝，绝不猜测要删什么", async () => {
	const source = await readySource();
	const runner = recordingRunner();
	const executor = createActionExecutor(policy, runner, () => source);
	const result = await executor.execute("clean_disk", "/data/scratch/run3");
	assert.equal(result.ok, false);
	assert.match(result.detail, /缺少清理清单/);
	assert.deepEqual(runner.cleaned, []);
});

test("createActionExecutor：describeTarget 给出身份快照，进程不存在返回 null", async () => {
	const source = await readySource();
	const executor = createActionExecutor(policy, new DryRunActionRunner(), () => source);
	assert.match(executor.describeTarget("kill_pid", "4242") ?? "", /pid 4242 \| lab \| python train\.py/);
	assert.equal(executor.describeTarget("kill_pid", "55555"), null);
});

test("createActionExecutor：execute 对越界目录拒绝，不调用 runner", async () => {
	const source = await readySource();
	const runner = recordingRunner();
	const executor = createActionExecutor(policy, runner, () => source);
	const result = await executor.execute("clean_disk", "/etc", fakePlan("/etc"));
	assert.equal(result.ok, false);
	assert.deepEqual(runner.cleaned, [], "越界目录绝不能触达 runner");
});
