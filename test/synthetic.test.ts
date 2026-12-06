// synthetic 指标源单测（M1-T4 验收：按剧本产出快照；磁盘爬升到 95%）

import assert from "node:assert/strict";
import { test } from "node:test";
import { diskClimbScenario, loadMetricsScript, SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsSnapshot } from "../src/metrics/types.js";

async function collect(source: SyntheticMetricsSource, n: number): Promise<MetricsSnapshot[]> {
	const out: MetricsSnapshot[] = [];
	for (let i = 0; i < n; i++) out.push(await source.snapshot());
	return out;
}

function diskPct(snapshots: MetricsSnapshot[], mount = "/data"): number[] {
	return snapshots.map((s) => s.disks.find((d) => d.mount === mount)?.usedPct ?? Number.NaN);
}

test("diskClimbScenario：磁盘从 60 线性爬升到 95，单调不减", async () => {
	const source = new SyntheticMetricsSource(diskClimbScenario({ climbTicks: 10, holdTicks: 3 }));
	const snaps = await collect(source, 16); // 3 healthy + 10 climbing + 3 hold
	const pct = diskPct(snaps);
	assert.equal(pct[0], 60);
	assert.equal(pct[2], 60); // healthy 阶段保持
	assert.equal(pct[3], 60); // 爬升阶段第 0 拍 = 起点（插值进度 0）
	assert.ok(pct[4]! > 60 && pct[4]! < 95); // 第 1 拍起真正爬升
	assert.equal(pct[12], 95); // 爬升完成（3+10-1=12，索引从 0 起）
	assert.equal(pct[15], 95); // hold 保持
	for (let i = 1; i < pct.length; i++) assert.ok(pct[i]! >= pct[i - 1]!, `非单调：${pct[i - 1]} → ${pct[i]}`);
});

test("killProcesses：命中 cmd 正则的进程置 dead 且持久生效", async () => {
	const source = new SyntheticMetricsSource({
		base: { disks: [{ mount: "/", usedPct: 10 }], gpus: [], processes: [{ pid: 1, user: "lab", cmd: "python train.py", state: "running" }] },
		stages: [{ label: "kill", ticks: 2, killProcesses: ["train"] }],
		loop: false,
	});
	const s1 = await source.snapshot();
	assert.equal(s1.processes[0]?.state, "dead");
	const s2 = await source.snapshot();
	assert.equal(s2.processes[0]?.state, "dead");
});

test("oomAtTick：仅阶段首拍注入 OOM 事件", async () => {
	const source = new SyntheticMetricsSource({
		base: { disks: [{ mount: "/", usedPct: 10 }], gpus: [], processes: [] },
		stages: [{ label: "oom", ticks: 3, oomAtTick: [{ pid: 99, cmd: "python oom.py" }] }],
		loop: false,
	});
	const s1 = await source.snapshot();
	assert.equal(s1.oomEvents.length, 1);
	assert.equal(s1.oomEvents[0]?.pid, 99);
	const s2 = await source.snapshot();
	assert.equal(s2.oomEvents.length, 0);
});

test("确定性：同一剧本两次运行产出完全相同的磁盘序列", async () => {
	const script = diskClimbScenario({ climbTicks: 5, holdTicks: 2 });
	const a = diskPct(await collect(new SyntheticMetricsSource(script), 10));
	const b = diskPct(await collect(new SyntheticMetricsSource(script), 10));
	assert.deepEqual(a, b);
});

test("loop=true：播完重置回 base 重播", async () => {
	const script = diskClimbScenario({ climbTicks: 5, holdTicks: 2 });
	const source = new SyntheticMetricsSource(script);
	const snaps = await collect(source, 11); // 3+5+2=10 拍一圈，第 11 拍 = 新一圈第 1 拍
	const pct = diskPct(snaps);
	assert.equal(pct[10], pct[0]);
	assert.equal(snaps[10]?.tick, 10); // 全局 tick 单调递增
});

test("loadMetricsScript：JSON 校验错误可读", () => {
	assert.throws(() => loadMetricsScript("不存在/剧本.json"), /剧本文件读取\/解析失败/);
});
