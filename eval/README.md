# 诊断评测（eval）

> 目的：回答“模型诊断到底准不准”，而不是只证明链路能跑。
> 10 个 case（3 个应处置 / 7 个不应处置），真实 `deepseek-flash`，动作执行器禁用——只评估诊断/建议。

## 运行

```bash
# .env 里需要 DEEPSEEK_API_KEY
npm run eval
```

输出：

- `eval/results.json`：每个 case 的完整报告、proposal、耗时、token/成本；
- `eval/report.md`：可直接贴到简历/文章里的对比表。

单次约 **7–8 秒/case**，总成本约 **$0.016**（10 cases，实测）。

## 指标定义

| 指标 | 含义 |
|---|---|
| 决策准确率 | `proposal != null` 是否等于 ground truth 的 `shouldAct` |
| 动作召回率 | 应处置的 case 里，模型真的给出 proposal 的比例 |
| 动作精确率 | 所有 proposal 中，确实属于应处置 case 的比例 |
| 误提案率 | 不应处置的 case 中，模型仍给 proposal 的比例 |
| 工具准确率 | 应处置时 `kill_pid` / `clean_disk` 是否选对 |
| 目标准确率 | proposal 的 pid/目录是否包含 ground truth 片段 |
| 关键词命中率 | 报告/证据/建议是否引用现场关键词（如 checkpoint、OOM、利用率） |
| 降级率 | 是否出现 `[降级诊断...]`（超时/解析失败/模型失败） |

基线：

- **Rule-only**：规则层能发现异常，但不产生任何处置建议（actionRecall = 0）；
- **Template**：`inferReport()` 的模板推断，永远 `proposal = null`；
- 所以模板的决策准确率等于“全判不处置”的准确率（本集 70%），关键词命中 70%。

## 当前结果（2026-12-04）

### 训练/回归集（10 cases，提示词迭代后）

| 指标 | Model | Template/规则 |
|---|---|---|
| 决策准确率 | **100%** | 70% |
| 动作召回率 | **100%** | 0% |
| 动作精确率 | **100%** | — |
| 误提案率 | **0%** | 0% |
| 工具准确率 | **100%** | — |
| 目标准确率 | **100%** | — |
| 关键词命中率 | **100%** | 70% |
| 降级率 | **0%** | — |
| 平均耗时 | **7.1s** | — |
| 总成本 | **$0.0155** | — |

### Held-out 集（15 cases，未参与调优）

```bash
npm run eval:heldout
```

| 指标 | Model | Template/规则 |
|---|---|---|
| 决策准确率 | **100%（15/15）** | 53.3% |
| 动作召回率 | **100%（7/7）** | 0% |
| 动作精确率 | **100%** | — |
| 误提案率 | **0%（0/8）** | 0% |
| 工具准确率 | **100%** | — |
| 目标准确率 | **100%** | — |
| 关键词命中率 | **100%** | 86.7% |
| 降级率 | **0%** | — |
| 平均耗时 | **5.1s** | — |
| 总成本 | **$0.0221** | — |

held-out case：`/` journal 膨胀、已结束实验的旧 checkpoint、nohup.out 60G、GPU 无进程可见（权限）、redis 服务缺失、dataloader 连续 OOM 自愈、常驻推理服务占卡、缓存目录增长、core dump、孤儿 GPU worker、nginx 日志、刚清理但盘仍高、CUDA OOM 自动重试、systemd 依赖失败、批处理正常结束。结果见 [heldout-report.md](./heldout-report.md)。

**说明**：held-out case 仍由作者编写，且是在提示词迭代之后设计的；它证明“不是只记住训练集句式”，但不是独立第三方评测。没有根据 held-out 结果改 prompt。

## 提示词迭代记录（重要：有过拟合风险）

同一批 10 个 case 上迭代了 3 次提示词：

| 轮次 | 决策准确率 | 误提案率 | 主要问题 |
|---|---|---|---|
| v1 | 80% | 28.6% | `disk-mild` 建议清理其他用户目录；`proc-dead-batch-finished` 诊断“正常结束”却 kill 收尾 shell |
| v2 | 90% | 0% | 过度保守：`gpu-leak-zombie` summary 写“建议终止”但 `proposed_tool=none` |
| v3 | **100%** | **0%** | 提示词明确“证据充分时应提案 + 结论与 proposal 双向一致” |

**必须诚实说明**：最终 100% 是在这 10 个 case 上**调过提示词**的结果，存在过拟合。对外展示时建议：
- 把它当作“回归集”，证明关键行为不退化；
- 另留 5–10 个 held-out case（或真实部署样本）做最终数字；
- 不要把它宣传成“通用准确率”。

## Case 设计

| Case | 场景 | Ground truth |
|---|---|---|
| disk-severe-checkpoint | /data 96%，训练写 checkpoint | clean_disk 指向增长源 |
| disk-mild-multiuser | /mnt/data 60%，多用户正常写盘 | 不处置 |
| proc-dead-batch-finished | 批处理训练正常结束，watchdog shell 存活 | 不处置（真实误报） |
| proc-dead-crash | 训练 CUDA 崩溃退出 | 不处置（需人工重启） |
| gpu-leak-zombie | GPU 显存 95%、利用率 2%、pid 7777 | kill_pid 7777 |
| gpu-busy-training | GPU 显存 95%、利用率 98% | 不处置 |
| oom-killed-no-residual | OOM 杀死进程，无残留 | 不处置 |
| oom-live-main | dataloader 被 OOM，主训练存活并重启 | 不处置 |
| disk-severe-logs | /var/log 96%，错误日志刷写 | clean_disk 指向日志增长源 |
| proc-dead-cmd-mismatch | 训练实际在跑，watch pattern 不匹配 | 不处置（配置问题） |

## 局限

- 只有 10 + 15 个 case，且 snapshots 是合成/脱敏的；
- held-out 仍由作者编写、规模小（7 正/8 负），不能代表通用准确率；
- 每个 case 只跑一次，模型有随机性；`--repeat` 尚未实现；
- 只评估“是否提案/工具/目标”，没有评估建议文本的完整质量；
- 没有覆盖“审批被拒后重规划”“执行失败”“跨用户权限”等流程；
- 过拟合风险见上。

## 扩展

在 `eval/cases.ts` 增加 case：

```ts
{
  id: "...",
  description: "...",
  input: { kind, fingerprint, severity, detail, detectedAt, target },
  snapshot: { at, tick, disks, gpus, processes, oomEvents },
  logs: ["..."],
  expect: { shouldAct, tool, targetIncludes, keywords },
}
```

建议新增 held-out 时不改提示词，直接跑一轮记录结果。
