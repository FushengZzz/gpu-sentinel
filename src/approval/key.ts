// 审批键与审批要素（从 gate.ts 抽出的纯函数）。
//
// 这两个函数被三处复用：incident 的 apply 阶段算审批键、HTTP 通道校验、
// 以及测试里复算同一个键。它们与"审批门"这个具体适配器无关，
// 所以单独成文件——gate.ts 删除后它们仍然需要。

import { createHash } from "node:crypto";

/**
 * 提取"审批要素"：只包含被操作的对象，不含说明性字段。
 *
 * 为什么要剥离 reason？——审批绑定的是"要动什么"，不是"为什么动"。
 * 换个说法（reason 措辞变化）不该逼人重新点一遍；换了个 pid 则必须重新审批。
 *
 * 返回 null 表示参数无法形成审批主体 → 调用方直接拒绝，不发起审批。
 */
export function approvalSubject(toolName: string, args: unknown): string | null {
	const record = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
	switch (toolName) {
		case "kill_pid": {
			const pid = record.pid;
			return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? `kill_pid:pid=${pid}` : null;
		}
		case "clean_disk": {
			const dir = record.dir;
			if (typeof dir !== "string" || dir.trim() === "") return null;
			// 有清单摘要时绑定摘要：审批的是"这几个文件"，不再只是目录字符串；
			// 文件集合一变（重扫后 digest 不同）→ key 不同 → 必须重新审批。
			const digest = record.manifestDigest;
			if (digest === undefined) return `clean_disk:dir=${dir.trim()}`;
			if (typeof digest !== "string" || digest === "") return null;
			return `clean_disk:dir=${dir.trim()};manifest=${digest}`;
		}
		case "restart_service": {
			const serviceId = record.serviceId;
			const recipe = record.recipeDigest;
			if (typeof serviceId !== "string" || serviceId.trim() === "") return null;
			// 绑定 recipe：运维改了 unit/启动参数，就必须重新审批，不能复用旧批准。
			if (typeof recipe !== "string" || recipe === "") return null;
			return `restart_service:service=${serviceId.trim()};recipe=${recipe}`;
		}
		default:
			return toolName;
	}
}

/** 稳定的审批键：同一操作要素 → 同一 key（跨重启、跨重跑都一致）。 */
export function approvalKey(toolName: string, args: unknown): string | null {
	const subject = approvalSubject(toolName, args);
	if (subject === null) return null;
	return createHash("sha256").update(subject).digest("hex").slice(0, 16);
}
