// 规则引擎与指纹聚合单测（M1-T7 验收）—— 表驱动，零 I/O、零框架依赖。
//
// 测试组织对应验收标准：
//   ① 抖动不升级  ② 持续异常升级  ③ 不同 mount 不同指纹  ④ 聚合状态可 JSON 往返

import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateOnce, emptyAggregatorState, validateAggregation, type AggregationConfig, type AggregatorState } from "../src/rules/aggregate.js";
import { evaluate, validateRuleConfig } from "../src/rules/engine.js";
import { normalizeCmd } from "../src/rules/fingerprint.js";
import type { Finding, RuleConfig } from "../src/rules/types.js";
import type { MetricsSnapshot } from "../src/metrics/types.js";

// ---------- 测试夹具 ----------

const baseConfig: RuleConfig = {
	diskFullPct: 90,
	watchProcesses: ["python.*train"],
};

/** 造一拍健康快照；用 overrides 精确改一部分，其余保持正常。 */
function snap(overrides: Partial<MetricsSnapshot> = {}): MetricsSnapshot {
	return {
		at: 0,
		tick: 0,
		disks: [{ mount: "/data", usedPct: 50 }],
		gpus: [{ index: 0, memUsedMiB: 8000, memTotalMiB: 24564, utilPct: 95 }],
		processes: [{ pid: 100, user: "lab", cmd: "python train.py --gpu 0", state: "running" }],
		oomEvents: [],
		...overrides,
	};
}

function finding(fp: string): Finding {
	return { kind: "disk_full", fingerprint: fp, severity: 2, detail: "test" };
}

// ---------- ① 规则引擎：健康态 ----------

test("规则引擎：健康快照零命中", () => {
	assert.deepEqual(evaluate(snap(), baseConfig), []);
});

// ---------- ② 规则引擎：磁盘 ----------

test("规则引擎：磁盘 91% → disk_full（severity 2）", () => {
	const [first, ...rest] = evaluate(snap({ disks: [{ mount: "/data", usedPct: 91 }] }), baseConfig);
	assert.equal(rest.length, 0);
	assert.equal(first?.kind, "disk_full");
	assert.equal(first?.severity, 2);
	assert.equal(first?.fingerprint, "disk_full:/data");
});

test("规则引擎：磁盘 96% → severity 升到 3", () => {
	const findings = evaluate(snap({ disks: [{ mount: "/data", usedPct: 96 }] }), baseConfig);
	assert.equal(findings[0]?.severity, 3);
});

test("规则引擎：恰好等于阈值即命中（>= 边界）", () => {
	const findings = evaluate(snap({ disks: [{ mount: "/data", usedPct: 90 }] }), baseConfig);
	assert.equal(findings.length, 1);
});

test("规则引擎：不同挂载点产生不同指纹（/data 满 ≠ / 满）", () => {
	const findings = evaluate(
		snap({
			disks: [
				{ mount: "/data", usedPct: 95 },
				{ mount: "/", usedPct: 92 },
			],
		}),
		baseConfig,
	);
	assert.equal(findings.length, 2);
	const fingerprints = findings.map((f) => f.fingerprint).sort();
	assert.deepEqual(fingerprints, ["disk_full:/", "disk_full:/data"]);
});

// ---------- ③ 规则引擎：关键进程 ----------

test("规则引擎：关键进程全部消失 → proc_dead（severity 3）", () => {
	const findings = evaluate(snap({ processes: [] }), baseConfig);
	assert.equal(findings.length, 1);
	assert.equal(findings[0]?.kind, "proc_dead");
	assert.equal(findings[0]?.severity, 3);
	assert.equal(findings[0]?.fingerprint, "proc_dead:python.*train");
	assert.match(findings[0]?.detail ?? "", /无任何匹配进程/);
});

test("聚合器：log_error 首条新错误立即升级，不等待 hitsNeeded", () => {
	const f: Finding = {
		kind: "log_error",
		fingerprint: "log_error:app:cuda_oom",
		severity: 3,
		detail: "CUDA OOM",
		target: { logSource: "app", logPattern: "cuda_oom" },
	};
	const result = aggregateOnce(emptyAggregatorState(), [f], 1_000, { windowMs: 180_000, hitsNeeded: 3 });
	assert.equal(result.escalations.length, 1);
	assert.equal(result.escalations[0]?.fingerprint, "log_error:app:cuda_oom");
});

