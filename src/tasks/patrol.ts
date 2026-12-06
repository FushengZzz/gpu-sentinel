// 巡检任务（M1-T6 建立，M1-T8 接入规则引擎）—— 本项目第一个 durable task。
//
// 为什么不用 setInterval？三个致命假设被推翻：
//   1. setInterval 的回调活在内存里，进程死=定时器死；durable task 的"定时"是数据库里的
//      一行 { status: "sleeping", until }，新进程打开同一 SQLite 就能接上。
//   2. setInterval 没有进度概念（第几轮？）；task 的 checkpoint 携带 cycle 周期号，
//      重启后从 N+1 继续——这就是 task.md 验收"重启后周期号连续不断档"的实现。
//   3. setInterval 无法恢复中断的工作；task 从最后 checkpoint 续跑，且阶段可安全重跑。
//
// 状态机（每条箭头都是一次落盘的 commit）：
//   collect（采集）──running──▶ judge（规则判断+聚合）──sleeping(+intervalMs)──▶ collect(cycle+1)
//   任务永不 terminal；只有 abort 会把它带到 aborted（abort 处理器负责提交终态）。
//
// 四条设计决策（见 docs/design.md §5.3）：
//   1. 任务输入只携带调度参数 intervalMs（随任务持久化）；指标源/规则/聚合参数是
//      进程环境依赖，通过工厂闭包注入——它们不可序列化，也不该可序列化。
//      好处：调阈值不用重建任务，重启即生效。
//   2. 巡检以 background:true 创建：普通 abort（Esc）不打断它；ensureStarted 用
//      inspect 做 find-or-create，绝不出现第二个巡检循环。
//   3. 【M1-T8】聚合状态 aggregator 放进 checkpoint：跨重启累计不丢。
//      "磁盘已连续命中 2 拍"这件事和周期号一起存在 SQLite 里，进程死了重启继续数第 3 拍。
//   4. 【M1-T8】judge 阶段用 metrics.at 而不是 runtime.now() 作为聚合时间戳：
//      阶段崩溃会从头重跑，用采集时刻才能保证"输入相同 → 输出相同"（可重放）。
//      sleeping 的 until 才用 runtime.now()——语义是"从现在起 N 毫秒后"，两者不可混用。

import {
	defineExtension,
	defineTask,
	type Extension,
	type Harness,
	type Task,
} from "@earendil-works/pi-durable";
import type { Conversation } from "@earendil-works/pi-durable";
import type { TaskId } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { SentryConfig } from "../config.js";
import { DeferredLog } from "../log.js";
import { formatSnapshotCompact } from "../metrics/render.js";
import type { MetricsSnapshot, MetricsSource } from "../metrics/types.js";
import {
	aggregateOnce,
	emptyAggregatorState,
	validateAggregation,
	type AggregationConfig,
	type AggregatorState,
	type Escalation,
} from "../rules/aggregate.js";
import { evaluate, validateRuleConfig } from "../rules/engine.js";
import {
	emptyExternalSignals,
	evaluateExternal,
	type ExternalSignals,
	type LogScanCursor,
} from "../rules/external.js";
import {
	activeSuppression,
	findActiveIncident,
	getIncident,
	Ledger,
	openIncident,
	recordHit,
	touchSeen,
	transitionIncident,
} from "../ledger.js";
import { planRecoveries, planVerificationFailures } from "../lifecycle.js";
import type { IncidentInput, IncidentResult, IncidentState } from "./incident.js";
import type { Finding, RuleConfig } from "../rules/types.js";
import { safeNotify, type Notifier } from "../notify.js";

// ---------- 类型：I（输入）/ S（状态）/ R（结果） ----------

/** 创建任务时的输入，随任务持久化。改配置里的 intervalMs 需重建任务（abort 旧任务后重启）。 */
export interface PatrolInput {
	intervalMs: number;
}

