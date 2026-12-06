# gpu-sentinel 设计文档（design.md）

> 对应需求见 [requirements.md](./requirements.md)，任务拆解见 [task.md](./task.md)。
> 框架：`@earendil-works/pi-durable@1.x`（锁版本）+ `@earendil-works/pi-ai` + `@earendil-works/chord`，TypeScript，Node ≥ 22.19。

## 1. 设计原则

1. **确定性的事不给模型**：阈值判断、指纹聚合、白名单校验全部在代码层；模型只做开放式诊断。
2. **一切变更先落盘**：所有状态（转录、任务、台账、审批）走 pi-durable 的原子提交，内存只是缓存。
3. **副作用分级声明**：每个工具显式声明幂等性（`replay: "safe"` 或不标），把幂等性从"口头最佳实践"变成运行时约束。
4. **人在刀刃上**：人的唯一职责是批准/拒绝高危操作；批准绑定参数、有过期、可恢复。
5. **可演示性**：每个里程碑结束都有一个能跑给面试官看的脚本。

## 2. 总体架构

```
                    ┌─────────────────────────────────────────────┐
                    │     审批/通知通道（飞书 webhook；本地 HTTP 基线）│
                    │   POST /approve/:taskId/:key  POST /deny/…   │
                    └───────────────▲─────────────┬───────────────┘
                       signal(Approval.key)│      ▲ webhook POST
┌──────────────────────────────────────┴─────────────┴────────────────┐
│                  gpu-sentinel（Node 进程，7×24）                       │
│                                                                      │
│  Harness（./data/agent.sqlite）                                       │
│   ├─ root 会话（值班面板/问答；`pi.inbox` 排队追问）                     │
│   │    └─ Patrol 巡检任务（background，key="patrol"，永不终止循环）       │
│   │         collect ─▶ judge（代码层规则+指纹聚合，同提交内查台账去重）    │
│   │              │  命中 → tx.createTask(Incident, key=fingerprint)   │
│   │              └─ sleeping(60s) → 回到 collect                      │
│   │    Incident 任务（owned by Patrol，key=fingerprint，去重靠台账原子查）│
│   │         diagnose（fork 诊断子会话，notify+SubmissionSettled 停靠）   │
│   │           → propose（建议 kill_pid/clean_disk/restart_service/report_only）│
│   │           → 模型只输出建议 → apply 阶段审批停靠 → 系统执行            │
│   │           → apply（执行时二次校验）→ report（写台账+推送）→ terminal │
│   ├─ Extensions                                                       │
│   │    ├─ sentry-tools  : read_metrics*, read_logs*, ps*              │
│   │    │                  （模型无写工具；高危动作只产建议）             │
│   │    ├─ approvals     : 审批流程（信号+memo+目标身份快照），apply 调用   │
│   │    └─ ledger       : Ledger defineDoc（与转录原子提交）              │
│   ├─ models：DeepSeek（OpenAI 兼容接入，封装于 src/models.ts）           │
│   └─ env：本地 exec；M2 起 ssh 采集经专用只读命令封装                     │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ MetricsSource 接口
                    ┌──────────────┴──────────────┐
                    │ SyntheticSource（M1，进程内合成）│
                    │ SshSource（M2，只读: df/nvidia-smi/ps/dmesg）│
                    └─────────────────────────────┘
```

## 3. 目录结构

