// 指纹聚合器（M1-T7）：把"一拍命中"变成"值得打扰人的持续故障"。
//
// 为什么需要它？两个真实问题：
//   1. 抖动：磁盘在 89%~91% 之间来回摆，每拍都报会把人烦死（告警疲劳）
//   2. 持续故障重复开单：磁盘真的满了，每拍报一次会开出 100 张工单
//
// ⚠️ 最重要的设计约束：状态必须能 JSON 序列化。
// M1-T8 会把 AggregatorState 放进巡检任务的 checkpoint（存进 SQLite），重启后继续累计。
// 因此这里【不能】用 Map / Set / class 实例 —— 只能用 Record + 数组 + 原始值。
// 这是 pi-durable "跨阶段状态必须可序列化" 纪律落在业务代码上的样子。
//
// 语义定义（面试可讲）：
//   - track 存在 ⟺ 该指纹在最近 windowMs 内至少命中过一次（故障"在窗口内"）
//   - escalated 一旦置位，只要 track 还在就不重置（一次故障事件只开一张单）
//   - track 被删除（窗口内再无命中）⟺ 完全恢复；下次出现重新计数 → 这才是新的一次故障

import type { Finding } from "./types.js";

/** 单个指纹的追踪状态。全部是可 JSON 化的原始值。 */
export interface TrackState {
	/** 窗口内的命中时间戳，升序 */
	hits: number[];
	/** 是否已升级为 incident（本次故障事件只升级一次） */
	escalated: boolean;
}

/** 聚合器全部状态；M1-T8 整体放进巡检 checkpoint。 */
export interface AggregatorState {
	tracks: Record<string, TrackState>;
}

export interface AggregationConfig {
	/** 滑动窗口宽度（毫秒） */
	windowMs: number;
	/** 窗口内命中多少次才升级 */
	hitsNeeded: number;
}

/** 一次升级（调用方据此创建 Incident / 写台账 / 推送）。 */
export interface Escalation {
	fingerprint: string;
	/** 触发升级的这一拍的那条命中（含 detail / target，直接喂给诊断与审批） */
	finding: Finding;
	/** 窗口内的命中次数（进日志与报告，说明"持续了多久"） */
	hitCount: number;
}

export function emptyAggregatorState(): AggregatorState {
	return { tracks: {} };
}

/**
 * 聚合一拍。
 *
 * @param state    上一拍的聚合状态（不可变：函数返回全新对象，便于在 commit 里整体替换）
 * @param findings 本拍规则引擎的命中（已保证同指纹每拍最多一条）
 * @param now      当前时刻（用 Harness 时钟 runtime.now()，便于假时钟测试）
 * @returns 新状态 + 本拍升级列表
 */
