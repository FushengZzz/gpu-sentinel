# gpu-sentinel

实验室 GPU 服务器的**值班 Agent**：7×24 定时巡检、故障自动诊断、处置动作经人工审批后执行。
基于 [Pi Durable](https://earendil.com/posts/pi-durable/)（Earendil 的持久化 agent 运行时，2026-10 随 Pi 1.0 发布）构建。

**核心命题**：agent 的每一步都落盘，所以进程随时可以被杀——巡检不会漏拍、诊断不会中断、审批不会丢。

```
巡检每 60s ─→ 规则命中 3 次 ─→ 开单 ─→ 诊断子代理 ─→ 产出报告与建议
                                                          │
                    台账 ←── 同事务写入 ←──────────────────┘
                      │
                      └─→ 建议处置 → 白名单校验 → 目标身份快照 → 人工审批 → 执行
                                                                    ↑
                                              HTTP /approve（进程重启后审批仍有效）
```

---

## 实测数据

| 指标 | 结果 | 测量方式 |
|---|---|---|
| **崩溃恢复率** | **100%**（50/50 轮） | `kill -9` 随机中断 × 50，重启验证流程完成 |
| **重复副作用** | **0 次** | 每轮动作执行记录恒为 1 条 |
| **平均恢复耗时** | **1.06s**（最大 2.11s） | 恢复轮启动 → 流程完成 |
| **上下文峰值抑制** | **59%**（2055 → 836 token） | 24 轮长会话，开/关 compaction 对比 |
| **检测 → 报告（proc_dead，n=10）** | **local P50 9.4s / P95 11.1s；SSH P50 14.0s / P95 18.3s** | 巡检升级 → 报告落账；同一故障场景各跑 10 次，全部 reported、0 降级 |
| **单次 incident 成本** | **$0.0023 ～ $0.0034** | 真实 deepseek-flash；真实 SSH 单次诊断实测 |
| **外推月成本** | **约 $0.35–0.5/月** | 每天 5 个 incident × 30 天 |
| **诊断评测（训练集 10 case）** | **10/10 决策、误提案 0、7.1s/$0.0155** | 真实模型；提示词在同一集迭代，存在过拟合，见 [eval](eval/README.md) |
| **诊断评测（held-out 15 case）** | **15/15 决策、误提案 0、5.1s/$0.0221** | 未参与提示词调优；7 正/8 负，模板基线 53.3% |
| **远端动作冒烟** | **kill / clean / restart 全通过** | 2026-12-04 `cv2026`，独立脚本，不含巡检/分诊 |
| **local 模式冒烟** | **6 个巡检周期，指标/journal/files 日志正常** | 2026-12-04 远端临时目录，`dryRun=true` |
| **systemd failed 实测** | **真实 failed unit 3 拍开单（inc-2）** | 2026-12-05 `cv2026-data-quota.service` |
| 单元/集成测试 | **274 项全绿** | `npm test` |
| 代码规模 | 源码 ~4.1k 行 / 测试 ~2.6k 行 | — |

> 时延基准为 2026-12-08 的 `proc_dead` 场景，各 10 次；P95 为 nearest-rank（n=10 时等于最大值）。早先 3.5s（合成）/ 13.9s（真实 SSH）是单次 `disk_full` 样本，不与本基准混用。详见 [latency-benchmark.md](docs/latency-benchmark.md)。

复现：

```bash
npm test                                        # 274 项
npm run eval                                    # 10 个诊断 case（真实模型，约 $0.016）
npm run eval:heldout                            # 15 个 held-out case（约 $0.022）
npm run smoke:remote -- --plan                  # 远端动作冒烟测试：只打印计划，不连接服务器
npx tsx scripts/chaos.ts --runs 50              # 混沌测试（约 2.5 分钟）
npx tsx scripts/compaction-report.ts            # compaction 成本实验
npx tsx scripts/cost-report.ts                  # 真实模型成本（需 API key，约 $0.01）
```

详细报告：[混沌测试](docs/M4-chaos.md) · [Compaction 实验](docs/M4-compaction.md) · [真实成本实验](docs/M4-cost.md) · [M1 演示](docs/M1-demo.md) · [M2 演示](docs/M2-demo.md)

---

## 它解决什么真实问题

实验室共享 GPU 服务器反复出现四类小事故，靠轮值同学人工巡检：

| 问题 | 现状痛点 |
|---|---|
| 磁盘被训练 checkpoint 写满 | 所有实验静默失败，靠人登录才发现 |
| 长训练任务挂死（OOM/NCCL） | 无人察觉，浪费几天卡时 |
| 僵尸进程占着显存 | 新任务排队等一个已死的进程 |
| 巡检靠人工 | 响应慢、漏检、交接靠吼 |

**人力成本集中在诊断**（谁干的、能不能删、删了毁不毁实验），而不是发现（阈值判断）。
所以本项目的分层是：**代码做阈值判断，agent 做开放式诊断，人只批准危险操作**。

---

## 为什么用 Pi Durable

普通 agent 框架里，agent 是「进程内的对象」，进程一死全没了。Pi Durable 里 agent 是「存储里的状态机」，进程只是临时执行器。三处关键差异：

| 能力 | 普通做法 | 本项目 |
|---|---|---|
| **定时巡检** | `setInterval`（进程死=定时器死） | 任务 `sleeping` 状态落盘，重启后到点唤醒 |
| **等人工审批** | `await new Promise()`（进程死=等待消失） | 审批请求落盘为 `sleeping`，**进程重启后仍在等** |
| **副作用幂等** | 靠代码自觉 | 工具声明 `replay: "safe"`，框架据此决定重跑还是报中断 |

第三点尤其重要：混沌测试证明「每轮 kill -9 后动作恰好执行 1 次」——这靠的是持久化 checkpoint + 审批流程的 memo 幂等，而不是运气。

---

## 架构

```
┌──────────────── 任何会话的模型 ────────────────┐
│  read_metrics / read_logs / ps / submit_diagnosis │  ← 全部只读或"提建议"
└──────────────────────────────────────────────────┘
                        │ 模型只输出结构化建议，零写权限
                        ▼
        ┌─────────── Incident.apply 阶段 ───────────┐
        │ 白名单 → 目标身份快照 → 审批停靠 → 身份比对 │
        │        → 执行（dry-run / 真实）            │
        └───────────────────────────────────────────┘
                        ▲
         HTTP /approve /deny  POST（人从任何设备点）
```

**三个设计决策**：

1. **模型零写权限**：诊断只产出结构化建议（`submit_diagnosis` 工具填表），处置由系统执行。理由见 [design.md §5.6](docs/design.md)——模型的价值观对齐不该被 prompt 骗术绕过，而"计划-执行分离"也让审计链更清晰。

2. **审批绑定目标身份，不是类别**：白名单回答"这类进程允不允许杀"，审批回答"**这一个**要不要杀"。批准后 pid 若被系统复用（新进程同样在白名单内），执行前的身份比对会拒绝并要求重新审批。

3. **危险能力的默认值是关闭的**：`actions.dryRun` 默认 `true`；`clean_disk` 在 v1 只产出清理计划，不自动删文件。

4. **结案自动、驳回由人**：连续 `recoveryQuietMs` 无命中且维度可观测 → 系统自动 `closed`（MTTR 可测）；误报只能由人经 `POST /dismiss/:incidentId` 驳回，并写入该指纹的抑制窗口（默认 6h），窗口内不再开单，`POST /release/:incidentId` 可提前释放。

5. **清理审批的是文件清单，不是目录**：`clean_disk` 先只读扫描生成 manifest（支持子目录/具体文件、include/exclude、每目录保留最新 N 个、单次上限），审批键绑定清单摘要；执行用 `rename` 移入 `.sentry-trash/<digest>`（可人工移回），执行前逐个重核 inode/size/mtime。永久 purge 与保留期是后续步骤。

6. **“解决不了”也要发声，但不刷屏**：模型可以给 `report_only`，并填 `escalation_urgency` / `human_action`；只有 medium/high 才用 `escalation` 通知推飞书，low 走普通报告。低风险、正常结束、已自愈的仍填 `none`，不升级。

7. **重启只认配置里的精确服务**：`services[]` 声明 `id`、systemd `unit` 和必须完全相等的 `watchPattern`；模型只能填 `serviceId`，不能编 unit。只有 `Result != success` 的失败/停止状态才可重启，正常退出、冷却期、超过尝试次数都会被拒绝；审批键绑定 `serviceId + recipeDigest`。

8. **处置后要验证，不把 applied 当成功**：动作成功先记 `applied + verifyAt`；到点故障仍在 → `unresolved` + `escalation`，不会自动重复危险动作。人确认后可 `POST /retry/:incidentId` 关掉旧单，下一拍重新开单；也可 `POST /dismiss`。如果故障恢复，`unresolved` 同样会在 quiet 窗口后自动结案。

---

## 快速开始

```bash
npm install
cp config.example.json config.json
cp .env.example .env        # 填 DEEPSEEK_API_KEY

npm run build
npm start                   # 守护进程：巡检 + 分诊 + 审批通道 :4780
npm run status              # 另一个终端：查看台账与最近报告

# 人工驳回误报（写入该指纹的抑制窗口）/ 提前释放（daemon 运行时）
curl -X POST localhost:4780/dismiss/inc-1 -H 'content-type: application/json' -d '{"reason":"同学主动腾卡"}'
curl -X POST localhost:4780/release/inc-1

# 处置后未恢复（unresolved）：确认后关闭旧单，下一拍重新开单
curl -X POST localhost:4780/retry/inc-1

# daemon 运行时向主会话提问（同进程，不另起写库；主会话有 read_ledger 工具）
curl -X POST localhost:4780/ask \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer <server.token>' \
  -d '{"question":"最近24小时有什么故障？按状态列出。","timeoutMs":60000}'
```

演示（不需要真实 GPU 服务器，用合成指标剧本）：

```bash
rm -rf data
CONFIG_PATH=scripts/demo-fast.json node dist/index.js     # 磁盘从 50% 爬到 96% → 开单 → 诊断
CONFIG_PATH=scripts/demo-approval.json npx tsx scripts/demo-http.ts   # 走 HTTP 审批通道
CONFIG_PATH=scripts/demo-approval.json npx tsx scripts/demo-restart.ts phase1  # 停靠在审批后退出
CONFIG_PATH=scripts/demo-approval.json npx tsx scripts/demo-restart.ts phase2  # 新进程批准并执行
```

**直接部署在服务器上（本地采集）**：把 `metrics.source` 改成 `"local"`，不需要 sshd；日志默认读内核 journal，也可以显式配置 files/journal 源：

```jsonc
"metrics": { "source": "local" },
"logs": {
  "sources": [
    { "name": "own_train", "kind": "files", "roots": ["~/data"], "patterns": ["*.log", "*.out"], "maxFiles": 3, "maxAgeMinutes": 240 },
    { "name": "kernel", "kind": "journal", "kernel": true, "since": "-30min" }
  ]
}
```

`local` 与 `ssh` 复用同一套指标命令、日志发现/读取逻辑和预算控制，只是执行层从 `ssh` 换成本地 `bash`；clean/restart 也走本地执行器。已在 `cv2026` 的临时目录用 `local + dryRun=true` 跑过 6 个巡检周期（8 张 GPU、磁盘、进程、OOM 均正常），并单独验证了 journal 与 files 日志源。

接另一台真实服务器：把 `metrics.source` 改成 `"ssh"`，推荐用 `~/.ssh/config` 别名（ProxyJump/密钥都交给 ssh）：

```jsonc
"metrics": { "source": "ssh", "ssh": { "alias": "cv2026" } },
"logs": {
  "sources": [
    { "name": "own_train", "kind": "files", "roots": ["~/data"], "patterns": ["*.log", "*.out"], "maxFiles": 3, "maxAgeMinutes": 240 },
    { "name": "kernel", "kind": "journal", "kernel": true, "since": "-30min" }
  ]
}
```

指标命令是硬编码白名单（`df -P` / `nvidia-smi --query-gpu` / `ps -eo` / `journalctl -k`），通过 `execFile` 传 argv；
日志支持**命名源**：`files` 源先 `find` 最近修改的匹配文件再 `tail`，`journal` 源走 `journalctl`；
主会话额外有 `read_ledger({hours})`：按最近 N 小时过滤主会话台账，返回每张单的故障内容、状态、报告摘要、结案/驳回/升级和动作结果，用于直接问“最近一天有什么故障”。
模型用 `list_logs` 发现源、`read_logs({source, lines, since, pid, pattern, priority})` 读取：
`pid` 会读 `/proc/<pid>/fd` 找该进程打开的日志并附带 `journalctl _PID`，`pattern` 做固定子串过滤，
`priority` 覆盖 journal 优先级；输出带来源/空/无权限/截断状态与总预算。
旧的 `metrics.ssh.logPaths` + `includeKernelLog` 仍兼容（自动变成 files + kernel 源）。
SSH 源下 `clean_disk` 的清单在远端用 `realpath + find` 生成（审批卡片显示远端真实路径）；`dryRun=false` 时由 `RemoteActionRunner` 逐文件 stat 重核后在远端 `mv` 到隔离区。

## 检测覆盖

除了四个指标规则，巡检还会做两类外部信号扫描：

| 类型 | 条件 | 配置 |
|---|---|---|
| `log_error` | 最近 N 行日志命中 CUDA OOM/NCCL/No space/I/O error/segfault/Xid 等高信号模式 | `logs.errorScan`（local/ssh 默认开启，synthetic 跳过） |
| `systemd_failed` | `systemctl show <unit>` 的 `ActiveState=failed` | `rules.watchUnits` |

```jsonc
"rules": {
  "watchUnits": ["redis-server.service", "inference.service"]
},
"logs": {
  "errorScan": {
    "enabled": true,
    "lines": 200,
    "since": "-10min",
    "patterns": [],         // 空 = 使用内置模式；自定义按固定子串匹配
    "intervalMs": 300000    // 实际扫描间隔，避免每拍扫描大目录
  }
}
```

日志/systemd 探测失败时，这一拍不会把它们当成“已恢复”；对应单据会继续保持，直到真正探测到恢复。systemd 目前只监控 **system scope** 的 unit。

日志扫描有 **per-source 游标**：每个源记录已经处理过的错误行 hash，游标随巡检 checkpoint 持久化。旧错误行不会在每 5 分钟扫描时反复开单；新错误行（例如带新时间戳的新一条 CUDA OOM）才会触发。`log_error` 是新行事件，首条即升级，不再等 3 拍。

## 通知格式

IM 消息只保留决策所需信息，完整证据仍写台账：

- 标题：`[P3] clean_disk · /data/runs/exp3`，不再重复“需要审批”；
- 报告：结论 + 最多 3 条关键证据 + 建议 + 置信度；
- 审批：结论 + 理由 + 清单摘要（前 5 个文件）+ 审批页链接；
- 完整清理清单在 `/review/:taskId/:key` 页面；完整 evidence 在 `sentry.report` 条目/`inspect` 输出里；
- fingerprint 不再出现在 IM，只保留单据号。

需要重启常驻服务时，先在 `rules.watchProcesses` 里放一个精确 pattern，再在 `services` 里声明 systemd unit：

```jsonc
"rules": { "watchProcesses": ["^redis-server"] },
"services": [
  {
    "id": "redis",                         // 模型唯一可引用的名字
    "unit": "redis-server.service",
    "watchPattern": "^redis-server",       // 必须与 watchProcesses 完全相等
    "restartOn": ["failed"],               // 正常退出（Result=success）永不重启
    "startupGraceMs": 5000,
    "maxAttemptsPerIncident": 1,
    "cooldownMs": 1800000
  }
]
```

`restart_service` 同样走审批；`actions.dryRun` 默认 true 时只生成计划。SSH 源下由 `RemoteActionRunner` 在远端执行 `systemctl restart`；system scope 需要 `services[].sudo: true` 且配置免密 sudo（`sudo -n`），user scope 走 `systemctl --user`。远端 kill/clean 也已接上。
诊断子代理默认最多 **10 轮工具**（`incident.maxTurns` 可调）；工具轮数用尽会降级为模板报告，不会卡死。
真实课程训练机的接入细节属于本地资料，不随公开仓库上传。

---

## 项目结构

```
src/
├─ harness.ts           # 装配：SQLite + 扩展 + 任务（唯一的启动路径）
├─ index.ts             # 入口：daemon / --ask / --status
├─ config.ts            # 配置 schema（pi-schema 校验 + 默认值）
├─ ledger.ts            # 值班台账（defineDoc + 状态机 + MTTR/时延统计）
├─ diagnosis.ts         # 诊断报告的结构化提交（工具 + document）
├─ notify.ts            # 通知渠道（webhook / 日志降级）
├─ server.ts            # 审批 HTTP 通道（/approve /deny /pending）
├─ approval/            # 审批决策（flow 唯一实现）+ 键 + 信号
├─ tasks/               # 巡检任务 / 分诊任务（durable 状态机）
├─ tools/               # 只读工具 + 高危动作校验/执行器 + systemd 服务重启
├─ metrics/             # 指标源（合成 / 本地 / SSH）+ 日志源 + 渲染
├─ rules/               # 规则引擎 + 指纹 + 聚合（纯函数）
└─ log.ts               # 延迟日志（commit 成功后才输出）

scripts/
├─ chaos.ts / chaos-worker.ts   # 混沌测试（kill -9 × N，量化恢复）
├─ compaction-report.ts         # compaction 成本实验
├─ demo-*.ts                    # 各阶段演示
└─ inspect.ts / close.ts        # 运维工具

eval/
├─ cases.ts                     # 10 个训练/回归 case（带 ground truth）
├─ heldout-cases.ts             # 15 个 held-out case（未参与调优）
├─ run.ts                       # 真实模型评测 runner（MemoryStorage，动作禁用）
└─ report.md / heldout-report.md + *.json   # 模型 vs 模板基线的结果
```

---

## 值得一读的取舍

| 决策 | 位置 | 理由 |
|---|---|---|
| 规则层留在代码，agent 只做诊断 | `rules/` vs `tasks/incident.ts` | 确定性的事不给模型 |
| 模型只建议、系统执行 | `diagnosis.ts` | 保守模型的价值观不该被骗术绕过；审计链更清晰 |
| 审批等待落盘而非 `await` | `approval/flow.ts` | 进程随时可能死，等待必须是数据 |
| 卡片去重导致"通知只有一次" | `flow.ts` memo | 正确（不轰炸人），但需 `/pending` 兜底——见 [chaos 报告 §5.1](docs/M4-chaos.md) |
| 自动结案需要"维度可观测" | `lifecycle.ts` | "没看到"不等于"恢复了"：GPU/挂载点采集缺失时不结案 |
| dismiss 是价值判断，不是观测 | `server.ts` | 只经 HTTP 由人提交；模型零写权限、CLI 不提供 dismiss |
| 台账 `history: "latest"` 而非 rewindable | `ledger.ts` | 流水记录无需时间旅行，省存储 |
| 采集失败退避重试，不让巡检 faulted | `tasks/patrol.ts` | 单次 SSH 抖动不该让 7×24 巡检永久停摆；连续失败发 `system` 通知 |
| `/pending` 只认审批信号，`/health` 暴露 patrol | `server.ts` | 巡检定时睡眠不是待审批；巡检异常要能被运维看见 |
| `report_only` 只发 escalation，不弹审批 | `diagnosis.ts` + `incident.propose` | 没有副作用就不该让人批准；只升级中/高优先级，避免告警疲劳 |
| restart 绑定 `serviceId + recipeDigest`，只重启失败退出的 systemd unit | `tools/services.ts` | 正则不足以安全重启；正常退出被拉起会制造假任务；配置变化必须重审 |

---

## 局限（诚实清单）

1. **SSH / local 源已在真实训练机验证，但不是长期生产运行**：完成真实指标/日志/pid/clean 规划、30 分钟 SSH 压测，以及 local + dry-run 40+ 小时长跑（跨多次重启恢复）；尚未做 7d soak、网络故障注入与多机部署。
2. **远端动作已做独立冒烟，但未跑巡检全链路**：2026-12-04 在 `cv2026` 上用独立脚本验证了远端 `kill_pid`、`clean_disk`（mv 到隔离区）、`restart_service`（`systemctl --user restart`）均能执行并清理；尚未在巡检/分诊/审批全链路中做真实动作回归。默认仍 `dryRun=true`；system scope 需 `services[].sudo` 和免密 sudo。远端永久 purge/保留期仍未实现。
3. **混沌测试只覆盖进程被杀**，未覆盖机器断电（SQLite `synchronous=NORMAL` 可能丢最新一次提交，是已知权衡）。
4. **审批通知是一次性的**：卡片有 memo 去重不会重发，需要人主动看 `/pending`（30 分钟后自动过期）。
5. **单写者**：同一时刻只能有一个进程写 `agent.sqlite`（pi-durable 的约束，部署需保证）。
6. **诊断评测规模小、held-out 仍由作者编写**：训练集 10/10 是在同一批 case 上迭代提示词得到的；held-out 15/15 证明没有只记住句式，但只有 7 正/8 负，不能代表通用准确率，见 [eval/README.md](eval/README.md)。

---

## 文档索引

| 文档 | 内容 |
|---|---|
| [HANDOFF.md](HANDOFF.md) | **交接文档**：现状、代码结构、调度逻辑、决策与踩坑清单 |
| [requirements.md](docs/requirements.md) | 功能/非功能需求、量化验收标准、Out of Scope |
| [design.md](docs/design.md) | 架构、模块设计、时序、ADR、测试策略 |
| [task.md](docs/task.md) | 里程碑与任务清单（含每项的实测结论） |
| [M1-demo.md](docs/M1-demo.md) | 骨架与恢复演示 |
| [M2-demo.md](docs/M2-demo.md) | 分诊闭环演示 |
| [feishu-demo.md](docs/feishu-demo.md) | 真实模型 + 飞书审批全流程演练 |
| [M4-chaos.md](docs/M4-chaos.md) | 混沌测试报告 |
| [M4-compaction.md](docs/M4-compaction.md) | Compaction 成本实验报告 |
| [M4-cost.md](docs/M4-cost.md) | 真实模型成本实验报告 |
| [eval/README.md](eval/README.md) | 诊断评测：训练集 + held-out、指标定义、提示词迭代与过拟合说明 |
| [eval/report.md](eval/report.md) | 训练/回归集结果表（模型 vs 模板基线） |
| [eval/heldout-report.md](eval/heldout-report.md) | held-out 集结果表（未参与调优） |

## 技术栈

TypeScript 5.9（strict + `noUnusedLocals`）· Node 24 · `@earendil-works/pi-durable` 1.7.0 · SQLite · DeepSeek（`deepseek-flash`）

## License

MIT
