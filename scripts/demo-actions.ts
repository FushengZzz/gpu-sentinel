// M3-T1 演示：高危工具的三道防线（不需要启动 daemon，秒级跑完）。
//
// 用法：npx tsx scripts/demo-actions.ts

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { SyntheticMetricsSource } from "../src/metrics/synthetic.js";
import { createActionTools, DryRunActionRunner } from "../src/tools/actions.js";

const context = BACKGROUND_CONTEXT;

const script = {
	base: {
		disks: [{ mount: "/data", usedPct: 96 }],
		gpus: [],
		processes: [
			{ pid: 4242, user: "lab", cmd: "python train.py --gpu 0", state: "running" as const },
			{ pid: 9001, user: "root", cmd: "/usr/sbin/sshd -D", state: "sleeping" as const },
		],
	},
	stages: [{ label: "steady", ticks: 100, disks: [{ mount: "/data", fromPct: 96 }] }],
	loop: true,
};

const policy = {
	allowKillPatterns: ["^python .*train"],
	cleanDirs: [{ path: "/data/scratch", minAgeDays: 3 }],
};

async function callTool(tool: ToolRegistration, label: string, args: object): Promise<void> {
	const chunks: string[] = [];
	const api = { output: (t: string) => chunks.push(t), now: () => Date.now() } as never;
	const result = (await tool.execute(args, api, context)) as { output?: unknown; isError?: boolean };
	const returned = Array.isArray(result.output)
		? result.output.map((b) => String((b as { text?: unknown }).text ?? "")).join("")
		: "";
	console.log(`\n▶ ${label}`);
	console.log(`  参数: ${JSON.stringify(args)}`);
	console.log(`  结果: ${result.isError === true ? "❌ 拒绝" : "✅ 通过"}`);
	for (const line of `${chunks.join("")}${returned}`.split("\n")) {
		if (line.trim() !== "") console.log(`  │ ${line}`);
	}
}

async function main(): Promise<void> {
	const source = new SyntheticMetricsSource(script);
	await source.snapshot();
	const tools = createActionTools({
		getMetrics: () => source,
		policy,
		runner: new DryRunActionRunner(),
	});

	console.log("配置：allowKillPatterns =", policy.allowKillPatterns, "| cleanDirs =", policy.cleanDirs.map((d) => d.path));
	console.log("执行器：DryRunActionRunner（只模拟，绝不真杀）");

	await callTool(tools.killPid, "防线① 命中白名单 → 放行（dry-run 模拟）", { pid: 4242, reason: "占满磁盘的训练进程" });
	await callTool(tools.killPid, "防线① 白名单外 → 直接拒绝，不发起审批", { pid: 9001, reason: "试试看" });
	await callTool(tools.killPid, "防线③ pid 不存在（已被复用/退出）→ 拒绝", { pid: 55555, reason: "x" });
	await callTool(tools.cleanDisk, "目录在允许清单内 → 放行", { dir: "/data/scratch/run3", reason: "过期 checkpoint" });
	await callTool(tools.cleanDisk, "前缀相似但不同目录 → 拒绝", { dir: "/data/scratch-other", reason: "x" });
	await callTool(tools.cleanDisk, "越界目录 /etc → 拒绝", { dir: "/etc", reason: "x" });
}

main().catch((err: unknown) => {
	console.error(err);
	process.exit(1);
});
