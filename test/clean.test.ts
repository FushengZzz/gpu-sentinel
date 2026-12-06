// clean_disk 清单规划与隔离测试（P0）。
//
// 核心回归：模型提议 /data/scratch/exp3 时，清单只包含 exp3 下的文件，
// 不再因为它是配置根 /data/scratch 的子目录而被放大。

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	isInside,
	matchesCleanPattern,
	planClean,
	quarantine,
	type CleanPlan,
} from "../src/tools/clean.js";
import type { CleanDir } from "../src/config.js";

const DAY = 86_400_000;

interface Fixture {
	root: string;
	dir: string;
	oldFile: string;
	newFile: string;
}

function makeFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "sentry-clean-"));
	const dir = join(root, "exp3");
	mkdirSync(dir, { recursive: true });
	mkdirSync(join(root, "other"), { recursive: true });
	const oldFile = join(dir, "ckpt-1.pt");
	const newFile = join(dir, "ckpt-3.pt");
	writeFileSync(oldFile, Buffer.alloc(100, 1));
	writeFileSync(join(dir, "ckpt-2.pt"), Buffer.alloc(200, 2));
	writeFileSync(newFile, Buffer.alloc(300, 3));
	writeFileSync(join(root, "other", "old.log"), "log");
	writeFileSync(join(root, "other", "ckpt-x.pt"), Buffer.alloc(50, 4));
	const oldestSeconds = (Date.now() - 10 * DAY) / 1000;
	const oldSeconds = (Date.now() - 8 * DAY) / 1000;
	utimesSync(oldFile, oldestSeconds, oldestSeconds);
	utimesSync(join(dir, "ckpt-2.pt"), oldSeconds, oldSeconds);
	utimesSync(join(root, "other", "old.log"), oldSeconds, oldSeconds);
	utimesSync(join(root, "other", "ckpt-x.pt"), oldSeconds, oldSeconds);
	return { root, dir, oldFile, newFile };
}

function policyFor(root: string, over: Partial<CleanDir> = {}): CleanDir {
	return { path: root, minAgeDays: 3, keepNewest: 1, include: ["ckpt-*.pt"], ...over };
}

function cleanup(root: string): void {
	rmSync(root, { recursive: true, force: true });
}

test("planClean：只扫描提议的路径（exp3），不会被放大到配置根", async () => {
	const fx = makeFixture();
	try {
		const result = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(result.ok, true);
		if (!result.ok) return;
		const plan = result.plan;
		assert.equal(plan.requested, realpathSync(fx.dir));
		assert.equal(plan.allowedRoot, realpathSync(fx.root));
		assert.ok(plan.files.every((file) => file.relPath.startsWith("exp3/")), "清单只能包含 exp3 下的文件");
		assert.ok(!plan.files.some((file) => file.relPath.startsWith("other/")), "不能碰同根下的其他目录");
	} finally {
		cleanup(fx.root);
	}
});

test("planClean：keepNewest 保护每个目录最新的文件", async () => {
	const fx = makeFixture();
	try {
		const result = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(result.ok, true);
		if (!result.ok) return;
		const names = result.plan.files.map((file) => file.relPath).sort();
		assert.deepEqual(names, ["exp3/ckpt-1.pt", "exp3/ckpt-2.pt"], "最新的 ckpt-3 被保留");
		assert.equal(result.plan.skipped.protectedNewest, 1);
	} finally {
		cleanup(fx.root);
	}
});

test("planClean：include/exclude 与年龄阈值", async () => {
	const fx = makeFixture();
	try {
		const onlyLogs = await planClean(fx.dir, policyFor(fx.root, { include: ["*.log"], keepNewest: 0 }));
		assert.equal(onlyLogs.ok, true);
		if (onlyLogs.ok) assert.equal(onlyLogs.plan.files.length, 0, "exp3 下没有 log");

		const excluded = await planClean(fx.root, policyFor(fx.root, { exclude: ["**/ckpt-2.pt"] }));
		assert.equal(excluded.ok, true);
		if (excluded.ok) {
			assert.ok(!excluded.plan.files.some((file) => file.relPath.endsWith("ckpt-2.pt")));
		}

		const young = await planClean(fx.root, policyFor(fx.root, { minAgeDays: 30 }));
		assert.equal(young.ok, true);
		if (young.ok) assert.equal(young.plan.files.length, 0, "全部未到期");
	} finally {
		cleanup(fx.root);
	}
});

test("planClean：显式文件目标只清这一个文件（不受 keepNewest 保护）", async () => {
	const fx = makeFixture();
	try {
		const result = await planClean(fx.oldFile, policyFor(fx.root, { include: [] }));
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.equal(result.plan.files.length, 1);
		assert.equal(result.plan.files[0]?.path, realpathSync(fx.oldFile));
		assert.equal(result.plan.skipped.protectedNewest, 0);
	} finally {
		cleanup(fx.root);
	}
});

test("planClean：maxFiles 上限按最老优先截取，并记录超出数量", async () => {
	const fx = makeFixture();
	try {
		const result = await planClean(fx.dir, policyFor(fx.root, { keepNewest: 0, maxFiles: 1 }));
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.equal(result.plan.files.length, 1);
		assert.equal(result.plan.files[0]?.relPath, "exp3/ckpt-1.pt", "最老的先清");
		// ckpt-3 未到期，参与上限计算的是 ckpt-1/ckpt-2 → 只有 1 个被截掉
		assert.equal(result.plan.skipped.overLimit, 1);
	} finally {
		cleanup(fx.root);
	}
});

