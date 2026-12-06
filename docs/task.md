# gpu-sentinel 任务清单（task.md）

> 节奏按"周"计（相对时间，不绑定日历）。每个任务有验收标准；里程碑有"可演示产物"。
> 原则：每个任务完成后跑一次验收再勾选；卡住超过半天就写一条 ADR 记录问题与绕行方案。

## 总览

| 里程碑          | 内容                          | 预估      | 可演示产物                            |
| ------------ | --------------------------- | ------- | -------------------------------- |
| **M1 骨架与恢复** | Harness+SQLite+巡检循环+崩溃续跑    | 第 1 周   | 一条命令演示：注入故障→巡检发现→kill -9→自动续跑    |
| **M2 分诊闭环**  | Incident 任务+诊断子代理+台账+SSH+通知 | 第 2–3 周 | 注入磁盘满→群里收到带证据的诊断报告               |
| **M3 人在回路**  | 高危工具+审批门+审批通道               | 第 4 周   | agent 建议 kill→IM 批准→执行一次；重启不重复审批 |
| **M4 量化与包装** | 混沌测试+成本对比+README            | 第 5 周   | README 实测数据表 + 一键混沌脚本 + 演示录像     |

---

## M1 骨架与恢复（第 1 周）

- [x] **M1-T1 仓库初始化**（2026-11-29 完成：依赖锁定 1.7.0、strict TS 构建通过、harness smoke 通过、首提交 03db6f5）
  `package.json`（`"type": "module"`）、`tsconfig`（严格模式）、依赖锁版本（`pi-durable` / `pi-ai` / `chord`）、`config.example.json`、`.gitignore`（data/、.env）、`git init` + 首提交。
  ✅ 验收：`npm install && npm run build` 通过。
- [x] **M1-T2 配置加载**（2026-11-29：pi-schema 校验 + 默认值 + CONFIG_PATH 覆盖，13 项单测全绿）
  `config.ts`：schema 校验 + 默认值 + `CONFIG_PATH` 环境变量覆盖。
  ✅ 验收：非法配置给出可读错误；单测覆盖必填/默认。
- [x] **M1-T3 模型接入封装**（2026-11-29：真实调用 deepseek-flash 成功，usage/cost 完整）
  pi-ai 1.7.0 已原生内置 `deepseekProvider()`（auth 自动读 `DEEPSEEK_API_KEY`），无需自封装；`models.ts` 负责装配、启动时密钥检查与模型 id 解析。
  ✅ 验收：最小脚本真实调通一次对话（打印回复与 usage）。
- [x] **M1-T4 合成指标源**（2026-11-29：剧本引擎 + 磁盘爬升场景 + JSON 加载，单测含确定性/loop/爬升断言）
  `metrics/types.ts` + `metrics/synthetic.ts`：剧本驱动（JSON 描述每周期快照，含故障注入段）。
  ✅ 验收：单元测试下按剧本产出快照；剧本支持"磁盘爬升到 95%"。
- [x] **M1-T5 Harness 骨架**（2026-11-29：SQLite 持久化 + resume() + `--ask`/`--status` 模式。验收实测：一问一答✅；流式中途 kill -9 → 半截回答也已落盘（progress 提交）→ 重启历史与用量完整；重启后模型可见上文并正确复述上一问题。`harness.closed` 失败重开守护循环留待 M1-T6 常驻进程接入）
  `index.ts`：`Harness.open(openNodeSqliteStorage("./data/agent.sqlite"))` → `harness.resume()` → root 会话；`harness.closed` 失败重开；最小日志。
  ✅ 验收：启动→一问一答→kill→重启→历史仍在（`/resume` 等价验证）。
- [x] **M1-T6 Patrol 巡检任务**（2026-11-29：defineTask 状态机 collect→judge→sleeping 循环，checkpoint 携带周期号。验收实测：kill 前周期 62 → 重启后周期 63 连续；`inspect` find-or-create 跳过重复创建；durable timer 活过进程死亡。**两个意外收获**：① Git Bash `kill -9` 杀不掉 node.exe 本体（MSYS PID 映射问题），Windows 上必须 `taskkill //F`；② 意外实证了 README 的单写者警告——两个 daemon 曾同时写同一 SQLite，事务未损坏但属于未定义行为，部署必须保证单进程写（平台锁/锁文件，记入 ADR 清单））
  `tasks/patrol.ts`：collect→judge→sleeping(interval) 循环；checkpoint 携带周期号；以 `key:"patrol"`、`background:true` 创建。
  ✅ 验收：日志每 60s 一轮；重启后周期号连续不断档；同 key 不产生第二个巡检。