```
gpu-sentinel/
├─ docs/                    # requirements / design / task / ADR
├─ src/
│  ├─ index.ts              # 入口：加载配置 → Harness.open → 启动 Patrol → HTTP 服务 → resume()
│  ├─ env.ts                # .env 加载（node:util parseEnv，不引入 dotenv）
│  ├─ config.ts             # 配置 schema 与加载（阈值/白名单/周期/webhook/模型）
│  ├─ models.ts             # pi-ai 原生 deepseekProvider 装配 + 模型 id 解析（唯一模型接入点）
│  ├─ smoke-model.ts        # M1-T3 验收入口：真实调用一次并打印 usage
│  ├─ metrics/
│  │  ├─ types.ts           # MetricsSnapshot 类型（磁盘/GPU/进程/oom 事件）
│  │  ├─ synthetic.ts       # M1：进程内合成指标源（剧本驱动，用于注入故障）
│  │  ├─ local.ts           # 本地采集：复用 ssh 命令/解析，LocalCommandRunner 执行
│  │  ├─ local-runner.ts    # 本机 bash runner（local 数据源）
│  │  └─ ssh.ts             # M2：SSH 只读采集（df / nvidia-smi / ps / journalctl -k）
│  ├─ rules/
│  │  ├─ engine.ts          # 阈值规则（纯函数，可单测）
│  │  └─ fingerprint.ts     # 故障指纹生成与 120s 窗口聚合
│  ├─ tasks/
│  │  ├─ patrol.ts          # defineTask：巡检循环
│  │  └─ incident.ts        # defineTask：分诊（diagnose→propose→apply→report）
│  ├─ tools/
│  │  ├─ read.ts            # read_metrics / read_logs / ps（replay: safe）
│  │  ├─ actions.ts         # kill_pid / clean_disk（无 replay；执行前二次校验）
│  │  └─ index.ts           # sentry-tools 扩展装配
│  ├─ approval/
│  │  ├─ signal.ts          # Approval defineSignal（schema: { allow: boolean }）
│  │  ├─ flow.ts            # 审批决策（唯一实现：读信号→身份比对→卡片→截止）
│  │  └─ key.ts             # 审批键（操作要素摘要）
│  ├─ ledger.ts             # Ledger defineDoc
│  ├─ notify.ts             # IM webhook 推送（幂等，失败降级日志）
│  ├─ server.ts             # 本地 HTTP：/approve /deny /status（对接 signal）
│  └─ panel.ts              # 终端面板：watchTaskGraph + root watch 的最小渲染
├─ scripts/
│  ├─ chaos.ts              # M4：kill -9 混沌测试（N 次、随机阶段、统计恢复率）
│  ├─ inject.ts             # 故障注入（写满磁盘脚本/杀进程/伪造指标）
│  └─ simulate-days.ts      # M4：假时钟多日运行，测 compaction 成本
├─ test/                    # 单测（rules/fingerprint/ledger）+ harness 集成测试
├─ data/                    # 运行产物（gitignore）：agent.sqlite
├─ config.example.json      # 配置样例
└─ package.json             # 依赖锁版本
```

## 4. 运行时拓扑与所有权树

```
root 会话
└─ Patrol 任务（background=true, key="patrol"，归 root 会话所有）
   ├─ Incident#1 任务（owned by Patrol, key=<fingerprint>）
   │   └─ 诊断子会话（conversation，owned by Incident#1 的 diagnose 阶段）
   ├─ Incident#2 任务 …
   └─（Patrol 被中止 → 其下所有活跃 Incident 级联中止 → 各自清理）
```

- Patrol 以 `{ ownership: { kind: "conversation" }, background: true }` 创建：普通 Esc 不打断巡检；
  `ensureStarted` 通过 `inspect` 做 find-or-create，不会出现第二个巡检循环。
- **Incident 归会话所有（不是归 Patrol）** —— 原因（M2-T2 实测）：pi-durable 禁止
  "子任务 + background"组合（`A child task cannot be background`），因为 background 意味着
  "独立于父任务的当前工作"，而子任务恰恰"属于父任务的当前工作"。
  这个约束反过来修正了设计：巡检被人为中止时，已开单的故障应当继续诊断，不该被丢弃。
- 诊断子会话归 Incident 所有：incident 结束（或被中止）时子会话连带中止。

## 5. 模块设计

### 5.1 指标采集（MetricsSource）

```ts
interface MetricsSource {
  snapshot(ctx: Context): Promise<MetricsSnapshot>;
}
interface MetricsSnapshot {
  at: number;
  disks: { mount: string; usedPct: number }[];
  gpus: { index: number; memUsedMiB: number; memTotalMiB: number; utilPct: number }[];
  processes: { pid: number; user: string; cmd: string; state: string; gpuMemMiB?: number }[];
  oomEvents: { at: number; pid: number; cmd: string }[]; // 自上次快照以来的新增
}
```

