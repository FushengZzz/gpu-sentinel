# M1 演示指南（骨架与恢复）

> 本文记录 M1 里程碑的两个可演示场景与**实测输出**，面试现场可直接复现。
> 前置：`npm run build`，`.env` 里配好 `DEEPSEEK_API_KEY`（M1 的巡检链路本身不调用模型，key 只在 `--ask` 时用到）。

## 三个演示剧本

| 剧本 | 用途 | 行为 |
|---|---|---|
| `scripts/demo-disk-full.json` | 演示 A：完整检测链路 | 2 拍健康(50%) → 8 拍磁盘满(96%) → 循环 |
| `scripts/demo-always-full.json` | 演示 B：跨重启累计 | 20 拍持续 96% → 循环（重启后立即命中） |
| （内置 `diskClimbScenario`） | 单测用 | 60%→95% 线性爬升 |

对应配置：`scripts/demo-fast.json`（间隔 1s）、`scripts/demo-crash.json`（间隔 3s，便于精确插入崩溃）。

> **为什么演示 B 需要单独的剧本？** 合成指标源是**进程内测试夹具**，重启后剧本从头播放。
> 演示 A 的剧本重启会先回到健康态，磁盘不再满 → 聚合器窗口内的旧命中过期 → 无法演示"累计不丢"。
> 真实场景（M2 的 SSH 源）不存在这个问题：磁盘状态由现实世界维持。
> 这个区别本身值得注意：**durable 保证的是"决策状态"跨重启，不是"被观测对象的模拟状态"**。

## 演示 A：完整检测链路

```bash
rm -rf data
CONFIG_PATH=scripts/demo-fast.json node dist/index.js
```

实测输出：

```
[metrics] 使用剧本文件: scripts/demo-disk-full.json
[patrol] 周期 1 采集: 磁盘[/data=50.0% /=45.0%] GPU0=33% 死进程:0 新OOM:0
[patrol] 周期 1 判断: 无异常
[patrol] 周期 2 判断: 无异常
[patrol] 周期 3 命中 1 条未升级: disk_full:/data(1/3)
[patrol] 周期 4 命中 1 条未升级: disk_full:/data(2/3)
[patrol] 周期 5 ⚠ 升级为 incident: 挂载点 /data 使用率 96.0%（阈值 90%）（窗口内命中 3 次）
```

告警同时写入会话（与 checkpoint 同一次原子提交）：

```bash
CONFIG_PATH=scripts/demo-fast.json npm run status
# · sentry.alert [P3] 挂载点 /data 使用率 96.0%（阈值 90%）（命中 3 次, 周期 5）
```

## 演示 B：跨重启累计（M1 核心验收）

在"命中 2 次、尚未升级"时杀掉进程，重启后应**直接完成第 3 次命中并升级**。

```bash
rm -rf data
CONFIG_PATH=scripts/demo-crash.json node dist/index.js > /tmp/f1.log 2>&1 &
sleep 4.5
# Windows（Git Bash 的 kill 杀不掉原生 node，必须用 taskkill）
taskkill //F //PID $(powershell -c "Get-CimInstance Win32_Process -Filter \"Name='node.exe' AND CommandLine LIKE '%dist/index.js%'\" | Select-Object -First 1 -ExpandProperty ProcessId")

CONFIG_PATH=scripts/demo-crash.json node dist/index.js > /tmp/f2.log 2>&1 &
sleep 4.5
taskkill //F //PID $(powershell -c "Get-CimInstance Win32_Process -Filter \"Name='node.exe' AND CommandLine LIKE '%dist/index.js%'\" | Select-Object -First 1 -ExpandProperty ProcessId")

grep "\[patrol\]" /tmp/f1.log /tmp/f2.log
```

实测输出：

```
==> f1.log（被杀前）
[patrol] 周期 1 命中 1 条未升级: disk_full:/data(1/3)
[patrol] 周期 2 命中 1 条未升级: disk_full:/data(2/3)

==> f2.log（重启后）
[patrol] 已有存活的巡检任务 7（状态 sleeping），跳过创建
[patrol] 周期 3 ⚠ 升级为 incident: 挂载点 /data 使用率 96.0%（阈值 90%）（窗口内命中 3 次）
[patrol] 周期 4 命中 1 条未升级: disk_full:/data(已升级，不重复告警)
```

三件事同时得到证明：

1. **聚合状态跨重启不丢**：2 次命中在 SQLite 的 checkpoint 里，新进程接着数到 3
2. **不重复开单**：周期 4 起标记已升级，全程只产生 1 条告警条目
3. **原子提交**：告警条目与"已升级"标记同一次 commit 落盘，不可能出现"报了警但没记状态"

## 注意事项

- **单写者**：同一时刻只能有一个进程写 `data/agent.sqlite`。跑演示前确认没有残留 daemon：
  `powershell -c "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,CommandLine"`
- **Git Bash 的 `kill` 无效**：MSYS PID 与原生 Windows 进程 PID 不同，必须 `taskkill //F //PID`。
- **两次命令之间不要隔太久**：聚合窗口只有几秒，跨命令操作（间隔几十秒）会让旧命中过期，
  这属于正确的"恢复"语义，但会让演示 A/B 的连续性失效——所以演示 B 必须写在一个脚本里。