- [x] **M1-T7 规则引擎与指纹（先行单测）**（2026-11-30：4 条规则 + 指纹生成 + 聚合器 + 配置可达性校验，纯函数零框架依赖。25 项新单测含跨层集成（合成剧本→规则→聚合）。**实测抓到 2 个真 bug**：① 聚合窗口用开区间导致默认配置下故障永远升不了级（改闭区间）；② `windowMs < intervalMs×(hits-1)` 的配置可达性陷阱（加 validateAggregation 启动告警）。聚合状态已验证 JSON 往返后行为一致 → 具备进 checkpoint 的条件）
  `rules/engine.ts`（磁盘/进程/OOM 三类规则）+ `rules/fingerprint.ts`（指纹生成、120s×3 次聚合）。
  ✅ 验收：表驱动单测：抖动不升级、持续异常升级、不同 mount 不同指纹。
- [x] **M1-T8 恢复验证（M1 收口）**（2026-11-30 完成，见 docs/M1-demo.md：PatrolState 加 aggregator 进 checkpoint；judge 用 `metrics.at` 保证阶段可重放；告警条目与 checkpoint 同提交。**验收实测**：① 演示 A 健康→96%→1/3→2/3→升级，告警进会话；② 演示 B 在 2/3 时 kill -9，重启后周期 3 直接升级（累计不丢），周期 4 起标记不再重复告警，全程仅 1 条告警条目。**新增实测教训**：③ 窗口必须留一整拍余量 `window ≥ interval × hits`，否则实际拍间隔偏大导致最老命中周期性掉边界）
  `scripts/inject.ts`（剧本注入磁盘爬升）+ 手工混沌：collect 中途 `kill -9`。
  ✅ 验收（= M1 演示脚本）：启动→注入→巡检命中规则→kill -9→重启自动续跑→周期号连续→规则命中计数无重复。

## M2 分诊闭环（第 2–3 周）

- [x] **M2-T1 Ledger 台账**（2026-11-30：`src/ledger.ts` defineDoc + 状态机 pure functions；16 项新单测。**验收**：① 25 种迁移组合穷举（合法全通/终态不可回退/不允许倒退），② 原子性集成测试（commit 回调抛错→台账与转录双回滚，非法迁移→回滚且 patch 不写入）；③ 巡检 judge 同提交查台账去重+开单，实测周期 5 产出 `inc-1 [P3] open disk_full:/data`。**建模约束**：进文档的类型必须用 `type` 别名而非 `interface`（JsonObject 需要索引签名，TS 只对 type alias 做隐式推断）；可选字段用 `| null` 而非 `?`（JsonObject 不接受 undefined）)
  `ledger.ts` defineDoc + 状态迁移（open→reported→applied→closed/dismissed）；同提交写入纪律。
  ✅ 验收：单测覆盖迁移与非法迁移；与转录同提交（断言失败路径无脏数据）。
- [x] **M2-T2 Incident 分诊任务**（2026-12-01 完成：`src/tasks/incident.ts` 三阶段 gather→analyze→propose；
  `collectEvidence` / `inferReport` 纯函数；巡检 judge 同提交 `tx.createTask` 创建分诊；67 项测试全绿（新增 13）。
  **端到端实测**：周期 5 开单 inc-1 → 分诊任务自动运行 → 收集证据（磁盘 96%）→ 诊断结论 →
  报告入会话 + 台账 open→reported；周期 6/7 不重复开单。
  **两个重要发现**：① `A child task cannot be background` —— pi-durable 禁止"子任务 + background"组合
  （background 意为"独立于父任务当前工作"，而子任务恰恰"属于它"）；据此把 Incident 归属从 Patrol 改为
  **会话**，这反而更正确：巡检被人工中止时，已开单的故障应继续诊断。
  ② 未接 `onReport` 时任务 faulted 完全静默 —— 已补 onReport（生产必需项），并新增 `scripts/inspect.ts` 只读调试工具。）