/**
 * checkpoint 形状。S 必须可序列化（要进 SQLite），所以 metrics 与 aggregator 都是纯数据。
 * 联合的 phase 字段就是状态机的"当前节点"，pi-durable 据此在重启后派发到正确阶段。
 *
 * aggregator 在 collect 与 judge 两个分支都携带：它是"跨周期的记忆"，
 * 必须随每次状态迁移一路带下去，否则重启/重跑就会丢掉累计命中次数。
 */
export type PatrolState =
	| {
			phase: "collect";
			cycle: number;
			aggregator: AggregatorState;
			/** 日志扫描游标；跨巡检周期/重启持久化，避免旧错误行反复命中 */
			logCursor?: LogScanCursor;
			failures?: number;
	  }
	| {
			phase: "judge";
			cycle: number;
			aggregator: AggregatorState;
			metrics: MetricsSnapshot;
			/** 日志/systemd 等外部信号（旧 checkpoint 可能没有，读取时兜底） */
			signals?: ExternalSignals;
			logCursor?: LogScanCursor;
			failures?: number;
	  };

/** 巡检是常驻任务，永不"完成"；只有被 abort 才到终态。R=null 表示没有成功返回值。 */
export type PatrolResult = null;

// ---------- 任务工厂 ----------

export interface PatrolOptions {
	/** 指标源取用函数（进程环境依赖，每次调用返回同一实例以保持剧本进度） */
	getMetrics: () => MetricsSource;
	/**
	 * 分诊任务定义：巡检开单时【同一次提交】内创建它。
	 * 为什么要注入而不是 import？——保持巡检与分诊的解耦：
	 * 巡检只知道"钩子接口"（一个可创建的 Task），分诊的实现（T2 确定性 / T3 模型）
	 * 可以整体替换而不动巡检代码。
	 */
	incidentTask: Task<IncidentInput, IncidentState, IncidentResult, object>;
	/** 通知渠道（尽力而为；失败只记日志，不影响巡检） */
	notifier: Notifier;
	/** 阈值规则配置 */
	rules: RuleConfig;
	/** 聚合参数（窗口 + 命中次数门槛） */
	aggregation: AggregationConfig;
	/** 自动结案静默期（毫秒）：连续这么久没有该指纹的命中才认为恢复 */
	recoveryQuietMs: number;
	/** 外部信号扫描（日志错误 / systemd failed）；cursor 来自上次巡检 checkpoint */
	scanExternal?: (cursor: LogScanCursor) => Promise<ExternalSignals>;
}

export interface PatrolBundle {
	/** 任务定义——ensureStarted 内部用，也可装进其他扩展 */
	task: Task<PatrolInput, PatrolState, PatrolResult, object>;
	/** 扩展壳：registry.install 后，pending 的 sentry.patrol 任务才能在重启后被解析与恢复 */
	extension: Extension;
	/** 幂等启动：已有存活的 sentry.patrol 任务则直接返回其 id，不产生第二个巡检 */
	ensureStarted(harness: Harness, root: Conversation, config: SentryConfig, context: Context): Promise<TaskId<PatrolResult>>;
}

/**
 * 构造巡检任务。
 *
 * 配置在启动时先过两道校验（fail fast，而不是运行时静默失效）：
 *   - 规则配置：非法正则、越界阈值
 *   - 聚合可达性：窗口内理论上能否凑够命中次数（详见 rules/aggregate.ts 的说明）
 * 有错直接抛，让进程起不来——值班服务宁可拒绝启动，也不要带着无效配置假装在巡检。
 */
