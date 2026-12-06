# M2 演示指南（分诊闭环）

> M2 的目标：巡检发现故障后，能自动开单、派诊断子代理分析、把结论写回会话与台账。
> 实测输出见下；命令可直接复现。

## 前置

```bash
npm run build
# .env 里配好 DEEPSEEK_API_KEY（诊断会真实调用模型）
```

## 演示 A：完整分诊闭环（真实模型）

```bash
rm -rf data
CONFIG_PATH=scripts/demo-fast.json node dist/index.js
```

实测输出：

```
[patrol] 周期 5 📋 开单 inc-1 → 分诊任务 9: 挂载点 /data 使用率 96.0%（阈值 90%）
[incident inc-1] 收集证据: 磁盘 96% 相关进程 1 个 / 整机 1 个
[incident inc-1] 诊断结论（模型）: /data 使用率达到 96%，已超过 90% 阈值；当前唯一相关进程是
                正在运行训练的 python train.py，因此高度怀疑训练产生了大量数据把磁盘写满。
[incident inc-1] 📄 报告已提交，台账 open → reported
```

报告条目（`npm run status`）：

```
· sentry.alert  [P3] 挂载点 /data 使用率 96.0%（阈值 90%）（命中 3 次, 周期 5）
· sentry.report [P3] /data 使用率达到 96%… → 建议: 先确认 pid 4242 的输出目录：
               用 lsof -p 4242 或 du -sh /data/* 定位增长最快的目录；清理历史 checkpoint、
               日志或缓存；必要时暂停训练并配置轮转策略…
台账: 1 单（reported 1），复发 1
  · inc-1 [P3] reported disk_full:/data（命中 2 次）
```

注意「命中 2 次」：演示剧本循环后故障复发，**去重逻辑正确累加计数而非新开单**。

## 演示 B：超时降级（模型来不及响应时仍产出报告）

```bash
rm -rf data
CONFIG_PATH=scripts/demo-timeout.json node dist/index.js   # diagnosisTimeoutMs=1000
```

```
[incident inc-1] 诊断结论（降级:诊断超时）: [降级诊断·诊断超时] /data 使用率已达 96.0%…
[incident inc-1] 📄 报告已提交，台账 open → reported
```

**降级不是妥协**：agent 超时 / 不可用 / 输出不合规时，分诊仍产出保守正确的报告，
而不是让链路卡死。报告摘要带 `[降级诊断·<原因>]` 前缀且 `confidence=low`，人工一眼能分辨。

## 三个实测教训（实现时踩到的坑）

| 现象 | 根因 | 解法 |
|---|---|---|
| 任务静默停止，无任何日志 | 未接 `onReport`——它是任务故障的唯一出口 | `Harness.open({ ..., onReport })` |
| 子会话诊断结果恒为 `undefined` | `runtime.entry()` 只读**本任务会话**的条目，答案在**子会话**里 | 改用 `runtime.context(childId, { at: answer })` |
| 模型输出解析失败 | 模型有时会加解释性文字/代码块 | 解析层容忍三种包裹形态，但字段严格校验；失败即降级 |

## 已知限制

- **停靠中 kill 的人工复现窗口很窄**：DeepSeek 约 2 秒返回，任务在 sleeping 状态只停留 2 秒左右。
  该路径的机制正确性由集成测试覆盖（`sleeping` commit → 信号唤醒 → propose），
  与 M1 已验证的 checkpoint 恢复语义一致。
- **诊断仍是"单轮问答"**：子会话只拿到 prompt 里的证据摘要，还不能主动查日志（M2-T4 加 `read_logs`/`ps` 工具后才有）。
- **没有处置动作**：单据停在 `reported`，`applied`/`closed` 留给 M3（高危操作 + 审批门）。


## 演示 C：通知投递（本地 webhook 代替飞书）

```bash
npx tsx scripts/webhook-echo.ts &            # 终端 1：本地接收器 :4790
CONFIG_PATH=scripts/demo-notify.json node dist/index.js   # 终端 2
```

实测收到两条：

```
🚨 新告警 [P3] 挂载点 /data 使用率 96.0%
   单据 inc-1 · disk_full:/data
   窗口内累计命中 3 次，已自动派发诊断子代理。

📄 诊断报告 [P3] 训练进程 pid 4242 每约 40 步就向 /data/runs/exp3 写入 2.1 GB checkpoint…
   证据：- 日志显示 ckpt-11800/11900 各 2.1GB，间隔仅约 40 秒
         - /data 96.0%，/ 仅 45.0%，说明占满只发生在数据盘
         - 日志中 10:00:30 内核 OOM 杀掉了另一个 python 进程 4411…
   建议：1) 通知作业负责人… 3) 处置时不要直接杀掉 pid 4242，以免丢失训练进度…
   （置信度 high）
```

**幂等靠台账状态**：只在 `open → reported` 真正迁移的那次推送，任务重跑不会重复打扰。

## 演示 D：切换到真实服务器（SSH 源）

```jsonc
// config.json
"metrics": { "source": "ssh", "ssh": { "host": "gpu01.lab", "user": "sentry", "port": 22 } }
```

命令白名单硬编码在 `src/metrics/ssh.ts`（`df -P` / `nvidia-smi --query-gpu` / `ps -eo` / `journalctl -k`），
通过 `execFile` 传 argv、不经 shell，代码路径上不存在注入面。

> 本文档的 SSH 部分**未经真机验证**（开发环境无 GPU 服务器）：解析逻辑与失败语义由注入 runner 的
> 12 项单测覆盖（含 Permission denied、无 nvidia-smi 等降级路径）。接真机时建议先用
> `npx tsx -e` 手动跑一次 `SSH_COMMANDS` 里的四条命令确认输出格式。

## 演示 E：量化指标（M2 收口）

```bash
CONFIG_PATH=scripts/demo-fast.json npx tsx scripts/close.ts inc-1
CONFIG_PATH=scripts/demo-fast.json npm run status
```

```
[close] inc-1 → closed
[close] 台账: 1 单（closed 1） 检测→报告 3.4s · 平均处置 24.4s
```

| 指标 | 值 | 口径 |
|---|---|---|
| **检测→报告** | **3.4s** | 升级为 incident → 诊断报告写入台账（M2 的核心产出，自动计算） |
| 平均处置 | 24.4s | 开单 → 人工关单（M3 将由审批通过后的 apply 自动完成） |
| 复发次数 | 1（命中 2 次） | 故障消失后复发被正确累加而非新开单 |

> 原计划的「MTTR 首次入账」在 M2 无法自动达成：没有处置动作（apply 属 M3），单据停在 reported，
> closedAt 恒为 null。所以 M2 改用更真实的口径：**检测→报告时延**（`reportedAt - openedAt`）。
> 指标已拆成两个字段（`avgTimeToReportMs` / `avgMttrMs`），M3 补上处置动作后 MTTR 自然有值。
