# 交接文档（HANDOFF）

> 给接手本项目的会话/开发者。读完这一份就能继续开发，不需要回溯之前的对话历史。
> 最后更新：2026-12-04 · 在生命周期之上补了处置后验证（applied → unresolved → retry）

---

## 0. 一句话现状

**M1–M4 + 生命周期 + report_only/restart + 远端/本地动作 + 日志/systemd 规则全部完成**：一个基于 Pi Durable 的实验室 GPU 服务器值班 Agent，274 项测试全绿，
混沌测试 50 轮恢复率 100%、重复副作用 0。**核心功能完整，剩下的是打磨与外设接入**（见 §8）。
单据可以自动结案（观测恢复）、人经 HTTP 驳回（误报），dismiss 后同指纹进入抑制窗口且可释放；
动作执行后进入验证窗口，若故障仍在则转 `unresolved` 并升级，人可 `/retry` 后重新开单；
诊断可以 `report_only` 升级给人，也可以对配置声明的 systemd 服务提出 `restart_service`（审批后执行，默认 dry-run）。

```bash
cd "D:/Pi durable/gpu-sentinel"
npm install && npm run build && npm test     # 274 项应全绿
```

| 事实 | 值 |
|---|---|
| 框架版本 | `@earendil-works/pi-durable@1.7.0`（**精确锁版本，不要随便升**） |
| 运行时 | Node ≥ 22.19（开发用 24.x）· TS 5.9 strict + `noUnusedLocals` |
| 模型 | `deepseek-flash`（经 pi-ai 原生 `deepseekProvider()`） |
| 存储 | SQLite `./data/agent.sqlite`（单写者） |
| 规模 | src 29 文件 ~4.1k 行 · test 13 文件 ~2.6k 行 |
| 里程碑 | `m1` 骨架恢复 · `m2` 分诊闭环 · `m3` 人在回路 · `m4` 量化 |

---

## 1. 五分钟上手

```bash
cp config.example.json config.json     # 本地配置（已 gitignore）
cp .env.example .env                   # 填 DEEPSEEK_API_KEY

npm start                              # 守护进程：巡检 + 分诊 + 审批通道 :4780
npm run status                         # 另开终端看台账（注意：单写者，daemon 跑时别写）

# 演示（用合成指标，不需要真 GPU）
rm -rf data && CONFIG_PATH=scripts/demo-fast.json node dist/index.js
CONFIG_PATH=scripts/demo-approval.json npx tsx scripts/demo-http.ts      # 走 HTTP 审批
CONFIG_PATH=scripts/demo-approval.json npx tsx scripts/demo-restart.ts phase1  # 停靠在审批后退出
# …phase2 用新进程批准并执行
```

| 命令 | 作用 |
|---|---|
| `npm test` | 144 项单测/集成测试 |
| `npm run chaos -- --runs 50` | 混沌测试（约 2.5 分钟，产物 `data/chaos-report.json`） |
| `npm run report:compaction` | compaction 成本实验 |
| `npm run report:cost` | **真实模型**成本实验（会花钱，约 $0.01） |
| `npx tsx scripts/inspect.ts` | 只读查看任务图 + 台账 |

---

## 2. 代码结构