export function createPatrolTask(options: PatrolOptions): PatrolBundle {
	const { rules, aggregation, getMetrics, incidentTask, notifier, recoveryQuietMs, scanExternal } = options;

	const ruleErrors = validateRuleConfig(rules);
	if (ruleErrors.length > 0) {
		throw new Error(`规则配置非法：\n${ruleErrors.map((e) => `  - ${e}`).join("\n")}`);
	}

	const patrolTask = defineTask<PatrolInput, PatrolState, PatrolResult>({
		name: "sentry.patrol",
		version: 1,
		// 创建任务的第一个持久化 checkpoint。cycle 从 1 起，聚合状态从空开始。
		initial: (_input) => ({ phase: "collect", cycle: 1, aggregator: emptyAggregatorState(), failures: 0 }),

		phases: {
			// ---- 采集阶段 ----
			// 阶段纪律：崩溃后本阶段会【从头重跑】，所以在 commit 之前不能有副作用。
			// snapshot() 是只读操作，重跑无害——这正是"阶段可重放"的设计要求。
			// 跨阶段传数据只能放 checkpoint（局部变量重启即蒸发）。
			collect: async (task, runtime, context) => {
				const { cycle, aggregator } = task.state.checkpoint;
				const previousFailures = task.state.checkpoint.failures ?? 0;

				let metrics: MetricsSnapshot;
				try {
					metrics = await getMetrics().snapshot();
				} catch (cause) {
					// 正常关闭/abort：不要提交任何状态，让 abort 处理器把任务落成 aborted。
					if (runtime.signal.aborted) return;

					const failures = previousFailures + 1;
					// 退避重试：5s/10s/20s，最多不超过巡检间隔（测试/短周期下退化为 interval）。
					const delay = Math.min(task.input.intervalMs, 5_000 * 2 ** Math.min(failures - 1, 3));
					try {
						await runtime.commit(
							() => ({
								status: "sleeping",
								until: runtime.now() + delay,
								checkpoint: {
									phase: "collect",
									cycle,
									aggregator,
									logCursor: task.state.checkpoint.logCursor,
									failures,
								},
							}),
							context,
						);
					} catch (commitCause) {
						if (runtime.signal.aborted) return;
						throw commitCause;
					}

					const detail = cause instanceof Error ? cause.message : String(cause);
					console.warn(`[patrol] 周期 ${cycle} 采集失败（连续 ${failures} 次）：${detail}；${delay}ms 后重试`);
					if (failures === 3 || (failures > 3 && failures % 10 === 0)) {
						await safeNotify(notifier, {
							kind: "system",
							incidentId: `patrol-${String(runtime.taskId)}`,
							fingerprint: "system:collect",
							severity: 3,
							title: "巡检采集连续失败",
							body: `连续 ${failures} 次采集失败，巡检仍在退避重试。\n最近错误：${detail}`,
						});
					}
					return;
				}

				if (previousFailures > 0) {
					console.log(`[patrol] 周期 ${cycle} 采集恢复（此前连续失败 ${previousFailures} 次）`);
				}
				console.log(`[patrol] 周期 ${cycle} 采集: ${formatSnapshotCompact(metrics)}`);

				// 日志/systemd 是“外部信号”：探测失败不能 fault 巡检，也不能当成恢复；
				// 失败只记录 errors，观察集合为空，planRecoveries 会保持相关单据不结案。
				const previousCursor = task.state.checkpoint.logCursor ?? {};
				let signals = emptyExternalSignals();
				if (scanExternal !== undefined) {
					try {
						signals = await scanExternal(previousCursor);
					} catch (cause) {
						signals = {
							...emptyExternalSignals(),
							errors: [cause instanceof Error ? cause.message : String(cause)],
						};
					}
					if (signals.errors.length > 0) {
						console.warn(`[patrol] 周期 ${cycle} 外部信号部分失败：${signals.errors.slice(0, 3).join("; ")}`);
					}
				}

				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: {
							phase: "judge",
							cycle,
							aggregator,
							metrics,
							signals,
							logCursor: signals.logCursor ?? previousCursor,
							failures: 0,
						},
					}),
					context,
				);
			},

			// ---- 判断阶段 ----
			// 三步：规则引擎找异常 → 聚合器判断持续性 → 升级则同提交写告警条目。
			// 时间戳用 metrics.at（采集时刻）：让本阶段成为纯确定函数，重跑结果一致。
			judge: async (task, runtime, context) => {
				const { cycle, aggregator, metrics } = task.state.checkpoint;
				const signals = task.state.checkpoint.signals ?? emptyExternalSignals();
				const findings = [...evaluate(metrics, rules), ...evaluateExternal(signals, rules)];
				const { state: nextAggregator, escalations, sustained } = aggregateOnce(aggregator, findings, metrics.at, aggregation);
				/** 待打印日志：commit 成功后才输出（回调可能重跑，不能在里面打印） */
				const log = new DeferredLog();
				/** 本拍新开的单据（commit 成功后据此发通知；累加计数的单据不重复通知） */
				const opened: { incidentId: string; fingerprint: string; severity: 1 | 2 | 3; detail: string }[] = [];
				/** 本拍自动结案的单据（commit 成功后发 resolved 通知） */
				const resolved: {
					incidentId: string;
					fingerprint: string;
					severity: 1 | 2 | 3;
					detail: string;
					openedAt: number;
				}[] = [];
				/** 本拍验证失败、转为 unresolved 的单据（提交成功后发 escalation） */
				const unresolved: {
					incidentId: string;
					fingerprint: string;
					severity: 1 | 2 | 3;
					detail: string;
				}[] = [];

				await runtime.commit(
					async (tx) => {
						// ⚠️ commit 回调可能被【重跑】（阶段重跑语义），所以回调里只做两件事：
						// 读改写文档、追加条目。任何副作用（打印、网络、计数）都必须放到 commit 之后。
						log.reset(); // 重跑时清空上一轮；真正输出在 commit 成功之后（DeferredLog）
						resolved.length = 0; // 同上：重跑时不能残留上一轮的计划
						unresolved.length = 0;
						// 判断阶段的三种结论：全在 commit 内记录，提交回滚时不会宣称"已升级"
						if (escalations.length > 0) {
							for (const esc of escalations) {
								log.add(
									`[patrol] 周期 ${cycle} ⚠ 升级为 incident: ${esc.finding.detail}（窗口内命中 ${esc.hitCount} 次）`,
								);
							}
						} else if (findings.length > 0) {
							// 区分两种"没有升级"：还没攒够次数 vs 已经升级过（持续命中）
							const parts = findings.map((f) => {
								const track = nextAggregator.tracks[f.fingerprint];
								const hits = track?.hits.length ?? 0;
								return track?.escalated === true
									? `${f.fingerprint}(已升级，仅刷新观测时间)`
									: `${f.fingerprint}(${hits}/${aggregation.hitsNeeded})`;
							});
							log.add(`[patrol] 周期 ${cycle} 命中 ${findings.length} 条未升级: ${parts.join(" ")}`);
						} else {
							log.add(`[patrol] 周期 ${cycle} 判断: 无异常`);
						}

						// 台账与转录在同一次原子提交里修改：
						// 台账说"有故障"时，对话里必定找得到对应告警——结构上不可能错位。
						const ledger = await tx.doc(Ledger, runtime.conversationId);

						// ---- ① 候选指纹：本拍升级 + 已升级但持续命中 ----
						// 为什么把 sustained 也当候选？——是否开单的权威已经交给台账/抑制：
						// dismiss 后聚合器的 escalated 仍是 true，不会再有 escalation；若只看
						// escalations，抑制窗口与 release 都无从生效。sustained 还承担一个关键
						// 作用：每拍刷新 lastSeenAt，自动结案才不会把持续故障误判为恢复。
						const candidates = new Map<string, { finding: Finding; hitCount: number; escalatedNow: boolean }>();
						for (const esc of escalations) {
							if (!candidates.has(esc.fingerprint)) {
								candidates.set(esc.fingerprint, { finding: esc.finding, hitCount: esc.hitCount, escalatedNow: true });
							}
						}
						for (const item of sustained) {
							if (!candidates.has(item.fingerprint)) {
								candidates.set(item.fingerprint, { finding: item.finding, hitCount: item.hitCount, escalatedNow: false });
							}
						}

						for (const [fingerprint, candidate] of candidates) {
							// 去重（ADR-4）：同一指纹已有进行中单据时只刷新观测时间，不重复开单。
							const active = findActiveIncident(ledger, fingerprint);
							if (active !== null) {
								touchSeen(ledger, active.id, metrics.at);
								if (candidate.escalatedNow) {
									recordHit(ledger, active.id, metrics.at);
									log.add(
										`[patrol] 周期 ${cycle} ${fingerprint} 已有进行中单据 ${active.id}（${active.status}），复发计数 → ${active.hits} 次`,
									);
								} else {
									log.add(
										`[patrol] 周期 ${cycle} ${fingerprint} 仍命中，刷新单据 ${active.id} 的观测时间（${active.status}）`,
									);
								}
								continue;
							}

							// 人工驳回后的抑制窗口：同指纹在 until 之前不再开单。
							// 到期或 release 后，下一次 sustained/escalation 会重新走到 openIncident。
							const suppression = activeSuppression(ledger, fingerprint, metrics.at);
							if (suppression !== null) {
								log.add(
									`[patrol] 周期 ${cycle} ${fingerprint} 处于人工抑制期（至 ${new Date(suppression.until).toISOString()}，` +
										`来源 ${suppression.incidentId}），不重复开单`,
								);
								continue;
							}

							const incident = openIncident(ledger, { finding: candidate.finding, openedAt: metrics.at });
							// 分诊任务归【会话】所有（不是归巡检任务）：pi-durable 明确禁止
							// "子任务 + background"的组合（"A child task cannot be background"）——
							// background 意味着"独立于父任务的当前工作"，而归父任务所有意味着
							// "属于它的当前工作"，两者语义冲突。
							// 这个约束反而修正了原本的设计：巡检被人为中止时，已经开单的故障
							// 应当继续诊断，不该因为巡检停了就丢弃。
							// background: true 让它跨多个巡检周期运行，不阻塞会话的"当前工作"。
							const incidentTaskId = await tx.createTask(
								incidentTask,
								{
									incidentId: incident.id,
									fingerprint,
									kind: candidate.finding.kind,
									severity: candidate.finding.severity,
									detail: candidate.finding.detail,
									detectedAt: metrics.at,
									// Finding.target 有可选字段（undefined 不是 JSON），这里显式展平为 null
									target: {
										mount: candidate.finding.target?.mount ?? null,
										cmd: candidate.finding.target?.cmd ?? null,
										pattern: candidate.finding.target?.pattern ?? null,
										gpuIndex: candidate.finding.target?.gpuIndex ?? null,
										serviceId: candidate.finding.target?.serviceId ?? null,
										unit: candidate.finding.target?.unit ?? null,
										logSource: candidate.finding.target?.logSource ?? null,
										logPattern: candidate.finding.target?.logPattern ?? null,
									},
								},
								{ ownership: { kind: "conversation" }, background: true },
							);
							await tx.appendEntry(runtime.conversationId, {
								kind: "sentry.alert",
								data: {
									incidentId: incident.id,
									cycle,
									fingerprint,
									kindOfFinding: candidate.finding.kind,
									severity: candidate.finding.severity,
									detail: candidate.finding.detail,
									hitCount: candidate.hitCount,
									at: metrics.at,
								},
							});
							log.add(`[patrol] 周期 ${cycle} 📋 开单 ${incident.id} → 分诊任务 ${incidentTaskId}: ${incident.detail}`);
							opened.push({
								incidentId: incident.id,
								fingerprint: incident.fingerprint,
								severity: incident.severity,
								detail: incident.detail,
							});
						}

						// ---- ② 处置后验证：动作执行成功，但验证窗口到期故障仍在 ----
						// 不自动重复危险动作：转为 unresolved，发 escalation，等人决定 retry/dismiss。
						for (const failure of planVerificationFailures(ledger, findings, metrics.at)) {
							const incident = getIncident(ledger, failure.incidentId);
							transitionIncident(ledger, failure.incidentId, "unresolved", {
								at: metrics.at,
								unresolvedAt: metrics.at,
							});
							await tx.appendEntry(runtime.conversationId, {
								kind: "sentry.unresolved",
								data: {
									incidentId: incident.id,
									fingerprint: incident.fingerprint,
									severity: incident.severity,
									detail: incident.detail,
									at: metrics.at,
									hint: "处置后故障仍在；人工确认后可 POST /retry/:incidentId 重新开单，或 dismiss",
								},
							});
							log.add(
								`[patrol] 周期 ${cycle} ❌ 处置后未恢复 ${incident.id}（${incident.fingerprint}）→ unresolved`,
							);
							unresolved.push({
								incidentId: incident.id,
								fingerprint: incident.fingerprint,
								severity: incident.severity,
								detail: incident.detail,
							});
						}

						// ---- ③ 自动结案：连续 quiet 窗口无命中且维度可观测 ----
						// 与开单在同一次提交里完成：台账与对话不会出现"已结案但无记录"的错位。
						for (const recovery of planRecoveries(ledger, findings, metrics, metrics.at, recoveryQuietMs, {
							systemdUnits: new Set(signals.observedUnits),
							logSources: new Set(signals.observedLogSources),
						})) {
							const incident = getIncident(ledger, recovery.incidentId);
							transitionIncident(ledger, recovery.incidentId, "closed", {
								at: metrics.at,
								closedAt: metrics.at,
								closeReason: "recovered",
							});
							await tx.appendEntry(runtime.conversationId, {
								kind: "sentry.resolved",
								data: {
									incidentId: incident.id,
									fingerprint: incident.fingerprint,
									severity: incident.severity,
									detail: incident.detail,
									openedAt: incident.openedAt,
									closedAt: metrics.at,
									reason: "recovered",
								},
							});
							log.add(
								`[patrol] 周期 ${cycle} ✅ 自动结案 ${incident.id}（${incident.fingerprint}）：` +
									`连续 ${Math.round(recoveryQuietMs / 1000)}s 未再命中`,
							);
							resolved.push({
								incidentId: incident.id,
								fingerprint: incident.fingerprint,
								severity: incident.severity,
								detail: incident.detail,
								openedAt: incident.openedAt,
							});
						}

						return {
							status: "sleeping",
							// 这里用 runtime.now()：语义是"从现在起 N 毫秒后"，与上面的 metrics.at 不同
							until: runtime.now() + task.input.intervalMs,
							checkpoint: {
								phase: "collect",
								cycle: cycle + 1,
								aggregator: nextAggregator,
								logCursor: signals.logCursor ?? task.state.checkpoint.logCursor ?? {},
								failures: 0,
							},
						};
					},
					context,
				);

				// commit 已落盘，此时打印与状态一致（不会出现"日志说开单了但实际回滚"）
				log.flush();
				// 通知放在 commit 之后：失败与否都不影响已经落盘的巡检结果
				for (const item of opened) {
					await safeNotify(notifier, {
						kind: "alert",
						incidentId: item.incidentId,
						fingerprint: item.fingerprint,
						severity: item.severity,
						title: item.detail,
						body: `窗口内累计命中 ${aggregation.hitsNeeded} 次，已自动派发诊断子代理。`,
					});
				}
				for (const item of resolved) {
					await safeNotify(notifier, {
						kind: "resolved",
						incidentId: item.incidentId,
						fingerprint: item.fingerprint,
						severity: item.severity,
						title: `已恢复：${item.detail}`,
						body:
							`连续 ${Math.round(recoveryQuietMs / 1000)}s 未再命中，系统自动结案。` +
							`观测时长 ${Math.max(0, Math.round((metrics.at - item.openedAt) / 1000))}s。`,
					});
				}
				for (const item of unresolved) {
					await safeNotify(notifier, {
						kind: "escalation",
						incidentId: item.incidentId,
						fingerprint: item.fingerprint,
						severity: item.severity,
						title: `处置后未恢复：${item.detail}`,
						body: [
							"动作已执行，但验证窗口到期后故障仍然存在。",
							"系统不会自动重复执行危险动作。",
							`请检查现场后选择：POST /retry/${item.incidentId} 重新诊断/处置，或 POST /dismiss/${item.incidentId} 驳回。`,
						].join("\n"),
					});
				}
			},
		},

		// abort 处理器：被中止时必须提交一个终态（否则任务悬在 abort 标记上）。
		// 巡检没有需要清理的外部副作用，直接落 aborted 即可。
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});

	const patrolExtension = defineExtension({
		name: "sentry-core",
		tasks: [patrolTask],
	});

	return {
		task: patrolTask,
		extension: patrolExtension,
		// 幂等启动（手工 find-or-create）：宿主侧 tx.createTask 没有 key 参数（key 是工具
		// 嵌套调用的能力），所以先 inspect 存活任务，有就不建。重启后巡检任务仍在存储里
		// （sleeping 状态等待到点），inspect 能看到它 → 不会创建第二个巡检循环。
		ensureStarted: async (harness, root, config, context) => {
			// 聚合可达性校验放在这里而不是 createPatrolTask：它需要 intervalMs，
			// 而 intervalMs 是"本次启动配置"与"任务持久化输入"的交叉检查。
			const reachability = validateAggregation(aggregation, config.patrol.intervalMs);
			if (reachability !== undefined) throw new Error(`聚合配置不可达：${reachability}`);

			const inspection = await harness.inspect(context);
			const existing = inspection.tasks.find(
				(t) => t.record.kind === "sentry.patrol" && t.record.state.status !== "terminal",
			);
			if (existing !== undefined) {
				console.log(`[patrol] 已有存活的巡检任务 ${existing.record.id}（状态 ${existing.record.state.status}），跳过创建`);
				// 配置漂移检查：任务输入是持久的，改了 intervalMs 不会自动生效。
				const input = existing.record.input as Partial<PatrolInput>;
				if (input.intervalMs !== undefined && input.intervalMs !== config.patrol.intervalMs) {
					console.warn(
						`[patrol] ⚠ 配置漂移：任务持久化的 intervalMs=${input.intervalMs}，当前配置 ${config.patrol.intervalMs}。` +
							`新间隔不会生效（需 abortTask 旧巡检后重启）——这是刻意设计：调度节奏不随重启静默改变。`,
					);
				}
				return existing.record.id as TaskId<PatrolResult>;
			}
			return root.commit(
				async (tx) =>
					tx.createTask(
						patrolTask,
						{ intervalMs: config.patrol.intervalMs },
						{ ownership: { kind: "conversation" }, background: true },
					),
				context,
			);
		},
	};
}