- `SyntheticSource`：按"剧本"（JSON）逐周期输出快照，剧本即故障注入手段（M1/M4 复用）。
- `LocalSource`：直接在本机 `bash -lc` 执行同一套白名单命令（`df -P`、`nvidia-smi --query-gpu=…`、`ps -eo …`、`journalctl -k --since …`），复用 SSH 源的解析与日志逻辑；适合把 daemon 直接部署在训练服务器上，不需要 sshd。
- `SshSource`：只执行白名单内的只读命令（`df -P`、`nvidia-smi --query-gpu=…`、`ps -eo …`、`journalctl -k --since …`），命令与解析一一对应，任何其他命令在采集层就不可能发出。
- **连接方式**：`metrics.ssh.alias`（推荐）把 ProxyJump / IdentityFile / known_hosts 全交给 `~/.ssh/config`；也可用 `host + user + port`。子进程用 `execFile("ssh", argv)`，本地不经 shell。`local` 源用 `LocalCommandRunner`（`bash -lc`），命令串仍是项目内常量或白名单路径。
- **日志源（`LogSource`）与指标源同源**：`synthetic` 返回预置日志；`local` / `ssh` 支持命名源（P0/P1）：
  - `files` 源：`find <roots> -maxdepth -type f \( -name '*.log' ... \) -mmin -N -printf '%T@\t%s\t%p' | sort -nr | head -K` 找最新文件，再逐文件 `tail -n N`；
  - `journal` 源：`journalctl -k` 或 `-u <unit>`，可带 `priority`/`since`；
  - **pid 查询**：`ls -l /proc/<pid>/fd` 找该进程打开的日志（只保留日志类普通文件，丢弃 pipe/socket/checkpoint），并附 `journalctl _PID=<pid>`；
  - **过滤**：`pattern` 用 `grep -i -F`（固定子串，单引号包裹，拒绝单引号/换行）；`priority` 只对 journal 生效；
  - 工具层 `read_logs({source, lines, since, pid, pattern, priority})` + `list_logs`；输出带来源标题与 `empty/error/truncated` 状态，跨源有 `maxTotalLines`/`maxBytes` 预算。
  - 路径/glob/unit/since/pattern 全部白名单校验（绝对路径或 `~/`，字符限 `[A-Za-z0-9._/-]`，禁 `..`）；命令模板硬编码，读失败以文本返回诊断，不让链路卡死。

### 5.2 规则引擎与指纹聚合（纯函数，无 I/O）

```ts
type Finding = { kind: "disk_full" | "proc_dead" | "gpu_leak" | "oom";
                 fingerprint: string;          // `kind:identifier`，全链路"问题身份证"
                 severity: 1 | 2 | 3; detail: string; target?: FindingTarget };
evaluate(snapshot: MetricsSnapshot, cfg: RuleConfig): Finding[]      // 纯函数，无 prev、无状态
aggregateOnce(state: AggregatorState, findings, now, cfg): { state, escalations }
```

**分层理由**：`evaluate` 回答"这一拍有什么异常事实"（无状态、可重跑、好测试）；`aggregateOnce` 回答
"这个问题是不是持续的、够格打扰人"（有状态，但状态是纯 JSON，M1-T8 直接放进 checkpoint）。
两条独立防线：engine 内先做同 cmd OOM 合并，aggregator 再做时间维度的抖动抑制。

**实现时踩到的三个真坑（已全部固化进代码注释与单测）**：
1. 窗口边界必须闭区间：`interval=60s / window=120s / hits=3` 时，第三拍的第一拍命中恰好压在
   下边界上，用开区间会让窗口内永远只有 2 个点 → 故障永远升不了级。
2. 配置可达性：`windowMs < intervalMs × (hitsNeeded - 1)` 时永远升不了级（典型的"测试全绿、线上静默失效"陷阱）。
3. **理论可达 ≠ 实际可达（M1-T8 实测）**：真实拍间隔总略大于 `intervalMs`（`until = judge时刻 + interval`，
   而 judge 有开销），所以窗口取理论下限时最老的命中会周期性掉出边界。最终规则定为
   **`windowMs ≥ intervalMs × hitsNeeded`**（留一整拍余量），`validateAggregation()` 启动时强制校验。

- 指纹 = `kind + 稳定标识`（如 `disk_full:/data`、`proc_dead:train_a100_0`、`oom:<cmd+host>`）；参数变化必然改变指纹，天然与审批摘要对齐。
- 聚合：同一指纹 120s 窗口内 ≥3 次 → 升级 incident；去重在 Incident 创建的**同一提交内**查台账完成（原子，无并发竞态）。

### 5.3 Patrol 巡检任务

- 阶段：`collect`（采集+落 checkpoint）→ `judge`（规则 + 聚合 + 创建/更新/结案 Incident，同一提交）→ 以 `{ status: "sleeping", until: now + interval, checkpoint: { phase: "collect" } }` 结尾回到 `collect`，循环往复，永不 terminal（只有 abort 会使它终止）。
- `judge` 的候选指纹 = `escalations`（本拍刚升级）+ `sustained`（已升级且本拍仍命中）。**开单权威在台账与抑制记录**，聚合器的 `escalated` 只表示"够格打扰人"：否则 dismiss 后 track 永远 escalated，抑制窗口与 release 都无从生效。`sustained` 同时负责每拍刷新 `lastSeenAt`，自动结案才不会把持续故障误判为恢复。
- `judge` 还负责自动结案：连续 `lifecycle.recoveryQuietMs` 无命中 + 该维度可观测（挂载点/GPU 仍在、进程表非空）→ `closed`（`closeReason: "recovered"`），同提交追加 `sentry.resolved` 条目，提交成功后发 `resolved` 通知。
- `judge` 同时检查 `applied` 单的验证窗口：`metrics.at >= verifyAt` 且 fingerprint 仍命中 → `unresolved` + `sentry.unresolved` + `escalation`，不自动重复动作。
- `collect` 的采集失败**不会 fault 巡检**：捕获 `MetricsSource.snapshot()` 异常 → `checkpoint.failures + 1` → `sleeping` 退避重试（5/10/20s，最多不超过巡检间隔），成功后清零；连续 3 次及每 10 次发 `system` 通知。`runtime.signal.aborted`（正常关闭）时不提交状态，交给 abort 处理器。
- 关键纪律（来自 README"休眠与唤醒"）：**阶段中途不等待**；跨周期需要的数据（周期号、指纹窗口计数）全部放 checkpoint。