```
src/
│  ── 装配层（只在这里 new / 注册）──
├─ harness.ts        openSentryHarness()：唯一启动路径。SQLite → registry(扩展) → root 会话
├─ index.ts          入口三模式：daemon / --ask / --status
├─ config.ts         配置 schema（pi-schema 校验）+ 默认值
├─ models.ts         pi-ai 装配 + 模型 id 解析（唯一模型接入点）
├─ env.ts            .env 加载（node:util parseEnv，无 dotenv）

│  ── 业务状态 ──
├─ ledger.ts         值班台账 defineDoc v4：状态机 open→reported→applied→unresolved→closed/dismissed
│                    + suppressions + escalation + verifyAt/lastActionAt/unresolvedAt + summarize
├─ lifecycle.ts      生命周期纯函数：planRecoveries / planVerificationFailures / dismiss / release / retry
├─ diagnosis.ts      诊断报告：submit_diagnosis 工具 + DiagnosisSubmission 文档 + 解析/提示词

│  ── 任务（durable 状态机）──
├─ tasks/patrol.ts   巡检任务：collect → judge → sleeping 循环（永不 terminal）
├─ tasks/incident.ts 分诊任务：gather → analyze → propose → apply

│  ── 能力 ──
├─ approval/flow.ts  审批决策的唯一实现（读信号→身份比对→卡片→截止）
├─ approval/key.ts   审批键 = 操作要素的 sha256 前 16 位
├─ approval/signal.ts ApprovalDecision 信号
├─ tools/index.ts    只读工具：read_metrics / read_logs / list_logs / ps / read_ledger
├─ tools/actions.ts  高危动作：precheckAction / ActionRunner / createActionExecutor
├─ tools/remote-actions.ts SSH 执行器：远端 kill / clean(mv) / restart(systemctl)
├─ tools/clean.ts    clean_disk：manifest 规划（glob/年龄/keepNewest/上限）+ digest + quarantine
├─ tools/services.ts restart_service：systemd unit 精确身份 + 状态检查 + recipe digest + 本地/远端 inspect
├─ metrics/          MetricsSource 抽象：synthetic（剧本）/ local（本机）/ ssh（远端）
│                    local 复用 ssh 的命令与解析，只换成本地 bash runner
├─ metrics/ssh-logs.ts SSH 日志源：命名源（files 发现/tail + journal）+ 状态/预算/白名单
├─ metrics/log-scan.ts 日志错误扫描：内置高信号模式 + 自定义固定子串，产出 log_error 信号
├─ metrics/systemd-scan.ts systemd unit 探测：watchUnits → ActiveState/Result
├─ metrics/render.ts 指标渲染（compact / detailed / processes），消除三处重复
├─ rules/            规则引擎（engine）+ 指纹（fingerprint）+ 聚合（aggregate）—— 全是纯函数
├─ notify.ts         通知（webhook + 日志降级）+ safeNotify（含 resolved/escalation）
├─ server.ts         审批/处置/问答 HTTP：/ask /approve /deny /pending /dismiss /release /retry /health
└─ log.ts            DeferredLog：commit 成功后才打印

scripts/             chaos（混沌）· compaction-report · cost-report · demo-* · inspect/close/check-tools
docs/                requirements / design / task / M1-M4 报告
```

**依赖方向**（重要）：`tasks/` 只依赖 `rules/` `ledger.ts` `approval/` `diagnosis.ts`；
`harness.ts` 依赖所有模块做装配；**没有任何模块 import harness.ts**（避免循环）。

---

## 3. 调度逻辑

### 3.1 巡检循环（`tasks/patrol.ts`）

```
        ┌──────────────────────────────────────────────┐
        │                                              │
  collect ──running──▶ judge ──sleeping(until=+60s)──▶ ┘
  (采集一拍)          (规则+聚合+开单)     ↑
                                    └ 定时器是数据库里的一行，活过进程重启
```

关键点：
- **任务永不 terminal**（只有 abort 会结束它）
- `key: "patrol"` + `ensureStarted` 用 `inspect()` 做 find-or-create → **绝不会有第二个巡检**
- `background: true`：普通 abort 不打断它
- 跨周期数据（`cycle`、`aggregator`）**全部在 checkpoint**，不在内存
- judge 用 `metrics.at`（采集时刻）而非 `runtime.now()` 做聚合时间戳 → 阶段重跑结果一致
- judge 的候选 = `escalations`（刚升级）+ `sustained`（已升级且仍在命中）：开单权威在台账/抑制，不在聚合器的 `escalated` 标志；`sustained` 每拍刷新 `lastSeenAt`
- judge 同时做自动结案：连续 `lifecycle.recoveryQuietMs` 无命中 + 维度可观测 → `closed`（`closeReason: "recovered"`）+ `sentry.resolved` 条目 + resolved 通知
- collect 采集失败**不 fault**：捕获异常 → `checkpoint.failures+1` → `sleeping` 退避重试（5/10/20s，≤interval），成功清零；连续 3 次及每 10 次发 `system` 通知；`runtime.signal.aborted` 时不提交状态（正常关闭交给 abort）

### 3.2 分诊流程（`tasks/incident.ts`）

每个 incident 一个任务，四个阶段：