test("规则引擎：servicePatterns 精确匹配时才带 serviceId", () => {
	const withService: RuleConfig = {
		...baseConfig,
		servicePatterns: [{ id: "redis", watchPattern: "python.*train" }],
	};
	const exact = evaluate(snap({ processes: [] }), withService);
	assert.equal(exact[0]?.target?.serviceId, "redis");

	const fuzzy = evaluate(snap({ processes: [] }), {
		...baseConfig,
		servicePatterns: [{ id: "redis", watchPattern: "python.*" }],
	});
	assert.equal(fuzzy[0]?.target?.serviceId, undefined, "pattern 不完全相同不能映射");
});

test("规则引擎：关键进程存在但已 dead → proc_dead", () => {
	const findings = evaluate(
		snap({ processes: [{ pid: 100, user: "lab", cmd: "python train.py", state: "dead" }] }),
		baseConfig,
	);
	assert.equal(findings.length, 1);
	assert.match(findings[0]?.detail ?? "", /全部不可用/);
});

test("规则引擎：关键进程存活（sleeping 也算活）→ 不报", () => {
	const findings = evaluate(
		snap({ processes: [{ pid: 100, user: "lab", cmd: "python train.py", state: "sleeping" }] }),
		baseConfig,
	);
	assert.deepEqual(findings, []);
});

test("规则引擎：配置非法正则 → validate 报错，evaluate 防御性跳过", () => {
	const bad: RuleConfig = { diskFullPct: 90, watchProcesses: ["[unclosed"] };
	const errors = validateRuleConfig(bad);
	assert.equal(errors.length, 1);
	assert.match(errors[0] ?? "", /正则非法/);
	assert.deepEqual(evaluate(snap(), bad), []); // 不抛错，只是不报
});

// ---------- ④ 规则引擎：GPU ----------

test("规则引擎：显存 95% + 利用率 2% → gpu_leak（占卡不干活）", () => {
	const findings = evaluate(
		snap({ gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }] }),
		baseConfig,
	);
	assert.equal(findings.length, 1);
	assert.equal(findings[0]?.kind, "gpu_leak");
	assert.equal(findings[0]?.fingerprint, "gpu_leak:gpu0");
});

test("规则引擎：显存 95% 但利用率 80%（正在训练）→ 不报", () => {
	const findings = evaluate(
		snap({ gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 80 }] }),
		baseConfig,
	);
	assert.deepEqual(findings, []);
});

test("规则引擎：多卡只报占卡不干活的那张，指纹按卡区分", () => {
	const findings = evaluate(
		snap({
			gpus: [
				{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 1 },
				{ index: 1, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 88 },
			],
		}),
		baseConfig,
	);
	assert.equal(findings.length, 1);
	assert.equal(findings[0]?.fingerprint, "gpu_leak:gpu0");
});

// ---------- ⑤ 规则引擎：OOM ----------

test("规则引擎：同 cmd 的多条 OOM 合并为一条 finding（降噪第一道闸）", () => {
	const findings = evaluate(
		snap({
			oomEvents: [
				{ at: 1, pid: 200, cmd: "python oom.py --seed 1" },
				{ at: 2, pid: 201, cmd: "python oom.py --seed 2" },
				{ at: 3, pid: 202, cmd: "python oom.py --seed 3" },
			],
		}),
		baseConfig,
	);
	assert.equal(findings.length, 1);
	assert.equal(findings[0]?.kind, "oom");
	assert.match(findings[0]?.detail ?? "", /共 3 次/);
});

test("规则引擎：不同 cmd 的 OOM 分开报", () => {
	const findings = evaluate(
		snap({
			oomEvents: [
				{ at: 1, pid: 200, cmd: "python a.py" },
				{ at: 2, pid: 201, cmd: "python b.py" },
			],
		}),
		baseConfig,
	);
	assert.equal(findings.length, 2);
});

test("指纹：命令行归一化只保留前两个 token（参数漂移不改指纹）", () => {
	assert.equal(normalizeCmd("python train.py --gpu 0 --seed 42"), "python train.py");
	assert.equal(normalizeCmd("  python   train.py  "), "python train.py");
});

// ---------- ⑥ 聚合器：抖动不升级 ----------

const aggCfg: AggregationConfig = { windowMs: 120_000, hitsNeeded: 3 };

test("聚合：抖动（命中-落空-命中-落空）永远不升级", () => {
	let state: AggregatorState = emptyAggregatorState();
	const pattern = [true, false, true, false, true, false, true];
	let escalatedCount = 0;
	for (let i = 0; i < pattern.length; i++) {
		const now = i * 60_000;
		const findings = pattern[i] ? [finding("disk_full:/data")] : [];
		const result = aggregateOnce(state, findings, now, aggCfg);
		state = result.state;
		escalatedCount += result.escalations.length;
	}
	assert.equal(escalatedCount, 0, "偶发命中不应升级");
});