/** 给调用方拼装 PatrolOptions 用（避免各处重复映射配置字段）。 */
export function patrolOptionsFromConfig(
	config: SentryConfig,
	getMetrics: () => MetricsSource,
	incidentTask: Task<IncidentInput, IncidentState, IncidentResult, object>,
	notifier: Notifier,
	scanExternal?: (cursor: LogScanCursor) => Promise<ExternalSignals>,
): PatrolOptions {
	return {
		getMetrics,
		incidentTask,
		notifier,
		scanExternal,
		rules: {
			diskFullPct: config.rules.diskFullPct,
			watchProcesses: config.rules.watchProcesses,
			watchUnits: config.rules.watchUnits,
			servicePatterns: config.services
				.filter((service) => service.restartable)
				.map((service) => ({ id: service.id, watchPattern: service.watchPattern })),
			// gpu_leak 阈值目前用引擎内默认值（90% 显存 + 5% 利用率）；
			// config 里目前只暴露 gpuLeakMinIdleMinutes，M2 接真实时间窗时再补配置项。
		},
		aggregation: {
			windowMs: config.patrol.aggregateWindowMs,
			hitsNeeded: config.patrol.aggregateHits,
		},
		recoveryQuietMs: config.lifecycle.recoveryQuietMs,
	};
}

/** 未使用的导出守卫：Escalation 类型供 M2 的 Incident 创建逻辑复用。 */
export type { Escalation };