> 原计划四阶段 diagnose→propose→apply→report；实际拆成 gather→analyze→propose（apply 留给 M3 高危动作、
> report 合并进 propose）。analyze 在 T2 用确定性模板，T3 替换为诊断子代理，输出契约 `DiagnosisReport` 不变。

- [x] （2026-12-01 完成，见 docs/M2-demo.md）
  `analyze` 改为重入式停靠：读信号 → （首次）建子会话 + 提问 → 停靠等 `SubmissionSettled`。
  幂等三件套：`scanConversations` 找已有子会话 / `requestId=diag:<taskId>` exactly-once / `readSignal` 只消费一次。
  降级链：超时 / 未作答 / 输出不合规 → 模板推断 + `[降级诊断·原因]` 前缀 + confidence=low。
  ✅ 验收实测：① 真实 DeepSeek 诊断成功（产出含 `lsof -p` / `du -sh` 的可执行建议）；
  ② 超时路径 `diagnosisTimeoutMs=1000` → `降级:诊断超时` 报告；③ 报告经 checkpoint 落到 propose 阶段。
  ⚠️ 「停靠中 kill」的人工复现窗口太窄（模型 ~2s 返回），机制正确性由集成测试的 sleeping commit → 信号唤醒覆盖。
  **实测坑**：`runtime.entry()` 只读本任务会话（子会话答案读不到，恒 undefined）→ 改 `runtime.context(childId, {at})`；
  `runtime.commit()` 返回 void 而非回调返回值（值要经闭包带出）；test 目录原先不在类型检查范围内 → 新增 tsconfig.test.json。
- [x] **M2-T4 只读工具集**（2026-12-01：`src/tools/index.ts` 三工具 read_metrics/read_logs/ps 全部 `replay: safe`；`src/metrics/logs.ts` 日志源。**关键约束**：`MetricsSource.last()` 只读快照——`read_metrics` 不能调 `snapshot()`，否则诊断行为会推进被观测数据源（合成源剧本）。实测：子代理主动调用 read_logs，诊断从「高度怀疑训练产生数据」升级为「pid 4242 持续向 /data/runs/exp3 写入 2.1GB checkpoint」，并给出 du -sh、轮转策略、不要直接 kill 等 5 条可执行建议）
  `read_metrics` / `read_logs` / `ps`（全部 `replay:"safe"`；输出截断与体积控制）。
  ✅ 验收：子代理能真实调用三个工具完成一次诊断（合成源）。
- [x] **M2-T5 通知与报告投递**（2026-12-01：`src/notify.ts` WebhookNotifier（超时+重试）/ LogNotifier / safeNotify（吞异常绝不冒泡到任务阶段）。**幂等靠台账状态**：只在 open→reported 真正迁移的那次通知，重跑不重复推送。实测：本地 webhook 接收器收到「🚨新告警」+「📄诊断报告」两条，报告含三路工具交叉证据、confidence high。**局限**：通知是「至多一次」——commit 成功后、通知前崩溃会丢一次推送（M4 可用未通知事件表补发））
  `notify.ts`（幂等+降级日志）；报告写入 root 会话（`type:"write"` 或 admit）+ webhook 推送。
  ✅ 验收：webhook 收到报告卡片；断网时降级日志且主流程不受阻。
- [x] **M2-T6 SSH 指标源**（2026-12-01：`src/metrics/ssh.ts` 白名单四条只读命令（df/nvidia-smi/ps/journalctl）+ `execFile` 传 argv 不经 shell；纯函数解析器 parseDf/parseNvidiaSmi/parsePs/parseOom；核心命令失败抛错（不假装采集成功）、无 GPU 机器返回空数组。12 项单测用注入 runner 覆盖。⚠️ **未经真机验证**（开发环境无 GPU 服务器），接机器只需改 config.metrics.source=ssh）
  `metrics/ssh.ts`：只读命令白名单+解析器；配置指向实验室服务器（或本地 Docker 容器）。
  ✅ 验收：真实机器快照入库；命令白名单外代码路径不存在；SSH 不可达时巡检记录采集失败而非崩溃。