// ---------- ⑦ 聚合器：持续异常升级，且只升级一次 ----------

test("聚合：连续 3 拍命中 → 恰好升级一次；继续命中不重复升级", () => {
	let state: AggregatorState = emptyAggregatorState();
	const escalations = [];
	for (let i = 0; i < 10; i++) {
		const result = aggregateOnce(state, [finding("disk_full:/data")], i * 60_000, aggCfg);
		state = result.state;
		escalations.push(...result.escalations);
	}
	assert.equal(escalations.length, 1, "持续故障只应开一张单");
	assert.equal(escalations[0]?.hitCount, 3);
	assert.equal(escalations[0]?.fingerprint, "disk_full:/data");
});

test("聚合：sustained 输出持续命中的指纹；升级那一拍不与 escalations 重复", () => {
	let state: AggregatorState = emptyAggregatorState();
	const r1 = aggregateOnce(state, [finding("f:1")], 0, aggCfg);
	const r2 = aggregateOnce(r1.state, [finding("f:1")], 60_000, aggCfg);
	assert.deepEqual(r2.sustained, [], "未升级前没有 sustained");
	const r3 = aggregateOnce(r2.state, [finding("f:1")], 120_000, aggCfg);
	assert.equal(r3.escalations.length, 1);
	assert.deepEqual(r3.sustained, [], "刚升级的一拍不重复出现在 sustained");
	const r4 = aggregateOnce(r3.state, [finding("f:1")], 180_000, aggCfg);
	assert.equal(r4.escalations.length, 0, "不重复升级");
	assert.equal(r4.sustained.length, 1, "持续命中应输出 sustained");
	assert.equal(r4.sustained[0]?.hitCount, 3, "窗口内命中数（0s 那条已滑出 120s 窗口）");
	const r5 = aggregateOnce(r4.state, [], 240_000, aggCfg);
	assert.deepEqual(r5.sustained, [], "本拍未命中就没有 sustained");
});

test("聚合：前 2 拍不升级，第 3 拍才升级", () => {
	let state: AggregatorState = emptyAggregatorState();
	const r1 = aggregateOnce(state, [finding("f:1")], 0, aggCfg);
	assert.equal(r1.escalations.length, 0);
	const r2 = aggregateOnce(r1.state, [finding("f:1")], 60_000, aggCfg);
	assert.equal(r2.escalations.length, 0);
	const r3 = aggregateOnce(r2.state, [finding("f:1")], 120_000, aggCfg);
	assert.equal(r3.escalations.length, 1);
});

// ---------- ⑧ 聚合器：恢复后可再次升级（新的一次故障事件） ----------

test("聚合：故障消失超过窗口后 track 被清除，再次出现重新计数并再次升级", () => {
	let state: AggregatorState = emptyAggregatorState();
	// 第一轮：连续 3 拍 → 升级
	for (let i = 0; i < 3; i++) state = aggregateOnce(state, [finding("f:1")], i * 60_000, aggCfg).state;
	assert.equal(state.tracks["f:1"]?.escalated, true);
	// 故障消失，静默足够久（超出窗口）→ track 被清除
	state = aggregateOnce(state, [], 300_000, aggCfg).state;
	state = aggregateOnce(state, [], 420_000, aggCfg).state;
	assert.equal(state.tracks["f:1"], undefined, "窗口内无命中即视为恢复");
	// 再次出现：重新需要 3 拍
	const r1 = aggregateOnce(state, [finding("f:1")], 480_000, aggCfg);
	assert.equal(r1.escalations.length, 0, "恢复后重新计数，不应立刻升级");
	state = r1.state;
	const r2 = aggregateOnce(state, [finding("f:1")], 540_000, aggCfg);
	const r3 = aggregateOnce(r2.state, [finding("f:1")], 600_000, aggCfg);
	assert.equal(r3.escalations.length, 1, "新的一次故障应能再次开单");
});

test("聚合：不同指纹独立计数互不影响", () => {
	let state: AggregatorState = emptyAggregatorState();
	state = aggregateOnce(state, [finding("a"), finding("b")], 0, aggCfg).state;
	state = aggregateOnce(state, [finding("a")], 60_000, aggCfg).state;
	const r3 = aggregateOnce(state, [finding("a"), finding("b")], 120_000, aggCfg);
	// a 命中 3 次 → 升级；b 只命中 2 次（0s, 120s）→ 不升级
	assert.equal(r3.escalations.length, 1);
	assert.equal(r3.escalations[0]?.fingerprint, "a");
});

