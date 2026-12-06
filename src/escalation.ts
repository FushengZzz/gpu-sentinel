// 人工升级（escalation）的共享类型。
//
// 为什么单独成文件？
//   ledger（记录字段）、diagnosis（模型填表）、incident（发通知）都要用同一套 urgency，
//   放在任何一个模块里都会制造循环依赖。这里只有类型，没有逻辑。

export type EscalationUrgency = "low" | "medium" | "high";

/** 模型判断“现有工具解决不了、必须人来看”时产出的结论。 */
export type Escalation = {
	urgency: EscalationUrgency;
	/** 人具体要做什么（一句话） */
	humanAction: string;
	/** 为什么不能自动处置（进卡片，便于人判断） */
	reason: string;
};