```
gather（重新采一拍，按 target 筛证据）
  → analyze（重入式）：
       读审批信号？无 → 建/找诊断子会话 → 提交问题(notify) → commit sleeping → 阶段结束
                有 → 优先读 DiagnosisSubmission 文档，否则解析文本，否则模板降级
  → propose：报告写会话 + 台账 open→reported（同一事务）
       有 proposal？→ 继续 apply
  → apply（重入式）：precheck → runApprovalFlow → proceed/block/park
       proceed → executor.execute → 台账 reported→applied
```

**幂等三件套**（analyze 阶段）：
1. `scanConversations({ ownerTaskId })` 找已有子会话（不重复建）
2. `requestId: diag:<taskId>` 保证提交 exactly-once
3. `readSignal` 读的是已提交状态（只消费一次）

**生命周期防线**：`propose` 只在单据仍为 `open/reported` 时才进入 `apply`；`apply` 执行前再读一次台账，若已 `closed/dismissed` 只记账不执行。原因：自动结案可能发生在 analyze 停靠期间。
**dry-run 语义**：只有 `result.applied === true` 才把 `reported → applied` 推进；`dryRun=true` 时只 `recordAction`，状态留在 `reported`（否则每张单都会谎报 applied）。

### 3.3 审批流程（`approval/flow.ts`，两个调用方的唯一实现）

```
① readSignal(key)：
     expired → block(expired)
     allow=false → block(denied)
     allow=true → 比对 memo(approval.target.<key>) vs 当前身份快照
                  不一致 → block(target_changed)   ← 防 pid 复用
                  一致   → proceed
② 无信号（首次）：
     writeMemo(target 快照) / writeMemo(until, now+deadline) / writeMemo(sent) + notify 卡片
     → park
```

**为什么 memo 而不是普通字段**：钩子/阶段会重跑，memo 的 first-write-wins 保证
"截止时间只算一次""卡片只发一次"。**没有这三条，重跑会导致无限重置超时或重复轰炸人。**

调用方差异：

| 调用方 | 停靠机制 | 放行后 |
|---|---|---|
| `Incident.apply` | `commit({ status: "sleeping", signals, until })` | 调 `ActionExecutor.execute` |

> 注：历史上还有一个 tools 侧的 `beforeTool` 门（gate.ts），因「模型零写权限」而删除，见 §6-②。

### 3.4 崩溃恢复

所有状态在 commit 时落盘：任务 checkpoint、台账文档、审批信号/memo、会话转录。
进程被杀 → 新进程 `Harness.open(同一 sqlite)` + `resume()` → 未完成任务从 checkpoint 续跑。

已实测：`kill -9` × 50 轮，恢复率 100%、重复副作用 0、平均 1.06s（`docs/M4-chaos.md`）。

---

## 4. 数据模型：什么存在哪

| 数据 | 存储位置 | 生命周期 | 说明 |
|---|---|---|---|
| 会话转录 | pi-durable 内建（`pi.*` 条目） | 永久（compaction 不删原文） | 模型可见的是"摘要+近期" |
| **值班台账** | `Ledger` document（conversation 级） | 永久 | incident 状态、指纹、报告摘要、动作记录 |
| 诊断报告 | `DiagnosisSubmission` document（**子会话**级） | 永久 | 结构化提交的落点 |
| 巡检进度 | patrol task checkpoint | 任务生命周期 | `cycle` + `aggregator`（纯 JSON） |
| 分诊进度 | incident task checkpoint | 任务生命周期 | `evidence` / `report` / `proposal` / `approvalKey` |
| 审批状态 | 信号 + task memo | 与任务同寿 | `approval.target/sent/until.<key>` |
| 指纹抑制 | `Ledger.suppressions`（conversation 级） | 窗口到期或 release | `until/releasedAt`；`activeSuppression()` 判生效 |
| 用量 | `pi.usage` document | 永久 | `harness.usage()` 读取，按模型/工具分 |

**核心原则**：**业务状态放 document/checkpoint，不放对话历史。** 所以 compaction 不会
影响"这个指纹是否处理过"这类判断（`findActiveIncident` 查台账，不翻历史）。

---

## 5. 安全模型（三道防线）

