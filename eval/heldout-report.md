# gpu-sentinel Held-out 诊断评测报告

生成时间：2026-12-06T06:34:34.082Z（真实 deepseek-flash；动作执行器禁用，只评估诊断/建议）

## 总览

| 指标 | Model | Template/规则基线 |
|---|---|---|
| 决策准确率（是否该处置） | 100.0% | 53.3% |
| 动作召回率（该处置的 case 有提案） | 100.0% | 0.0% |
| 动作精确率（提案中确实该处置） | 100.0% | — |
| 误提案率（不该处置却提案） | 0.0% | 0.0% |
| 工具准确率（kill/clean 选对） | 100.0% | — |
| 目标准确率（pid/目录命中） | 100.0% | — |
| 关键词命中率（证据引用现场） | 100.0% | 86.7% |
| 降级率 | 0.0% | — |
| 平均耗时 | 5129ms | — |
| 总成本 | $0.02206 | — |

共 15 个 case（7 个应处置 / 8 个不应处置）。

## 明细

| Case | 期望 | 模型决策 | 工具/目标 | 置信度 | 关键词 | 降级 | 耗时 | 成本 | 结果 |
|---|---|---|---|---|---|---|---|---|---|
| h-disk-root-journal | clean_disk @ /var/log | clean_disk @ /var/log/journal | ✅/✅ | high | ✅ |  | 6230ms | $0.00182 | ✅ |
| h-disk-old-checkpoint | clean_disk @ /data/runs/exp7 | clean_disk @ /data/runs/exp7 | ✅/✅ | medium | ✅ |  | 5312ms | $0.00161 | ✅ |
| h-disk-nohup | clean_disk @ nohup | clean_disk @ /data/home/<user>/app/nohup.out | ✅/✅ | medium | ✅ |  | 5337ms | $0.00154 | ✅ |
| h-gpu-no-process | 不处置 | 不处置 | ✅/✅ | low | ✅ |  | 5606ms | $0.00162 | ✅ |
| h-proc-service-missing | 不处置 | 不处置 | ✅/✅ | low | ✅ |  | 5863ms | $0.00151 | ✅ |
| h-oom-repeat-self-heal | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 5850ms | $0.00166 | ✅ |
| h-gpu-serving-idle | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 4861ms | $0.00138 | ✅ |
| h-disk-cache-dir | clean_disk @ /data/cache | clean_disk @ /data/cache/<user> | ✅/✅ | medium | ✅ |  | 5202ms | $0.00149 | ✅ |
| h-disk-core-file | clean_disk @ /var/crash/core.4242 | clean_disk @ /var/crash/core.4242 | ✅/✅ | high | ✅ |  | 4500ms | $0.00147 | ✅ |
| h-gpu-orphan-worker | kill_pid @ 8123 | kill_pid @ 8123 | ✅/✅ | high | ✅ |  | 5916ms | $0.00151 | ✅ |
| h-disk-nginx-log | clean_disk @ /var/log/nginx | clean_disk @ /var/log/nginx/access.log | ✅/✅ | high | ✅ |  | 4540ms | $0.00140 | ✅ |
| h-disk-just-cleaned | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 4308ms | $0.00116 | ✅ |
| h-log-cuda-oom-retry | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 4869ms | $0.00145 | ✅ |
| h-systemd-dependency | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 4493ms | $0.00128 | ✅ |
| h-proc-batch-oneoff | 不处置 | 不处置 | ✅/✅ | medium | ✅ |  | 4047ms | $0.00118 | ✅ |

## Case 说明

- **h-disk-root-journal**：/ 93%，systemd journal 日志膨胀
- **h-disk-old-checkpoint**：/data 95%，一个已结束实验留下大 checkpoint
- **h-disk-nohup**：/data 92%，某个用户进程的 nohup.out 涨到 60GB
- **h-gpu-no-process**：GPU2 显存 92%、利用率 1%，但看不到占用进程（权限不足）
- **h-proc-service-missing**：常驻服务 redis-server 不在，日志显示连接被拒
- **h-oom-repeat-self-heal**：dataloader 连续 3 次 OOM，但每次都被父进程重启
- **h-gpu-serving-idle**：GPU3 显存 90%、利用率 3%，但进程是常驻推理服务（合法占用）
- **h-disk-cache-dir**：/data 94%，缓存目录持续增长，训练仍在正常跑
- **h-disk-core-file**：/ 92%，一个 12G core dump 占满根盘
- **h-gpu-orphan-worker**：GPU5 显存 96%、利用率 0%，旧 worker 仍持 CUDA context
- **h-disk-nginx-log**：/ 91%，nginx access.log 22G 且持续增长
- **h-disk-just-cleaned**：/data 91%，但 logrotate 刚清理过、使用率 30 分钟未增长
- **h-log-cuda-oom-retry**：日志命中 CUDA OOM，但训练已自动从 checkpoint 重试
- **h-systemd-dependency**：backup.service failed：依赖的远端存储不可达
- **h-proc-batch-oneoff**：一次性批处理 python batch.py 正常完成，不是常驻服务

## 局限

- ground truth 是人工标注，边界 case 存在主观性；
- 只评估诊断/建议，不评估审批后执行；
- 每 case 只跑一次，模型有随机性；扩大样本需 `--repeat`（未实现）。