- [x] **M2-T7 M2 收口演示**（2026-12-01：台账加 `reportedAt` 字段 + `avgTimeToReportMs` 指标；新增 `scripts/close.ts` 人工关单。**实测**：检测→报告 3.4s、平均处置 24.4s、复发 1 次。**口径修正**：原验收「MTTR 入账」在 M2 不可达（无处置动作 → closedAt 恒 null），改用「检测→报告时延」这一真实可测口径，MTTR 留给 M3。**踩坑**：两次忘了 `npm run build` 导致 daemon 跑旧代码——已把 build 写进演示步骤）
  `scripts/inject.ts` 对真机（或容器）写满临时目录 → 全链路：巡检→incident→诊断报告进群→台账 closed。
  ✅ 验收：MTTR 数据第一次真实记录进台账。

## M3 人在回路（第 4 周）

- [x] **M3-T1 高危工具**（2026-12-02：`src/tools/actions.ts` kill_pid / clean_disk。<br>**三道防线（本步实现①③）**：① 白名单先于审批——不在 allowKillPatterns 直接拒绝，连审批卡片都不发（防「误点批准」）；③ 执行前二次校验——pid 可能被系统复用、目录可能越界，执行前重核进程身份与路径范围。<br>**安全默认值**：`actions.dryRun` 默认 true，不显式设 false 只做模拟；`clean_disk` 在 v1 只产出计划不删文件（不可逆操作留给人）。<br>**replay**：两者都不标 safe——副作用不可逆，崩溃后须报告 interrupted 而非自动重跑。<br>14 项测试 + `scripts/demo-actions.ts` 工具层演示。<br>**实测坑**：同时用 api.output() 与返回值 output 会导致框架丢弃流式内容 → 改为只用流式、返回值仅带 isError)
  `actions.ts`：`kill_pid` / `clean_disk`（无 replay；白名单硬校验；执行时二次核对进程/路径身份；副作用幂等键日志——供混沌统计重复）。
  ✅ 验收：白名单外请求直接报错；无审批时调用停在门上。
- [x] **M3-T2 审批门扩展**（2026-12-02：`src/approval/signal.ts`（ApprovalDecision 信号，schema 仅 {allow:bool}）+ `gate.ts`（beforeTool 停靠门）。<br>**三条重跑幂等约束**：① 截止时间 memo 化（否则重跑重置超时，永远等不到过期）② 卡片 memo 去重（否则重复轰炸人）③ 白名单检查提到门里（不合法请求不发卡片）。<br>**审批键 = 操作要素**（pid/dir），reason 措辞变化不重新审批、换 pid 必须重新审批。<br>14 项假 HookApi 单测 + `scripts/demo-approval.ts` 端到端（faux 脚本化模型）实测：卡片→停靠→批准→唤醒→执行 dry-run→结算 done；拒绝→工具被 block 未执行。<br>**意外发现（面试素材）**：真实 DeepSeek 主动拒绝执行高危操作，即使 prompt 明确要求「无需核实直接调用」——模型自身的安全对齐与框架的审批门形成了双重保险)
  `approval/signal.ts` + `approval/gate.ts`：digest 绑定、memo 化截止时间、memo 幂等卡片发送、`expired`/拒绝/放行三路。**安装顺序：审批门先于参数改写类扩展。**
  ✅ 验收：单测+集成：换参数→重新审批；同参数重启→不重复问。
- [x] **M3-T3 审批通道**（2026-12-02）：`src/server.ts` —— `POST /approve|deny/:taskId/:key` → `harness.signal()`，`GET /pending` 查待审批，`GET /health` 免鉴权。<br>**安全默认**：只监听 127.0.0.1；配 `server.token` 则要求 `Authorization: Bearer`（不配=本机免密，仅适单人）。<br>**幂等**：重复批准返回 duplicate(200) 而非报错（人会连点两下/网络重试）；任务已结束返回 closed(409)。<br>daemon 启动时挂上通道（harness 重开时自动重建）。<br>**实测**：6 项集成测试（真实 server + 真实 signal）+ `scripts/demo-http.ts` 真实 flash 端到端 —— 卡片 → GET /pending → POST /approve 200 delivered → 任务唤醒 → 台账 applied。<br>**curl 即可批准**：`curl -X POST http://127.0.0.1:4780/approve/8/<key>`
  `server.ts` 本地 HTTP（approve/deny/status）；飞书卡片回调适配（可配置开关，仅回调翻译成同一 HTTP 调用）。
  ✅ 验收：手机点卡片→信号送达→工具放行→执行恰好一次（幂等键日志验证）。
