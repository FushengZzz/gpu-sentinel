# gpu-sentinel Held-out 诊断评测报告

生成时间：2026-12-04T11:32:09.684Z（真实 deepseek-flash；动作执行器禁用，只评估诊断/建议）

## 总览

| 指标 | Model | Template/规则基线 |
|---|---|---|
| 决策准确率（是否该处置） | 100.0% | 57.1% |
| 动作召回率（该处置的 case 有提案） | 100.0% | 0.0% |
| 动作精确率（提案中确实该处置） | 100.0% | — |
| 误提案率（不该处置却提案） | 0.0% | 0.0% |
| 工具准确率（kill/clean 选对） | 100.0% | — |
| 目标准确率（pid/目录命中） | 100.0% | — |
| 关键词命中率（证据引用现场） | 100.0% | 85.7% |
| 降级率 | 0.0% | — |
| 平均耗时 | 8302ms | — |
| 总成本 | $0.01131 | — |

共 7 个 case（3 个应处置 / 4 个不应处置）。

## 明细

| Case | 期望 | 模型决策 | 工具/目标 | 置信度 | 关键词 | 降级 | 耗时 | 成本 | 结果 |
|---|---|---|---|---|---|---|---|---|---|
| h-disk-root-journal | clean_disk @ /var/log | clean_disk @ /var/log/journal | ✅/✅ | high | ✅ |  | 7910ms | $0.00149 | ✅ |
| h-disk-old-checkpoint | clean_disk @ /data/runs/exp7 | clean_disk @ /data/runs/exp7 | ✅/✅ | medium | ✅ |  | 7747ms | $0.00176 | ✅ |
| h-disk-nohup | clean_disk @ nohup | clean_disk @ /data/home/<user>/app/nohup.out | ✅/✅ | high | ✅ |  | 8457ms | $0.00166 | ✅ |
| h-gpu-no-process | 不处置 | 不处置 | ✅/✅ | low | ✅ |  | 7544ms | $0.00141 | ✅ |
| h-proc-service-missing | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 9482ms | $0.00171 | ✅ |
| h-oom-repeat-self-heal | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 8472ms | $0.00181 | ✅ |
| h-gpu-serving-idle | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 8500ms | $0.00147 | ✅ |

## Case 说明

- **h-disk-root-journal**：/ 93%，systemd journal 日志膨胀
- **h-disk-old-checkpoint**：/data 95%，一个已结束实验留下大 checkpoint
- **h-disk-nohup**：/data 92%，某个用户进程的 nohup.out 涨到 60GB
- **h-gpu-no-process**：GPU2 显存 92%、利用率 1%，但看不到占用进程（权限不足）
- **h-proc-service-missing**：常驻服务 redis-server 不在，日志显示连接被拒
- **h-oom-repeat-self-heal**：dataloader 连续 3 次 OOM，但每次都被父进程重启
- **h-gpu-serving-idle**：GPU3 显存 90%、利用率 3%，但进程是常驻推理服务（合法占用）

## 局限

- ground truth 是人工标注，边界 case 存在主观性；
- 只评估诊断/建议，不评估审批后执行；
- 每 case 只跑一次，模型有随机性；扩大样本需 `--repeat`（未实现）。