### 5.4 Incident 分诊任务

| 阶段 | 职责 | 结束方式 |
|---|---|---|
| `gather` | 重新取一拍快照，按 `target`（mount/cmd/pattern/gpuIndex）筛选读数与相关进程 | checkpoint 携带 `IncidentEvidence` |
| `analyze` | **T2：确定性模板推断**（`inferReport`）；**T3：诊断子会话**（便宜模型 + 只读工具，`notify` + `SubmissionSettled` 停靠，超时兜底） | checkpoint 携带 `DiagnosisReport` |
| `propose` | 报告条目写入会话 + 台账 `open → reported`，两者同一次原子提交 | `terminal completed` |
| `apply` | **M3**：执行已批准的处置动作（二次校验 → 执行 → 幂等键记录） | checkpoint 携带执行结果 |

- 诊断子会话的工具集：`read_metrics` / `read_logs` / `list_logs` / `ps` / `submit_diagnosis`（前四个 `replay: "safe"`）。
  **任何会话都不装配写工具**——模型只提建议，处置由 apply 阶段执行（见 §5.6 的架构说明）。
- 诊断子会话的 `maxTurns` 来自 `incident.maxTurns`（默认 10）：一轮可有多个并行工具调用；到达上限时该轮工具仍执行，随后 run 以 `turn_limit` 结束，`resolveReport` 降级为模板报告。真实 SSH 日志场景下 6 轮偏紧，10 轮留余量。

### 5.5 工具集与重放分级

| 工具 | replay | 说明 |
|---|---|---|
| `read_metrics` | safe | 返回最近一次快照（读台账/缓存文档） |
| `read_logs` | safe | 按时间窗读取目标日志片段（截断、带行号，控制输出体积） |
| `ps` | safe | 进程列表快照 |
| `report_note` | safe | 幂等键上报告警（示范"可幂等副作用"） |
| — | — | **模型不可调用**（写工具已从所有会话移除）。处置只能经 apply 阶段：白名单 → 审批 → 目标身份比对 → 执行 |
| `clean_disk` | **无** | 审批绑定逐文件清单（digest）；执行 = 重核身份 + rename 到隔离区，不 unlink |

### 5.6 审批流程与审批通道

> **架构演进（M3 重构后）**：模型**不再持有写工具**——`kill_pid` / `clean_disk` 已从所有会话移除。
> 处置只能由 `Incident.apply` 阶段执行。原先 tools 侧的 `beforeTool` 审批门（gate.ts）因此成为死代码，已删除。
> 审批决策逻辑收敛为唯一实现 `approval/flow.ts`。理由：两条执行入口（模型调工具 / 系统执行建议）
> 共用一套安全逻辑时，一份实现比两份适配更不容易分叉。

**审批流程（`runApprovalFlow`，纯逻辑，不依赖 harness）**：

1. `readSignal(key)` 三种结果：
   - `expired` → block（status=expired）
   - `allow=false` → block（status=denied）
   - `allow=true` → **目标身份比对**（`memo(approval.target.<key>)` vs 当前快照），不一致 → block（status=target_changed）
2. 无信号（首次）：
   - `writeMemo(approval.target.<key>, 目标身份快照)` —— pid 复用比对的基准
   - `writeMemo(approval.until.<key>, now + deadline)` —— 截止时间只算一次
   - `writeMemo(approval.sent.<key>, true)` 仅首次时 `notify(卡片)` —— 重跑不重复轰炸
   - 返回 `park`

**调用方职责**（`ApprovalPort` 适配）：

| 调用方 | 停靠机制 | 放行后 |
|---|---|---|
| `Incident.apply` | `commit({ status: "sleeping", signals, until })` | 调 `ActionExecutor.execute` |