```
① 白名单（precheckAction）     不在 allowKillPatterns / cleanDirs → 拒绝，不发卡片
② 人工审批（flow + HTTP）      人看到 pid/cmd/磁盘读数，可拒绝；超时自动过期
③ 目标身份比对（flow）         批准时的 pid|user|cmd 与执行时不符 → 拒绝重审
```

补充规则：
- **模型零写权限**：`kill_pid`/`clean_disk`/`restart_service` 已从所有会话移除，处置只能经 `apply` 阶段
- **report_only 不是执行器**：模型填 `proposed_tool=report_only` + `escalation_urgency` + `human_action`，只写台账/发 `escalation`，不进入审批
- **dismiss 只能经 server**：`POST /dismiss/:incidentId`（token 与审批通道同一鉴权）；CLI 与模型都没有该能力
- **retry 只能经 server**：`POST /retry/:incidentId` 只对 `unresolved` 生效；关闭旧单后下一拍重新开单。不会自动重复危险动作
- **清理审批绑定清单**：`clean_disk` 的卡片列出逐文件清单 + 总大小，审批键 = `dir + manifest digest`；执行是 rename 到 `<允许根>/.sentry-trash/<digest16>/`，不 unlink
- `actions.dryRun` 默认 `true`（不显式设 `false` 只模拟）
- `clean_disk` v1 **只产出计划不删文件**（不可逆操作留给人）
- **restart 只认配置里的精确服务**：`services[].watchPattern` 必须与 `watchProcesses` 完全相等且唯一；unit 由配置声明，模型只能填 `serviceId`。`Result=success` 的正常退出不重启；冷却/次数超限直接拒绝
- **SSH 源由 `RemoteActionRunner` 执行**：kill 先 `ps -p` 重核白名单；clean 逐文件 stat 重核后远端 `mv`；restart 走配置 unit 的 `systemctl`（system scope 需 `services[].sudo` + 免密 sudo）。已在 `cv2026` 验证三项动作可执行（独立脚本，不含巡检）
- 采集命令是硬编码白名单 + `execFile` 传 argv（不经 shell）

---

## 6. 关键设计决策（改之前先读这段）

| # | 决策 | 理由 | 位置 |
|---|---|---|---|
| ① | 规则层留在代码，agent 只做诊断 | 确定性的事不给模型；成本/延迟/可测 | `rules/` vs `tasks/incident.ts` |
| ② | **模型只建议、系统执行** | flash 会拒绝调用高危工具（价值观对齐，不该用 prompt 骗术绕过）；plan/apply 审计链更清晰 | `diagnosis.ts` `tasks/incident.ts` |
| ③ | 审批等待落盘而非 `await` | 进程随时可能死，等待必须是数据 | `approval/flow.ts` |
| ④ | 审批绑定**目标身份**而非类别 | 白名单答"这类能不能动"，审批答"这一个要不要动"；防 pid 复用 | `flow.ts` |
| ⑤ | 台账 `history: "latest"` 非 rewindable | 流水记录无需时间旅行，省存储 | `ledger.ts` |
| ⑥ | 通知"至多一次"（memo 去重） | 不轰炸人；代价是需 `/pending` 兜底 | `flow.ts` + `server.ts` |
| ⑦ | 结构化提交用工具而非解析 JSON | Schema 强约束 + 错误可回传模型自纠错 | `diagnosis.ts` |
| ⑧ | 开单权威在台账/抑制，聚合器只输出 `escalations + sustained` | dismiss 后 track 永远 escalated，只靠聚合器会让抑制与 release 失效 | `aggregate.ts` + `patrol.ts` |
| ⑨ | close 自动化、dismiss 只由人（server） | "故障消失"可观测证伪；"这不算问题"是价值判断，自动化等于掩盖漏报 | `lifecycle.ts` + `server.ts` |
| ⑩ | clean_disk 审批绑定文件清单，执行用 rename 隔离 | 目录字符串审批看不到后果；unlink 不可逆，rename 可人工移回 | `tools/clean.ts` + `incident.apply` |
| ⑪ | 采集失败退避重试，而不是让巡检 faulted | 单次 SSH 抖动不该让 7×24 巡检永久停摆；连续失败发 system 通知 | `tasks/patrol.ts` |
| ⑫ | `/pending` 只认审批信号；`/health` 暴露 patrol 状态 | 巡检的定时睡眠不是“待审批”；巡检 faulted 要被看见 | `server.ts` |
| ⑮ | applied 不等于成功，按 `actionVerifyMs` 验证 | 动作有延迟，且“执行了”不等于“问题解决”；避免静默卡在 applied | `incident.apply` + `patrol.judge` |
| ⑯ | 验证失败转 unresolved，人工 retry，不自动重复危险动作 | 自动重试会 kill/clean 循环；unresolved 保留现场并升级 | `lifecycle.ts` + `server.ts` |
| ⑰ | 日志错误走规则扫描，不每拍调模型 | 模型只处理已命中的高信号线索，成本/噪声可控 | `metrics/log-scan.ts` + `rules/external.ts` |
| ⑱ | systemd failed 复用 ServiceController 探测 | 进程正则不适合判断服务健康；failed 是 systemd 的明确状态 | `metrics/systemd-scan.ts` + `patrol.collect` |
| ⑲ | 日志扫描按 source 持久化已处理错误行 hash | 只看最近 N 行会让旧错误每轮重复命中；游标随 checkpoint 跨重启 | `metrics/log-scan.ts` + `patrol` checkpoint |
| ⑳ | 主会话 `read_ledger(hours)` + `/ask` 同进程问答 | 外部另起 `--ask` 会破坏 SQLite 单写者；问答必须复用 daemon 内 root | `tools/index.ts` + `server.ts` |
| ⑬ | report_only 只发 escalation，不弹审批 | 没有副作用就不该让人批准；中/高优先级才推送，避免告警疲劳 | `diagnosis.ts` + `incident.propose` |
| ⑭ | restart 绑定 serviceId + recipe digest，且只重启失败退出的 systemd unit | 正则/进程名不足以安全重启；正常退出被拉起会制造假任务；recipe 变化必须重审 | `tools/services.ts` + `approval/key.ts` |