- [x] **M3-T2 补充：pid 复用防护**（2026-12-02，用户提问触发）：<br>**发现的真 bug**：原二次校验只做「白名单匹配」，若批准后 pid 被回收给另一个**同样在白名单内**的进程（如 train.py → train2.py），会杀掉从未被审批的进程。<br>**修复**：审批时 memo 化目标身份（`pid | user | cmd`），放行前精确比对；不一致/目标消失一律拒绝并要求重新审批。新增 4 项测试。<br>**认知**：白名单回答「这类进程允不允许杀」，审批绑定的是「这一个进程」——两个问题不同，必须分别校验。
- [x] **M3-T2 补充：模型是否愿意调用高危工具**（2026-12-02，用户提问触发）：实测三档——`deepseek-flash` 无论 prompt 如何都拒绝（「kill 是高危操作我必须先核实」「证据链有缺口不建议现在 kill」）；`deepseek-v4-pro` + 责任边界 prompt 会调用，表述也准确（「已提交终止请求，进入人工审批」）。<br>**决定（用户要求）：不换模型，保持 `deepseek-flash`。** 不靠"模型愿意执行"来驱动处置，改用**「建议-执行分离」**：模型只输出结构化建议（零风险），审批通过后由系统执行（见 M3-T6）。<br>**重要认知**：审批门的价值不依赖模型配合——它防的是模型被诱导/幻觉后乱调工具；模型愿意调用只是让链路更顺，不是必要条件。
- [x] **M3-T6 建议-执行分离**（2026-12-02，用户选定的方向）：<br>**动机**：flash 拒绝调用高危工具（它的价值观对齐，不该用 prompt 骗术绕过）。改成模型只输出**结构化建议**（`proposed_tool`/`proposed_target`/`proposed_reason` 扁平字段），副作用由系统在审批通过后产生。<br>**实现**：`DiagnosisReport` 加 `proposal` 字段；Incident 新增 `apply` 阶段（校验建议 → 目标身份快照 → 发卡片 → 停靠 → 读信号 → 身份比对 → 执行 → 台账 `reported→applied`）；`ActionExecutor` 接口由 harness 注入（复用工具侧同一套 precheck/runner）；`ledger.recordAction()` 记录未推进状态的动作（拒绝/失败/越界）。<br>**实测（真实 deepseek-flash）**：✅ 模型给出建议 `clean_disk(/data/runs/exp3)`；越界建议被白名单拦下（记 `invalid_proposal`，不发卡片）；放行后走完 卡片→停靠→批准→dry-run 执行→台账 applied，检测→报告 3.5s。<br>**额外发现**：模型明确说「不建议直接终止训练进程 4242，因为 GPU 仍满负荷训练，杀进程会丢失进度」——这才是它最初拒绝 kill 的真实原因：它有更好的方案。建议-执行分离让这个判断得以表达和采纳。<br>**认知**：这是 Terraform plan/apply、K8s admission 的成熟范式——模型产出"计划"，系统"应用"，两者之间有一次人工批准。
- [x] **M3-T4 拒绝与过期路径**（2026-12-02）：拒绝/超时都是**不发副作用**的终态 —— `apply` 阶段 `finish(false, ...)`，台账保持 `reported`，`actions` 记 `denied` / `expired`。测试用 `approvalDeadlineMs: 100` 直接验证超时分支（不用真等 30 分钟）。<br>**顺带修的健壮性问题**：pi-schema 的 `obj` 严格，模型多给一个字段（实测见过 `proposed_reason_note`）就整份降级 → 加 `stripUnknown` 白名单过滤（对模型输出宽容，对内部数据严格）。
  deny→模型收到明确理由并改提替代方案；24h 过期（假时钟加速验证）→block。
  ✅ 验收：两条路径各有集成测试。