**通道**（`src/server.ts`）：`POST /approve|deny/:taskId/:key` → `harness.signal()`；`GET /pending` 查待审批；
`GET /review/:taskId/:key` 是给浏览器/手机用的确认页（表单再 POST，避免 GET 直接改状态）。
默认只听 127.0.0.1；`server.host` 可改监听地址，`server.publicUrl` 决定卡片里的链接前缀（手机/隧道审批必须配成可达地址）。
可选 `server.token`：命令行用 `Authorization: Bearer`，浏览器链接用 `?token=`（表单无法设置头部，token 因此会出现在消息里，属于共享凭据）。
幂等：重复批准 `duplicate`、任务已结束 `closed`。

### 5.7 台账（Ledger defineDoc）

> **实现备注（M2-T1）**：进文档的类型必须写成 `type` 别名而不是 `interface` —— `JsonObject` 要求索引签名，
> 而 TS 只对类型别名做隐式索引签名推断（`interface Foo {a: string}` 无法赋给 `Record<string, JsonValue>`）。
> 可选字段一律用 `| null`，因为 `JsonObject` 不接受 `undefined`。
> 台账选 `history: "latest"`（流水记录无需时间旅行，rewindable 存储成本更高）、`fork: "initial"`
> （子会话从空账本开始：账本是"本会话的值班历史"，不应被复制）。

```ts
const Ledger = defineDoc<{
  incidents: { id: string; fingerprint: string; kind: string; openedAt: number;
               status: "open" | "reported" | "applied" | "unresolved" | "closed" | "dismissed";
               reportSummary: string | null; actions: { tool: string; digest: string; at: number; result: string }[];
               closedAt: number | null; closeReason: "recovered" | "manual" | null;
               dismissedAt: number | null; dismissReason: string | null;
               escalatedAt: number | null; escalationUrgency: "low" | "medium" | "high" | null;
               humanAction: string | null;
               lastActionAt: number | null; verifyAt: number | null; unresolvedAt: number | null }[];
  suppressions: { fingerprint: string; incidentId: string; until: number; at: number;
                  reason: string | null; releasedAt: number | null }[];
}>({ kind: "sentry.ledger", version: 4, scope: "conversation", history: "latest", fork: "initial",
     initial: () => ({ incidents: [], suppressions: [] }),
     migrate: (value, from) => /* v1→v2→v3→v4：逐级补 null 字段，v2 的 suppressions 必须保留 */,
     checkpointWhen: () => false });
```

- 写入点与转录变更同提交：judge（open/去重）、report（报告/结案）、apply（动作记录）。
- MTTR、降噪比等指标全部从台账统计，禁止事后翻日志。

### 5.8 通知（notify.ts）

- 单一函数 `notify(event)`：POST 到配置 webhook；按 `incident.id + 事件类型` 幂等（台账状态先行判断）；失败重试 1 次后降级本地日志，绝不阻塞任务阶段。
- `kind`：`alert / report / resolved / approval / escalation / system`；`escalation` 表示“已定位、需要人工处理、没有安全自动动作”，只有 medium/high 才发；`system` 用于巡检采集连续失败、任务 `task_faulted/interrupted/error`（同一任务+原因只通知一次）。`notify.kinds` 可过滤。
- IM 正文由 `notify-format.ts` 裁剪：报告最多 3 条证据、每条约 100 字；审批卡片只放结论/理由/清单摘要和审批页链接。完整 evidence 留在 `sentry.report`，完整清理清单渲染在 `/review/:taskId/:key`。

### 5.9 面板与宿主接口（panel.ts / server.ts / index.ts）

- `index.ts` 启动顺序：加载配置 → `Harness.open(openNodeSqliteStorage("./data/agent.sqlite"))` → `harness.resume()` → 以 key 找回/创建 Patrol → 启动 HTTP 服务 → 启动终端面板。
- 面板：`harness.watchTaskGraph()`（任务树：哪个 incident 在诊断、哪个审批在停靠）+ `root.watch()`（最新报告），各取最小渲染。
- `GET /health` 额外返回 `uptimeMs` / `rssBytes` / `patrol`（任务 id、状态、cycle）：巡检 faulted 后不会被同进程重建，至少能从这里看出“监控是否还活着”。
- `GET /pending` 只列**睡在 `sentry.approval` 信号上**的任务；巡检的定时睡眠不再混进待审批列表。
- `POST /ask` 在 daemon 进程内对 root 主会话提问：`root.submit` + 超时 + `submission.abort`，不能另起进程写同一个 SQLite。root agent 挂了只读 `read_metrics` / `read_logs` / `list_logs` / `ps` / `read_ledger`；`read_ledger({hours})` 从当前会话台账按窗口返回故障内容、状态、报告和动作。
- `harness.closed.then(end => end.kind === "failed" && reopen(end.error))`：存储错误后自动重开（错误模型规则 1 的宿主义务）。

### 5.10 单据生命周期（自动结案 / 人工驳回 / 指纹抑制）

