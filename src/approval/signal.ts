// 审批信号（M3-T2）。
//
// 信号 = 从外部投递给存活任务的类型化 JSON 值。审批的场景完美契合：
// 任务在某个 key 上休眠（不占进程），人点按钮后由宿主投递 { allow }，
// 任务被唤醒继续。等待期间进程可以死、机器可以重启。

import { bool, obj } from "@earendil-works/pi-schema";
import { defineSignal } from "@earendil-works/pi-durable";

/**
 * 审批决定。schema 很窄（只有一个 bool）：多一个字段就多一个失误面，
 * 而审批的本质就是"准 或 不准"。
 */
export const ApprovalDecision = defineSignal({
	name: "sentry.approval",
	version: 1,
	schema: obj({ allow: bool() }),
});

export type ApprovalValue = { allow: boolean };