---

## 7. 踩过的坑（不要重复踩）

### 框架语义类

| 坑 | 现象 | 解法 |
|---|---|---|
| `runtime.entry()` 只读**本任务会话** | 子会话的答案恒为 `undefined` | 用 `runtime.context(childId, { at })` |
| `runtime.commit()` 返回 `void` | 想从回调取返回值拿不到 | 闭包变量带出 + 同 commit 写 checkpoint |
| **子任务不能 background** | `A child task cannot be background` | Incident 归会话所有（不是 Patrol 的子任务） |
| 宿主侧 `tx.createTask` 无 `conversationId` 默认值 | 报 `requires options.conversationId` | 显式传 |
| `configure({ tools })` 只能筛**已注册**的工具 | 模型收到 `Tool not available` | 先 `defineExtension({ tools })` + `registry.install` |
| 未接 `onReport` 时任务 faulted **完全静默** | 日志停住无线索 | `Harness.open({ onReport })` |
| 同时给 `api.output()` 和返回值 `output` | 框架丢弃流式内容 | 只用 `api.output`，`return { isError }` |
| `pi-schema` 的 `obj` 严格 | 模型多给字段 → 整份校验失败 | 解析前白名单剥离未知字段 |

### 数据建模类

| 坑 | 说明 |
|---|---|
| 进 document 的类型必须用 **`type` 别名**（不是 `interface`） | `JsonObject` 需要索引签名，TS 只对 type alias 做隐式推断 |
| 可选字段用 **`\| null`**（不是 `?`） | `JsonObject` 不接受 `undefined` |
| 模型写坏嵌套 JSON | evidence 数组里插未转义引号 → 整份失效。改用扁平字符串（后来升级为工具提交） |

### 工程类

| 坑 | 说明 |
|---|---|
| **改完 src 没 `npm run build` 就跑 daemon** | 跑的是旧 dist（踩了两次）。演示步骤必须含 build |
| Windows 上 `kill` 杀不掉 node.exe | MSYS PID 映射问题，必须 `taskkill /F /T /PID` |
| 日志写入有缓冲 | 靠 grep 日志触发 kill 不可靠，用固定 sleep |
| 两次 bash 调用间隔几十秒 | 聚合窗口过期（语义正确但破坏演示连续性）——多步演示写进同一个脚本 |
| python 脚本改 TS 时 `\n` 变真换行 | 用 `chr(92)` 构造，或直接用 Edit 工具 |