`open`/`reported`/`applied`/`unresolved` 都是"进行中"；`closed` 与 `dismissed` 是终态，**没有出边**。区别在于谁来断言、断言什么：

| | `closed`（系统） | `dismissed`（人，仅经 server） |
|---|---|---|
| 断言 | "故障已消失" | "这不算问题" |
| 判据 | 连续 `recoveryQuietMs` 无命中 + 维度可观测 | 业务意图，系统无法观测 |
| 入口 | `patrol.judge` 自动 | `POST /dismiss/:incidentId` |
| 后续 | 复发时聚合器重新升级 → 开新单 | 写抑制记录；窗口内同指纹不再开单 |

`unresolved` 是"动作执行过但验证失败"：由 `patrol.judge` 从 `applied` 转入，发 `escalation`；`POST /retry/:incidentId` 关闭旧单后下一拍重新开单，`POST /dismiss` 则进入抑制窗口。它不会自动重复危险动作。

**抑制记录**（`suppressions`）不是删除单据：`until > now && releasedAt === null` 即生效；`POST /release/:incidentId` 把对应记录的 `releasedAt` 置为当前时刻（不改单据状态）。释放后下一拍若仍命中，会开一张新单——历史（`inc-1` dismissed、`inc-2` open）完整保留。

**处置后验证（applied → unresolved）**：动作成功不直接等于故障解决。`apply` 写 `lastActionAt + verifyAt`；巡检到 `verifyAt` 时若同一 fingerprint 仍命中，转 `unresolved` 并发 `escalation`。不自动重复危险动作；人确认后可 `POST /retry/:incidentId` 把旧单关闭，下一拍重新开单，或 `POST /dismiss` 驳回。`unresolved` 若之后恢复，仍按 quiet 窗口自动 `closed`。

三条纪律：
1. **auto-close 的判据必须含"维度可观测"**：SSH 源没有 `nvidia-smi` 时 GPU 为空、挂载点被卸载后 `df` 不再列出它——"没看到"不能当成"已恢复"。
2. **`lastSeenAt` 每拍刷新**：`hits` 仍是"升级轮次"（`recurrent` 依赖它），不能拿它当"最近命中时间"。
3. **已结案/已驳回的单不得再执行处置**：`propose` 只在单据仍为 `open/reported` 时进入 `apply`；`apply` 执行前再读一次台账，状态不符只记账不执行（自动结案可能发生在诊断停靠期间）。
4. **applied 不是成功**：只有 `verifyAt` 到点后故障不再命中，才算真正恢复；否则 `unresolved`。这避免动作执行了但根因仍在时，单据静默卡在 applied 且永不开新单。

### 5.11 clean_disk：清单审批 + 隔离执行（P0）

**旧行为的问题**：执行器调用 `runner.clean(allowed.path, minAgeDays)`，用的是配置根而不是模型提议的路径——模型说 `/data/scratch/exp3`，实际清理 `/data/scratch`；审批绑定的是目录字符串，人看不到会删哪些文件。

**远端规划（SSH 源）**：`planRemoteClean`（`tools/clean-ssh.ts`）用远端 `realpath` 校验目标/允许根、`test -L/-d/-f` 判断类型、`find -H` 枚举文件，再复用同一套纯过滤/keepNewest/上限/digest。清单带 `remote:true`；审批卡片显示远端真实路径。执行由 `RemoteActionRunner`（`tools/remote-actions.ts`）逐文件 `stat` 重核 size/mtime/ino/dev 后远端 `mv` 到隔离区；`LocalActionRunner` 仍拒绝 `remote:true`，防止本地误 rename。

**新流程**（`src/tools/clean.ts`）：

```
apply 首入：planClean(请求路径, 策略)         ← 只读扫描
   · 扫描 requested 本身（子目录不会被放大到配置根）
   · include/exclude → keepNewest（每目录保留最新 N 个）→ minAgeDays → maxFiles/maxBytes
   · 生成 manifest（path/size/mtime/ino/dev）+ digest
   · 审批键 = approvalKey("clean_disk", { dir, manifestDigest: digest })
        ↓ 卡片展示逐文件清单与总大小
   停靠（manifest 锁进 checkpoint）
        ↓ 人批准
执行：执行前逐个重核 size/mtime/ino/dev → rename 到 <允许根>/.sentry-trash/<digest16>/
```

四条纪律：
1. **审批绑定清单摘要**：文件集合一变（重扫 digest 不同）→ 审批键不同 → 必须重新审批。
2. **rename 而不是 unlink**：同一文件系统内是元数据操作，可人工移回；隔离区写 `manifest.json`（原路径/大小/时间）便于恢复。
3. **隔离区永不参与扫描**：`.sentry-trash` 目录被扫描器硬编码跳过，否则会把自己隔离的文件再清一次。
4. **失败不改世界**：执行前整体校验，任何一个文件身份变化就整体拒绝；部分失败时已移动的计数如实返回，重试按 inode 幂等跳过。