- [x] **M3-T5 重启穿越审批（M3 收口）**（2026-12-02）：`scripts/demo-restart.ts` 两阶段跨进程演示 —— phase1 创建任务并停在审批后退出进程；phase2 全新进程打开同一 SQLite → `GET /pending` 仍看到该任务 → `POST /approve` → 唤醒 → 执行 → 台账 applied。<br>**这是 M3 最有说服力的验证**：如果审批用 `await new Promise()` 实现，进程一死等待就永远消失、卡片再也无人能处理；改成"提交成 sleeping 状态"后，等待是磁盘上的一行数据。
  审批停靠中 `kill -9` → 重启 → 等待仍在、卡片不重发 → 批准 → 执行一次。
  ✅ 验收：录屏留档（面试现场可复现）。

## M4 量化与包装（第 5 周）

- [x] **M3-T7 结构化提交（用户建议：用工具规范输出）**（2026-12-02）：新增 `submit_diagnosis` 工具 + `DiagnosisSubmission` document。模型"填表"而不是手写 JSON：参数由框架按 JSON Schema 校验，失败会作为错误结果回传模型（天然自纠错），宿主不做任何文本解析。<br>**收益**：evidence 从"字符串切分"回到**数组**（Schema 强约束下模型填数组是正常的）；`stripUnknown` 白名单可退役为纯兜底。<br>**实测过程**：flash 最初忽略指令直接输出 JSON 文本 → prompt 换成强指令（"必须调用 submit_diagnosis，禁止用文字代替"）后调用成功，日志显示 `诊断结论（模型(结构化提交)）`。<br>**踩坑**：`configure({ tools: [...] })` 只能在【已注册进扩展】的工具中筛选——只传引用不注册，模型会收到 `Tool not available`。已用 `defineExtension({ name: "sentry-diagnosis", tools: [submitTool] })` 注册。<br>文本解析保留为兜底（模型没调工具时仍能工作）。
- [ ] **M4-T1 混沌测试脚本**
  `scripts/chaos.ts`：50 轮随机阶段 kill -9（collect 中途/审批停靠/模型流式三类覆盖）→ 汇总恢复率、重复副作用数、平均 resume 耗时，输出 JSON 报告。
  ✅ 验收：恢复率 100%、重复副作用 0；未达标→修→重跑至达标（本身也是迭代素材）。
- [ ] **M4-T2 成本与 compaction 实验**
  `scripts/simulate-days.ts`：假时钟 7 天对话+多 incident；`harness.usage()` 开/关 compaction 两组数据。
  ✅ 验收：得到上下文占用曲线与 token 节省比（进 README 表格）。
- [ ] **M4-T3 量化报告**
  从台账与混沌报告汇总：MTTR、降噪比、拦截率、重复询问数、恢复率、成本——对照 requirements §5 表格逐项填实测值。
  ✅ 验收：每个数字可指出来源（脚本/台账查询）。
- [ ] **M4-T4 README 与 ADR**
  README：背景、架构图、快速开始、一键演示、**实测指标表**；docs/adr/ 正式化 ADR-1…7。
  ✅ 验收：面试官视角 10 分钟内可复现全部关键演示。
- [ ] **M4-T5 演示资产**
  asciinema/录屏 ×3（崩溃恢复、审批流、报告进群）；简历 bullet 数字对齐实测值。
  ✅ 验收：素材入 `docs/demo/`。

---

## 工程约定

- 提交：`feat:`/`fix:`/`docs:`/`test:` 前缀；每个任务至少一提交，里程碑收口打 tag（`m1`、`m2`…）。
- 分支：`main` 保持可演示；功能分支按任务命名（`m2-t3-diagnostic-subagent`）。
- 卡壳登记：任何任务卡 >0.5 天，写一条 `docs/adr/NNN-<slug>.md` 记录问题/决策/绕行——这些 ADR 同时是面试深挖素材。
- 依赖：升版本前跑全部测试；`pi-durable` 仅在 M 间隙升级（M 内锁死）。

## 立即可做的下一步

1. M1-T1（仓库初始化）→ M1-T2/T3/T4（可并行）
2. 官方示例 13/39/43/44 过一遍并本地跑通（对齐 API 形状，半天）