// ---------- ⑨ 聚合器状态必须能进 checkpoint（M1-T8 前置条件） ----------

test("聚合状态可 JSON 往返（能进 checkpoint）且往返后行为一致", () => {
	let state: AggregatorState = emptyAggregatorState();
	state = aggregateOnce(state, [finding("f:1")], 0, aggCfg).state;
	state = aggregateOnce(state, [finding("f:1")], 60_000, aggCfg).state;

	// 模拟：写进 SQLite 的 checkpoint → 重启后读回
	const restored: AggregatorState = JSON.parse(JSON.stringify(state));
	assert.deepEqual(restored, state, "往返后状态不变");

	// 关键：往返后的状态继续累计，能正常升级（证明重启不会丢掉累计次数）
	const r = aggregateOnce(restored, [finding("f:1")], 120_000, aggCfg);
	assert.equal(r.escalations.length, 1, "重启后累计次数不丢失");
});

// ---------- ⑩ 配置陷阱校验 ----------

test("聚合配置校验：60s×3 需要 ≥180s 窗口（留一整拍余量）", () => {
	assert.equal(validateAggregation({ windowMs: 180_000, hitsNeeded: 3 }, 60_000), undefined);
	// 理论下限 120s 会被拒：实际拍间隔略大于 interval，最老命中会掉出边界（M1-T8 实测教训）
	const err = validateAggregation({ windowMs: 120_000, hitsNeeded: 3 }, 60_000);
	assert.ok(err !== undefined);
	assert.match(err, /聚合窗口过小/);
});

test("聚合配置校验：间隔 90s + 窗口 120s 不可达 → 明确报错", () => {
	const err = validateAggregation({ windowMs: 120_000, hitsNeeded: 3 }, 90_000);
	assert.ok(err !== undefined);
	assert.match(err, /聚合窗口过小/);
});

test("聚合配置校验：hitsNeeded=1 时无窗口约束；非法参数各自报错", () => {
	assert.equal(validateAggregation({ windowMs: 1, hitsNeeded: 1 }, 60_000), undefined);
	assert.match(validateAggregation({ windowMs: 0, hitsNeeded: 3 }, 60_000) ?? "", /aggregateWindowMs/);
	assert.match(validateAggregation({ windowMs: 120_000, hitsNeeded: 0 }, 60_000) ?? "", /aggregateHits/);
});

// ---------- ⑪ 分层拼装：合成源 → 规则引擎 → 聚合器 ----------
//
// 这个测试回答"三层真的能拼起来吗"：用真实的磁盘爬升剧本跑一遍完整巡检流水线，
// 不 mock 任何一层。M1-T8 把它接入巡逻任务时，行为已经完全确定。

test("集成：磁盘爬升剧本 → 规则命中 → 连续 3 拍升级（仅一次）", async () => {
	const { diskClimbScenario, SyntheticMetricsSource } = await import("../src/metrics/synthetic.js");
	const source = new SyntheticMetricsSource(diskClimbScenario({ climbTicks: 10, holdTicks: 3 }));

	let aggState: AggregatorState = emptyAggregatorState();
	const escalations: { tick: number; fingerprint: string }[] = [];
	const hitsByTick: number[] = [];

	// 16 拍 = healthy 3 + climbing 10 + hold 3
	for (let i = 0; i < 16; i++) {
		const snapshot = await source.snapshot();
		// 巡检每 60s 一拍：用 tick 造时间戳，与真实 runtime.now() 语义一致
		const now = i * 60_000;
		const findings = evaluate(snapshot, baseConfig);
		hitsByTick.push(findings.filter((f) => f.kind === "disk_full").length);
		const result = aggregateOnce(aggState, findings, now, aggCfg);
		aggState = result.state;
		for (const e of result.escalations) escalations.push({ tick: i, fingerprint: e.fingerprint });
	}

	// 磁盘 60→95：前 11 拍未达 90%，之后每拍命中（climbing 末 2 拍 + hold 3 拍 = 5 次命中）
	assert.equal(hitsByTick.slice(0, 11).reduce((a, b) => a + b, 0), 0, "达阈值前不应有命中");
	assert.equal(hitsByTick.reduce((a, b) => a + b, 0), 5, "达阈值后应有 5 拍命中");
	// 连续 3 拍命中后升级，且只升级一次
	assert.equal(escalations.length, 1, "整段剧本只应开一张单");
	assert.equal(escalations[0]?.fingerprint, "disk_full:/data");
});