不做的部分：永久清除（purge）与保留期是 P1；P0 只把文件移入隔离区，磁盘空间不会立即释放（磁盘满的紧急场景需要显式子命令直接删，另议）。

### 5.12 report_only 与 restart_service

**report_only（人工升级）**：不是执行器，不弹审批。模型填 `proposed_tool=report_only`、`escalation_urgency`、`human_action`；`propose` 写报告与台账字段（`escalatedAt`/`escalationUrgency`/`humanAction`），medium/high 发 `escalation` 通知，low 走普通 `report`。低风险、正常结束、自愈场景仍填 `none`，避免告警疲劳。

**restart_service（systemd）**：

```
services[] 声明 id/unit/watchPattern（必须与 watchProcesses 完全相等且唯一）
  → proc_dead finding 带 serviceId
  → 模型只能建议 serviceId，不能编 unit
  → precheck：配置内 + 与本次故障 serviceId 一致
  → planRestart：冷却/次数 + systemctl show
       active / Result=success / unknown / 不在 restartOn → 拒绝，不发卡片
  → 审批键 = serviceId + recipeDigest
  → 批准后：执行前再 inspect，避免服务已被拉起；systemctl restart → grace → is-active
```

正常退出（`Result=success`）永不重启；默认只重启 `failed`，`inactive` 需显式配置。SSH 源由 `RemoteActionRunner` 执行远端 `systemctl restart`；system scope 需 `services[].sudo: true` 且 `sudo -n` 可用。远端 kill 先重核 `ps` 白名单，远端 clean 逐文件 `stat` 重核后 `mv` 到隔离区。

### 5.13 日志错误与 systemd failed 规则

指标快照之外，巡检 `collect` 还会采集两类外部信号，随 checkpoint 进入 `judge`：

- `LogErrorScanner`（`metrics/log-scan.ts`）：按 `logs.errorScan` 扫描命名日志源的最近 N 行，匹配 CUDA OOM / NCCL / No space / I/O error / segfault / Xid 等内置高信号模式，或配置的固定子串。同一 `source + pattern` 一拍只产出一条 `log_error` finding；实际扫描默认 5 分钟一次（`intervalMs`），避免每拍对 `~/data` 做大范围 find。
- `SystemdScanner`（`metrics/systemd-scan.ts`）：对 `rules.watchUnits` 执行 `systemctl show`，`ActiveState=failed` 产出 `systemd_failed` finding。

`rules/external.ts` 把信号转成普通 `Finding`，继续复用现有聚合、去重、开单、诊断与自动结案。外部探测失败时 `observedUnits`/`observedLogSources` 为空，`isDimensionObservable` 会阻止对应单据被误判为恢复。

日志扫描带 **per-source 游标**（`LogScanCursor`）：记录已处理错误行的 hash，随巡检 checkpoint 持久化。旧行在同一位置不会被重复产出 `log_error`；新行（通常带新时间戳）才会触发。`log_error` 是事件型信号，首条新错误立即升级，不等待 3 次窗口。扫描节流期间不复用上一次的 errors，只复用 observable sources。

## 6. 关键时序

**崩溃恢复（混沌目标场景）**
```
进程 kill -9（此刻：Patrol 在 collect 中途 / Incident 在审批停靠 / 模型请求在流式）
  → 新进程 Harness.open(同一 sqlite)
  → resume()：各任务从最后 checkpoint 续跑
  · 只读工具重跑（replay safe）；kill/clean 类报告 interrupted，模型/任务重新决策
  · 停靠的审批：信号值已持久 → 恢复后直接取用，不重复发卡片
  · requestId 保证外部重试不会产生第二次提交
```

**审批流**
```
模型调 kill_pid(12345)
  → 门: 白名单√ → digest=sha256(args) → 无审批值
  → memo 卡片发送守卫 → IM 卡片【批准/拒绝】（附 taskId+key）
  → 人点击 → IM 回调 → POST /approve/:taskId/:key → harness.signal(Approval, key, {allow:true})
  → 门唤醒: 读到 allow=true → 放行 → execute(): 重核进程身份 → kill → 幂等键记录
超时 24h 未批 → 门读到 expired → block → 模型收到明确拒绝理由
```

## 7. 配置（config.example.json）