---

## 8. 未完成 / 已知局限

| 项 | 状态 | 建议 |
|---|---|---|
| **SSH 源真机验证** | 已完成：跳板/ProxyJump、真实指标/日志、`read_logs({pid})`、真实 model 诊断；30 分钟长跑 57 拍/1 单/$0.0034/RSS 稳定。长跑发现巡检单次采集异常会 faulted，已改为退避重试 + system 通知 | 真实课程接入文档不随公开仓库上传；`watchProcesses` 不要放批处理训练进程 |
| **local 源真机验证** | 已完成：在 `cv2026` 临时目录下载 Node、`npm ci`、`local + dryRun=true` 跑 30s / 6 个巡检周期；8 张 GPU、磁盘、进程、OOM 正常；journal/files 日志源单独验证。另在 `.sentry-soak-*` 以同一模式持续 40+ 小时（跨多次进程重启，巡检/诊断/飞书链路），目录保留供观察 | 直接部署时 `metrics.source=local`，无需 sshd |
| **systemd failed 真机验证** | 已完成：`cv2026-data-quota.service` 真实 failed，连续 3 拍后开出 `inc-2`，模型诊断/report 正常 | `rules.watchUnits` + 长跑目录配置 |
| 日志多源 P0+P1 已做、P2 未做 | `logs.sources`（files/journal）+ `list_logs`/`read_logs(source,lines,since,pid,pattern,priority)`；pid 用 `/proc/<pid>/fd` + `journalctl _PID`；grep -F 过滤 | P2：rotated `.gz`、跨源时间合并、结构化解析（JSON 日志/严重级提取） |
| 审批通知只发一次 | 卡片有 memo 去重，丢失后需人查 `/pending` | 加"周期重发提醒"（如 10 分钟一次，最多 3 次） |
| 自动结案依赖观测质量 | 静默期 + 维度可观测双重守卫；采集整体失败会在 collect 抛错，不会误关 | 真机验证时确认 `df` 挂载点与 `nvidia-smi` 字段稳定 |
| 隔离区没有 purge（P1） | P0 只 rename，磁盘空间不会立即释放；隔离文件会一直留在 `.sentry-trash` | 加 `purge` 任务/CLI（保留期 + 二次审计），磁盘满紧急场景另设显式永久删除 |
| remote 动作只做了独立冒烟 | SSH 源 `RemoteActionRunner` 已在 `cv2026` 验证 kill/clean（mv）/restart（`systemctl --user`）可执行，且清理无残留；尚未在巡检/分诊/审批全链路中跑真实动作 | 下一步用真实 incident 跑一次 dry-run→批准→执行；system scope 需先配 `sudo -n` |
| dismiss 后无"到期提醒" | 抑制窗口到期后若故障仍在，下一拍会开新单（正常告警），但不会告诉人"你之前驳回的那条又出现了" | 可在 resolved/alert 通知里标注 `previouslyDismissed` |
| 降级率未知 | 13 次真实调用中 1 次降级（约 8%），原因未回溯 | `resolveReport` 已补 `reason`/`detail` 日志，下次可定位；可跑 `--repeat 3` 扩大样本 |
| `incident.ts` 695 行 | 类型+纯函数+任务定义混在一起 | 可拆 `incident/{types,evidence,resolve,task}.ts`（原提案 P6，未做） |
| scripts 引导样板重复 | 6 个脚本各 4-5 行重复 | 可抽 `scripts/lib/stack.ts`（原提案 P7，未做） |
| 测试夹具重复 | `fixedScript()`/`recordingNotifier()` 多处 | 可抽 `test/fixtures.ts`（原提案 P8，未做） |
| 机器断电未测 | SQLite `synchronous=NORMAL` 可能丢最新一次提交 | 已知权衡，README 有说明 |
| 多机集群 | v1 单机 | `MetricsSource` 接口留了扩展点 |

---

## 9. 常见扩展怎么做

