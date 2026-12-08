# 巡检 → 报告时延基准（2026-12-08）

> 目的：给“检测→报告 3.5s/13.9s”补上可重复的样本和分位数，避免把单次样本当成 P50。

## 方法

- 场景固定为 `proc_dead`：`watchProcesses=["__latency_probe__"]`，真实巡检在第一个周期命中并开单。
- 每个样本使用独立 SQLite、独立进程；真实 `deepseek-flash` 诊断，`actions.dryRun=true`。
- 时延从台账读取：`reportedAt - openedAt`，与 `--status` 的 `avgTimeToReportMs` 同口径。
- 不等待人工审批；报告落账后立即退出。因此统计的是“巡检升级 → 诊断报告写入台账”，不是审批/处置耗时。
- `local`：在 `cv2026` 上直接跑 `metrics.source=local`；`SSH`：从 Windows 工作站通过 SSH 采集同一台机器。
- 聚合参数：`intervalMs=1000`、`aggregateWindowMs=1000`、`aggregateHits=1`；不包含默认 3 次聚合确认窗口。

## 结果（每组 n=10）

| 来源 | P50 | P95* | min | max | mean | sd |
|---|---:|---:|---:|---:|---:|---:|
| local（cv2026 本机） | **9.4s** | **11.1s** | 8.0s | 11.1s | 9.5s | 1.1s |
| SSH（Windows → cv2026） | **14.0s** | **18.3s** | 12.0s | 18.3s | 14.6s | 2.0s |

\* n=10 时 P95 采用 nearest-rank，实际等于最大值；要得到稳定的 P95 需要 30–50 个样本。

原始值（毫秒，升序）：

- local：`8018, 8099, 8585, 8998, 9381, 9506, 10153, 10391, 10885, 11133`
- SSH：`11973, 12312, 13261, 13641, 13670, 14299, 15338, 16090, 17462, 18345`

20 个样本全部 `status=reported`，`degraded=0`。

## 解释

- local 比 SSH 少约 5s，主要是 SSH 每条采集/日志命令的往返开销；两者诊断模型相同。
- 这组数据只覆盖一个故障类型（缺失关键进程），不能外推成所有故障的通用 P50。
- 早先的 3.5s（合成）/ 13.9s（真实 SSH）是**单次 `disk_full` 样本**，样本量 1，不与本表混用。
- 复现脚本：`scripts/latency-probe.mjs`；配置与原始 JSONL 在本地 `data/latency/`（不入库）。