```jsonc
{
  "model": { "provider": "openai-compat", "chat": "deepseek-chat", "diagnostic": "deepseek-chat" },
  "patrol": { "intervalMs": 60000, "aggregateWindowMs": 120000, "aggregateHits": 3 },
  "rules": { "diskFullPct": 90, "gpuLeakMinIdleMinutes": 60, "watchProcesses": ["python.*train"] },
  "approval": { "deadlineMs": 86400000, "allowKillPatterns": ["^python .*train"], "cleanDirs": [{ "path": "/data/scratch", "minAgeDays": 3 }] },
  "metrics": { "source": "synthetic" }, // 也可以是 "local"（本机部署）或 "ssh"（远端）
  "notify": { "webhookUrl": "https://open.feishu.cn/…", "localFallback": true },
  "server": { "port": 4780, "host": "127.0.0.1", "publicUrl": "http://127.0.0.1:4780", "token": null },
  "lifecycle": { "recoveryQuietMs": 540000, "dismissSuppressMs": 21600000, "actionVerifyMs": 180000 }
}
```

## 8. 安全设计

1. 采集层命令白名单（硬编码，不可配置出写命令）；
2. 高危工具双重校验：门（参数摘要）+ 执行时重核（进程/路径身份）；
3. 白名单外的高危请求直接 block，不发起审批（避免"误点批准"）；
4. 审批绑定摘要 + 24h 过期 + memo 防重复卡片；
5. 密钥仅经 `.env`（gitignore），webhook 地址不进库；
6. 所有 root 会话里的"报告"均为建议口吻； transcripts 中 agent 无权承诺执行；
7. **dismiss 只经 server**（模型与 CLI 都没有该能力），且与审批通道共用 token 鉴权；CLI `scripts/close.ts` 只保留停服排障用的 emergency close；
8. **清理审批绑定逐文件清单**：路径白名单只回答"能不能动这个范围"，清单回答"具体动哪几个文件"；执行用 rename 到隔离区，且逐个重核 inode/size/mtime。

## 9. 设计决策记录（ADR 摘要，正式 ADR 入 docs/adr/）

| # | 决策 | 备选 | 理由 |
|---|---|---|---|
| ADR-1 | 规则层留在代码，agent 只做诊断 | 全 LLM 判断 | 确定性/成本/延迟；agent 价值在开放诊断 |
| ADR-2 | 审批采用信号停靠门（44 号示例模式） | hook+memo 阻塞式 | 等待不占进程、可重启、可扩展多审批人/超时 |
| ADR-3 | Incident 作为 Patrol 的子任务而非子会话 | 直接 fork 会话 | 分诊有自己的阶段状态机（诊断/提议/执行/报告），任务原语比裸会话合适 |
| ADR-4 | 台账去重（同提交读改写）而非扫描活跃任务 | tx.scanTasks | 原子性由提交保证，逻辑直白可测 |
| ADR-5 | DeepSeek 用 pi-ai **原生** `deepseekProvider()`（1.7.0 内置，auth 自动读 `DEEPSEEK_API_KEY`），`models.ts` 只做装配、密钥启动检查与模型 id 解析 | 手写 OpenAI 兼容封装 / models.json 自定义 provider | pi-ai 已内置目录（deepseek-flash / deepseek-v4-pro），无需自封装；接入点仍收敛在单文件 |
| ADR-6 | M1 用合成指标源，M2 才接 SSH | 一步到位真机 | 先打通运行时与恢复语义，故障可剧本化复现 |
| ADR-7 | SQLite 存储 | JSONL | 长时运行内存有界；崩溃安全（WAL） |

## 10. 测试与量化策略

| 层 | 手段 |
|---|---|
| 单元 | rules.engine / fingerprint / digest 绑定 / Ledger 状态迁移（纯函数直接测） |
| 集成 | pi-durable `registerStorageConformance`；假时钟（注入 `now`/`setTimer`）测巡检循环、审批过期、聚合窗口；短周期真实 Harness 测"开单→抑制→释放→自动结案"全链路 |
| 混沌 | `scripts/chaos.ts`：随机阶段 kill -9 × 50；统计恢复率、重复副作用（副作用幂等键日志）、平均 resume 耗时；覆盖三类中途态：collect 中途 / 审批停靠中 / 模型流式中 |
| 端到端 | 剧本注入五类故障（磁盘满/进程死/显存泄漏/OOM/健康对照），台账统计 MTTR 与降噪比；报告质量人工评分表（证据引用/定位正确/建议可执行 三项） |
| 成本 | `simulate-days.ts` 假时钟跑 7 天对话，`harness.usage()` 对比开/关 compaction |

## 11. 里程碑映射

M1 = §5.1–5.3 + index.ts 骨架 + 恢复验证；M2 = §5.4/5.7/5.8 + SSH 源；M3 = §5.5 高危工具 + §5.6 + 通道；M4 = 混沌/量化/README。详见 [task.md](./task.md)。