export function aggregateOnce(
	state: AggregatorState,
	findings: readonly Finding[],
	now: number,
	cfg: AggregationConfig,
): { state: AggregatorState; escalations: Escalation[]; sustained: Escalation[] } {
	const floor = now - cfg.windowMs;
	const nextTracks: Record<string, TrackState> = {};

	// ① 清理 + 继承：窗口内仍有命中的 track 继续存在，过期的整体丢弃。
	//    丢弃即"恢复"——包括 escalated 标记一起忘掉，下次出现算新故障。
	//
	//    ⚠️ 边界必须用闭区间（>=）：默认配置 interval=60s、window=120s、hits=3 时，
	//    第 3 拍（t=120s）的第一拍命中（t=0s）恰好压在下边界上。若用开区间（>），
	//    那个点会被剔除，窗口内永远只有 2 个点，故障永远升不了级 —— 这是实现时实测到的坑。
	for (const [fingerprint, track] of Object.entries(state.tracks)) {
		const hits = track.hits.filter((t) => t >= floor);
		if (hits.length > 0) nextTracks[fingerprint] = { hits, escalated: track.escalated };
	}

	// ② 记录本拍命中（同指纹一拍只记一次；防御性去重以防未来 engine 变化）
	const byFingerprint = new Map<string, Finding>();
	for (const finding of findings) {
		if (!byFingerprint.has(finding.fingerprint)) byFingerprint.set(finding.fingerprint, finding);
	}
	for (const fingerprint of byFingerprint.keys()) {
		const existing = nextTracks[fingerprint];
		if (existing === undefined) {
			nextTracks[fingerprint] = { hits: [now], escalated: false };
		} else if (existing.hits[existing.hits.length - 1] !== now) {
			existing.hits.push(now);
		}
	}

	// ③ 判定升级：本拍必须仍在命中（byFingerprint 里才有），且累计够次数，且此前未升级。
	const escalations: Escalation[] = [];
	const newlyEscalated = new Set<string>();
	for (const [fingerprint, track] of Object.entries(nextTracks)) {
		const finding = byFingerprint.get(fingerprint);
		if (finding === undefined) continue; // 本拍未命中（只是历史命中还在窗口内）→ 不升级
		// 日志错误是“新错误行”事件，不是会抖动的指标；游标已经保证同一行只出现一次，
		// 因此允许首条新错误立即开单，避免等 3 个扫描周期把小问题拖成 15 分钟。
		const immediate = finding.kind === "log_error";
		if (track.escalated || (!immediate && track.hits.length < cfg.hitsNeeded)) continue;
		track.escalated = true;
		newlyEscalated.add(fingerprint);
		escalations.push({ fingerprint, finding, hitCount: track.hits.length });
	}

	// ④ 持续命中：已经升级过、但本拍仍在窗口内命中的指纹。
	//    这是"是否开单"从聚合器交给台账后的必要输出——否则 dismiss 后 track 一直
	//    escalated，永远不会再产生 escalation，抑制窗口与 release 都无从生效。
	//    不与 escalations 重复（本拍刚升级的已排除）。
	const sustained: Escalation[] = [];
	for (const [fingerprint, track] of Object.entries(nextTracks)) {
		if (!track.escalated || newlyEscalated.has(fingerprint)) continue;
		const finding = byFingerprint.get(fingerprint);
		if (finding === undefined) continue;
		sustained.push({ fingerprint, finding, hitCount: track.hits.length });
	}

	return { state: { tracks: nextTracks }, escalations, sustained };
}

/**
 * 配置校验：启动时调用一次。
 *
 * 要求 `windowMs ≥ intervalMs × hitsNeeded`（而不是理论下限 `× (hitsNeeded - 1)`）。
 *
 * 为什么要留一整拍的余量？实测教训（M1-T8 跨重启验收时发现）：
 * 巡检的真实拍间隔总是【略大于】配置的 intervalMs——因为 `until = judge时刻 + intervalMs`，
 * 而 judge 本身有开销（规则计算、原子提交），醒来时刻还会再晚一点。
 * 于是当窗口取理论下限时，最老的那次命中永远压在下边界外侧一点点，
 * 窗口内实际点数永远比理论少一个 → 故障永远凑不满次数。
 * 计算上"可达"不等于运行中"可达"，多留一个 interval 才能吸收调度抖动。
 *
 * 返回 undefined 表示配置可用；返回字符串表示错误原因（由调用方决定抛错还是告警）。
 */
export function validateAggregation(cfg: AggregationConfig, intervalMs: number): string | undefined {
	if (cfg.windowMs <= 0) return `aggregateWindowMs 必须 > 0，当前 ${cfg.windowMs}`;
	if (cfg.hitsNeeded < 1) return `aggregateHits 必须 ≥ 1，当前 ${cfg.hitsNeeded}`;
	if (intervalMs <= 0) return `patrol.intervalMs 必须 > 0，当前 ${intervalMs}`;
	if (cfg.hitsNeeded === 1) return undefined; // 首拍即升级，无窗口约束

	const required = intervalMs * cfg.hitsNeeded;
	if (cfg.windowMs < required) {
		const theoretical = Math.floor(cfg.windowMs / intervalMs) + 1;
		return (
			`聚合窗口过小：需要 aggregateWindowMs ≥ intervalMs × aggregateHits = ${required}ms，当前 ${cfg.windowMs}ms。` +
			`理论上窗口内最多 ${theoretical} 个点，但实际拍间隔总略大于 intervalMs（judge 有开销），` +
			`最老的命中会压在下边界外 → 故障永远无法升级。` +
			`（若确实只想要求理论可达，请把窗口调到 ≥ ${intervalMs * (cfg.hitsNeeded - 1)}ms 并接受脆弱性；本框架选择严格校验。）`
		);
	}
	return undefined;
}