**加一条规则**：`rules/engine.ts` 的 `evaluate()` 加一个 case + `rules/fingerprint.ts` 加指纹函数
+ `test/rules.test.ts` 表驱动用例。**不要**碰聚合器（它按指纹自动工作）。

**加一个只读工具**：`tools/index.ts` 用 `defineTool({ replay: "safe", ... })`，
然后加进 `sentryTools.extension` 的 `tools` 数组。**必须注册进扩展**（见 §7）。

**加一个高危动作**：
1. `tools/actions.ts` 的 `precheckAction()` 加白名单校验分支
2. `createActionExecutor` 的 `execute/describeTarget` 加分支
3. `approval/key.ts` 的 `approvalSubject()` 加分支（决定审批键）
4. `diagnosis.ts` 的 `proposed_tool` 枚举加上它
5. 补测试：白名单内/外、身份复用、审批拒绝

**换指标源**：实现 `MetricsSource`（`snapshot()` + `last()`），在 `metrics/index.ts` 的 factory 加分支。
注意 **`last()` 必须只读**——`read_metrics` 工具靠它，绝不能推进数据源。
**本地/远端切换**：`metrics.source=local` 用 `LocalCommandRunner`（本机 bash）复用 SSH 源的命令与解析；
`ssh` 用 `SshCommandRunner`；两者的日志逻辑都在 `ssh-logs.ts`，`local.ts` 只替换 runner。

**换模型**：改 `config.model.*`（模型 id 来自 pi-ai 目录），或 `models.ts` 换 provider。
注意 flash 会拒绝调用高危工具——但**现在模型本来就没有写工具**，所以不影响。

**调生命周期**：`config.lifecycle.recoveryQuietMs`（自动结案静默期，默认 3 × aggregateWindowMs）、
`dismissSuppressMs`（驳回后抑制时长，默认 6h）、`actionVerifyMs`（动作后验证窗口，默认 3 × intervalMs）。
改判定逻辑只动 `lifecycle.ts` 的纯函数 + `patrol.judge`；`unresolved` 的 retry 只在 `server.ts`。
**新增开放/结案入口**：开单只能在 `patrol.judge`（台账 + 抑制 + 任务同提交）；结案由 `planRecoveries` 规划、
judge 执行；dismiss/release 只加在 `server.ts`，不得给模型或 CLI 开新口子。

**调清理策略**：配置 `approval.cleanDirs[]`（`minAgeDays` / `keepNewest`（默认 1）/ `include` / `exclude` /
`maxFiles`（默认 200）/ `maxBytes`（默认 64 GiB））。清单算法只在 `tools/clean.ts`：改过滤/排序/上限都改纯函数并补
`test/clean.test.ts`。**不要**在 `apply` 里绕过 `planClean` 直接调 runner——那会回到"审批目录、执行未知集合"的旧问题。

---

## 10. 文档与命令索引

| 文档 | 内容 |
|---|---|
| [requirements.md](docs/requirements.md) | 需求与量化验收标准 |
| [design.md](docs/design.md) | 架构、模块设计、ADR、测试策略 |
| [task.md](docs/task.md) | 里程碑与任务清单（每项含实测结论） |
| [M1-demo.md](docs/M1-demo.md) / [M2-demo.md](docs/M2-demo.md) | 功能演示 |
| [M4-chaos.md](docs/M4-chaos.md) | 混沌测试报告（含"审批卡片不重发"的发现） |
| [M4-compaction.md](docs/M4-compaction.md) | compaction 成本实验 |
| [M4-cost.md](docs/M4-cost.md) | 真实模型成本 + 降级调查 |
| [feishu-demo.md](docs/feishu-demo.md) | 巡检→诊断→飞书审批→执行 全流程演练 |
| [eval/README.md](eval/README.md) | 诊断评测：训练集 10 + held-out 15、指标定义、三轮提示词迭代与过拟合说明 |
| [eval/heldout-report.md](eval/heldout-report.md) | held-out 结果（15/15 决策、误提案 0、$0.0221） |

**接手后建议的第一件事**：跑 `npm test` + `npm run chaos -- --runs 5`，
确认基线全绿；再读 `docs/design.md` 的 §5.6（审批流程）和 §7（ADR）。
