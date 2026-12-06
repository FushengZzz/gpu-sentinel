// 只读工具集测试（M2-T4）
//
// 两层：
//   ① 工具行为：输出有界、过滤正确、无数据时给提示；
//   ② 关键设计约束：read_metrics 绝不能推进数据源（否则"诊断"会改变"被观测对象"）。

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { SyntheticLogSource } from "../src/metrics/logs.js";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import type { MetricsScript } from "../src/metrics/synthetic.js";
import { createSentryTools } from "../src/tools/index.js";

const context = BACKGROUND_CONTEXT;

function script(): MetricsScript {
	return {
		base: {
			disks: [{ mount: "/data", usedPct: 96 }],
			gpus: [{ index: 0, memUsedMiB: 23300, memTotalMiB: 24564, utilPct: 2 }],
			processes: [
				{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" },
				{ pid: 4411, user: "lab", cmd: "python oom.py", state: "dead" },
			],
		},
		stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
		loop: true,
	};
}

/** 直接调用工具 execute，用假 api 收集 api.output() 的文本。 */
async function runTool(tool: ToolRegistration, args: object): Promise<string> {
	const chunks: string[] = [];
	const api = {
		output: (text: string) => chunks.push(text),
		now: () => Date.now(),
	} as never;
	await tool.execute(args, api, context);
	return chunks.join("");
}

test("read_metrics：返回快照摘要（磁盘/GPU/进程/OOM）", async () => {
	const source = new SyntheticMetricsSource(script());
	await source.snapshot(); // 先采一拍，让 last() 有数据
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });

	const text = await runTool(tools.readMetrics, {});
	assert.match(text, /\/data 96\.0%/);
	assert.match(text, /GPU0 显存 95%/);
	assert.match(text, /已退出 1 个/);
});

test("read_metrics：尚未采集时给出提示而不是报错", async () => {
	const source = new SyntheticMetricsSource(script()); // 一拍都没采过
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const text = await runTool(tools.readMetrics, {});
	assert.match(text, /尚无采集数据/);
});

test("关键约束：read_metrics 调用多次不推进数据源（诊断不改变被观测对象）", async () => {
	const source = new SyntheticMetricsSource(script());
	const before = await source.snapshot();
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });

	for (let i = 0; i < 5; i++) await runTool(tools.readMetrics, {});
	const after = source.last();
	assert.equal(after?.tick, before.tick, "read_metrics 不应推进 tick");
	assert.equal(after?.at, before.at, "采集时刻不变");
});

test("read_logs：返回预置日志，含可定位元凶的 checkpoint 线索", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const text = await runTool(tools.readLogs, { lines: 10 });
	assert.match(text, /ckpt-11900\.pt/);
	assert.match(text, /Out of memory/);
	assert.match(text, /pid=4242/);
});

test("read_logs：lines 参数限制返回行数", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const all = await runTool(tools.readLogs, { lines: 100 });
	const two = await runTool(tools.readLogs, { lines: 2 });
	assert.ok(all.split("\n").length > two.split("\n").length);
	assert.equal(two.split("\n").length, 2);
});

test("ps：无过滤返回全部（含 pid/用户/状态），有过滤按子串筛选", async () => {
	const source = new SyntheticMetricsSource(script());
	await source.snapshot();
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });

	const all = await runTool(tools.ps, {});
	assert.match(all, /4242/);
	assert.match(all, /4411/);

	const filtered = await runTool(tools.ps, { filter: "train" });
	assert.match(filtered, /4242/);
	assert.doesNotMatch(filtered, /4411/);
});

test("ps：过滤不到时返回明确说明", async () => {
	const source = new SyntheticMetricsSource(script());
	await source.snapshot();
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	assert.match(await runTool(tools.ps, { filter: "不存在的进程" }), /无匹配进程/);
});

test("read_logs：pattern 只保留命中的行；pid 在合成源上明确不可用", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });

	const filtered = await runTool(tools.readLogs, { lines: 100, pattern: "ckpt" });
	assert.match(filtered, /ckpt-11800\.pt/);
	assert.doesNotMatch(filtered, /Out of memory/);

	const byPid = await runTool(tools.readLogs, { pid: 4242 });
	assert.match(byPid, /不支持 pid 查询/);
});

test("list_logs：pid 在合成源上给出明确说明", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const text = await runTool(tools.listLogs, { pid: 4242 });
	assert.match(text, /不支持 pid 查询/);
});

test("list_logs：列出可读日志源（合成源）", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const text = await runTool(tools.listLogs, {});
	assert.match(text, /\[synthetic\] synthetic/);
	assert.match(text, /预置训练日志/);
});

test("read_logs：source 不存在时给出可用源提示", async () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	const text = await runTool(tools.readLogs, { source: "nope" });
	assert.match(text, /没有名为 "nope" 的日志源/);
	assert.match(text, /synthetic/);
});

test("四个工具都声明 replay: safe（只读，崩溃可安全重跑）", () => {
	const source = new SyntheticMetricsSource(script());
	const tools = createSentryTools({ getMetrics: () => source, getLogs: () => new SyntheticLogSource() });
	for (const tool of [tools.readMetrics, tools.readLogs, tools.listLogs, tools.ps]) {
		assert.equal(tool.replay, "safe", `${tool.name} 必须是 replay-safe`);
	}
});