test("planClean：越界路径/符号链接目标被拒绝", async () => {
	const fx = makeFixture();
	try {
		const outside = await planClean(join(fx.root, ".."), policyFor(fx.root));
		assert.equal(outside.ok, false);

		const link = join(fx.dir, "link.pt");
		try {
			symlinkSync(fx.oldFile, link);
		} catch {
			return; // Windows 无权限创建符号链接时跳过
		}
		const viaLink = await planClean(link, policyFor(fx.root));
		assert.equal(viaLink.ok, false, "不接受符号链接目标");
	} finally {
		cleanup(fx.root);
	}
});

test("manifest digest：同一集合稳定，集合变化后改变", async () => {
	const fx = makeFixture();
	try {
		const a = await planClean(fx.dir, policyFor(fx.root));
		const b = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(a.ok && b.ok, true);
		if (!a.ok || !b.ok) return;
		assert.equal(a.plan.digest, b.plan.digest, "同一清单必须得到同一摘要");
		assert.equal(a.plan.quarantineDir, b.plan.quarantineDir);

		const extra = join(fx.dir, "ckpt-0.pt");
		writeFileSync(extra, Buffer.alloc(10, 5));
		const old = (Date.now() - 20 * DAY) / 1000;
		utimesSync(extra, old, old);
		const c = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(c.ok, true);
		if (c.ok) assert.notEqual(c.plan.digest, a.plan.digest, "集合变化必须改变审批键");
	} finally {
		cleanup(fx.root);
	}
});

test("quarantine：rename 到隔离区（同 inode 可移回），清单写盘，重复执行幂等", async () => {
	const fx = makeFixture();
	try {
		const planned = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(planned.ok, true);
		if (!planned.ok) return;
		const plan: CleanPlan = planned.plan;
		assert.ok(plan.files.length > 0);

		const first = await quarantine(plan, "测试隔离");
		assert.equal(first.ok, true);
		assert.equal(first.applied, true);
		assert.equal(first.moved, plan.files.length);
		for (const file of plan.files) {
			assert.equal(existsSync(file.path), false, "源文件应已移走");
			assert.equal(existsSync(join(plan.quarantineDir, ...file.relPath.split("/"))), true);
		}
		const manifest = JSON.parse(readFileSync(join(plan.quarantineDir, "manifest.json"), "utf8")) as {
			files: { path: string }[];
			reason: string;
		};
		assert.equal(manifest.files.length, plan.files.length);
		assert.equal(manifest.reason, "测试隔离");

		// 重试：源文件已不存在 → 幂等成功，不报错、不重复移动
		const second = await quarantine(plan);
		assert.equal(second.ok, true);
		assert.equal(second.moved, 0);
	} finally {
		cleanup(fx.root);
	}
});

test("quarantine：清单内文件在审批后被修改 → 整体拒绝（TOCTOU）", async () => {
	const fx = makeFixture();
	try {
		const planned = await planClean(fx.dir, policyFor(fx.root));
		assert.equal(planned.ok, true);
		if (!planned.ok) return;

		// 改变大小（等价于审批后文件被替换/重写）
		writeFileSync(fx.oldFile, Buffer.alloc(999, 9));
		const result = await quarantine(planned.plan);
		assert.equal(result.ok, false);
		assert.match(result.detail, /目标已变化/);
		assert.equal(result.moved, 0, "校验失败时一个文件都不能动");
		assert.equal(existsSync(fx.oldFile), true);
	} finally {
		cleanup(fx.root);
	}
});

test("隔离区自身永远不进入下一次扫描", async () => {
	const fx = makeFixture();
	try {
		const planned = await planClean(fx.dir, policyFor(fx.root, { keepNewest: 0 }));
		assert.equal(planned.ok, true);
		if (!planned.ok) return;
		await quarantine(planned.plan);

		const again = await planClean(fx.root, policyFor(fx.root, { keepNewest: 0, include: [] }));
		assert.equal(again.ok, true);
		if (again.ok) {
			assert.ok(
				again.plan.files.every((file) => !file.relPath.startsWith(".sentry-trash/")),
				"已隔离的文件不能被当成待清理对象",
			);
		}
		// 隔离区确实存在于根下
		assert.ok(readdirSync(fx.root).includes(".sentry-trash"));
	} finally {
		cleanup(fx.root);
	}
});

test("匹配与包含判断：glob 语义、路径段边界", () => {
	assert.equal(matchesCleanPattern("exp3/ckpt-1.pt", "ckpt-*.pt"), true);
	assert.equal(matchesCleanPattern("exp3/ckpt-1.pt", "**/ckpt-*.pt"), true);
	assert.equal(matchesCleanPattern("exp3/nested/ckpt-1.pt", "exp3/*.pt"), false, "* 不跨目录");
	assert.equal(matchesCleanPattern("exp3/nested/ckpt-1.pt", "**/ckpt-*.pt"), true);

	assert.equal(isInside("/data/scratch/exp3", "/data/scratch"), true);
	assert.equal(isInside("/data/scratch", "/data/scratch"), true);
	assert.equal(isInside("/data/scratch-other", "/data/scratch"), false, "前缀相似但不是子目录");
});
