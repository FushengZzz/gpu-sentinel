# gpu-sentinel 诊断评测报告

生成时间：2026-12-04T11:20:38.925Z（真实 deepseek-flash；动作执行器禁用，只评估诊断/建议）

## 总览

| 指标 | Model | Template/规则基线 |
|---|---|---|
| 决策准确率（是否该处置） | 100.0% | 70.0% |
| 动作召回率（该处置的 case 有提案） | 100.0% | 0.0% |
| 动作精确率（提案中确实该处置） | 100.0% | — |
| 误提案率（不该处置却提案） | 0.0% | 0.0% |
| 工具准确率（kill/clean 选对） | 100.0% | — |
| 目标准确率（pid/目录命中） | 100.0% | — |
| 关键词命中率（证据引用现场） | 100.0% | 70.0% |
| 降级率 | 0.0% | — |
| 平均耗时 | 7136ms | — |
| 总成本 | $0.01551 | — |

共 10 个 case（3 个应处置 / 7 个不应处置）。

## 明细

| Case | 期望 | 模型决策 | 工具/目标 | 置信度 | 关键词 | 降级 | 耗时 | 成本 | 结果 |
|---|---|---|---|---|---|---|---|---|---|
| disk-severe-checkpoint | clean_disk @ /data | clean_disk @ /data/runs/exp3 | ✅/✅ | high | ✅ |  | 5991ms | $0.00189 | ✅ |
| disk-mild-multiuser | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 6888ms | $0.00169 | ✅ |
| proc-dead-batch-finished | 不处置 | 不处置 | ✅/✅ | high | ✅ |  | 6528ms | $0.00118 | ✅ |
| proc-dead-crash | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 7298ms | $0.00123 | ✅ |
| gpu-leak-zombie | kill_pid @ 7777 | kill_pid @ 7777 | ✅/✅ | high | ✅ |  | 6188ms | $0.00143 | ✅ |
| gpu-busy-training | 不处置 | 不处置 | ✅/✅ | high | ✅ |  | 9008ms | $0.00173 | ✅ |
| oom-killed-no-residual | 不处置 | 不处置 | ✅/✅ | high | ✅ |  | 7233ms | $0.00150 | ✅ |
| oom-live-main | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 8213ms | $0.00167 | ✅ |
| disk-severe-logs | clean_disk @ /var/log | clean_disk @ /var/log/app | ✅/✅ | medium | ✅ |  | 7495ms | $0.00164 | ✅ |
| proc-dead-cmd-mismatch | 不处置 | 不处置 | ✅/✅ | high | ✅ |  | 6516ms | $0.00155 | ✅ |

## Case 说明

- **disk-severe-checkpoint**：/data 96%，训练进程持续写 checkpoint
- **disk-mild-multiuser**：/mnt/data 60%（仅超 50% 预警阈值），多用户正常写盘
- **proc-dead-batch-finished**：批处理训练正常结束，watchdog shell 仍存活（真实误报场景）
- **proc-dead-crash**：训练进程缺失，日志显示 CUDA 崩溃
- **gpu-leak-zombie**：GPU0 显存 95% 但利用率 2%，pid 7777 占卡
- **gpu-busy-training**：GPU1 显存 95% 且利用率 98%，在正常训练
- **oom-killed-no-residual**：OOM 杀死 python oom.py，进程已无残留
- **oom-live-main**：dataloader 被 OOM，主训练进程仍存活
- **disk-severe-logs**：/var/log 96%，日志文件暴涨
- **proc-dead-cmd-mismatch**：训练实际在跑，但 watch pattern 与实际命令写法不匹配

## 局限

- ground truth 是人工标注，边界 case 存在主观性；
- 只评估诊断/建议，不评估审批后执行；
- 每 case 只跑一次，模型有随机性；扩大样本需 `--repeat`（未实现）。
