# 飞书审批演练（真实模型 + 模拟故障）

> 目标：跑通「守护进程巡检 → 规则开单 → 真实模型诊断 → 飞书收到审批卡片 → 人在手机/浏览器批准 → 系统执行（dry-run）」。
> 故障用合成指标模拟，不需要真实 GPU 服务器；模型是真实的 `deepseek-flash`。

## 0. 前置

```bash
npm install && npm run build
# .env 里必须有 DEEPSEEK_API_KEY（诊断会真实调用模型）
```

确认机器能访问 `open.feishu.cn`（webhook 是守护进程主动外呼）。

## 1. 建飞书群机器人

1. 在目标群 → 设置 → 群机器人 → 添加机器人 → **自定义机器人**；
2. 复制 webhook 地址（形如 `https://open.feishu.cn/open-apis/bot/v2/hook/xxxx`）；
3. 安全设置先**关闭签名校验**（本项目不实现飞书签名）；若开了「自定义关键词」，填 `审批`（卡片标题含“需要审批”）。

先单独验证 webhook 能收到消息：

```bash
curl -sS -X POST '<你的 webhook>' -H 'Content-Type: application/json' \
  -d '{"msg_type":"text","content":{"text":"gpu-sentinel webhook test"}}'
```

返回 `{"code":0,...}` / `{"StatusCode":0,...}` 即正常。若返回 `19002 sign match fail`，说明签名校验没关。

## 2. 准备配置

```bash
cp scripts/demo-feishu.json config.feishu.json
```

编辑 `config.feishu.json`（已被 `.gitignore` 忽略）：

| 字段 | 必填 | 说明 |
|---|---|---|
| `notify.webhookUrl` | ✅ | 第 1 步的飞书 webhook |
| `server.host` | 按网络模式 | 默认 `127.0.0.1`；手机走局域网时改 `0.0.0.0` |
| `server.publicUrl` | 按网络模式 | 卡片里审批链接的地址前缀，必须是**审批人设备能访问**的地址 |
| `server.token` | 建议 | 非本机访问时设置；浏览器链接会带 `?token=` |
| `actions.dryRun` | 保持 `true` | 批准后只模拟/展示清单，不真杀进程、不移动文件 |

### 网络模式（决定手机能否点开审批页）

| 模式 | `host` | `publicUrl` | 适用 |
|---|---|---|---|
| A. 本机浏览器 | `127.0.0.1` | `http://127.0.0.1:4780` | 飞书桌面端和 daemon 在同一台电脑 |
| B. 同局域网手机 | `0.0.0.0` | `http://<电脑局域网 IP>:4780` | 手机和电脑同一 Wi-Fi；Windows 防火墙需放行 Node |
| C. 任意网络（推荐） | `127.0.0.1` | 隧道给的 `https://...` | 手机在外面；比 B 少开防火墙 |

模式 C 示例：

```bash
# 另开一个终端（需先安装 cloudflared）
cloudflared tunnel --url http://127.0.0.1:4780
# 输出形如 https://random-words.trycloudflare.com → 填到 server.publicUrl
```

> 隧道地址每次启动都会变；改了 `publicUrl` 要重启 daemon（配置只在启动时读取）。
> 公网可达时**务必设置 `server.token`**：审批链接里会带 `?token=`，没有 token 的人打不开确认页，也提交不了。

## 3. 让 clean_disk 有东西可清（可选）

模型可能建议 `kill_pid`（合成进程 4242 存在，审批链路照样走通）；如果它建议 `clean_disk /data/runs/exp3`，
清单扫描的是**本机真实路径**。在 daemon 所在机器上造几个“过期 checkpoint”（Git Bash，D 盘）：

```bash
mkdir -p /d/data/runs/exp3
for i in 1 2 3; do head -c 1048576 /dev/zero > /d/data/runs/exp3/ckpt-$i.pt; done
touch -d '10 days ago' /d/data/runs/exp3/ckpt-1.pt
touch -d '9 days ago'  /d/data/runs/exp3/ckpt-2.pt
# ckpt-3.pt 保持“现在”，会被 keepNewest 保护
```

Linux 服务器上路径就是字面量 `/data/runs/exp3`，命令相同。

> 为什么需要这一步：P0 的 `clean_disk` 会先只读扫描提议的路径生成清单；路径不存在会明确拒绝并发“无法生成清理清单”，不会发审批卡片。

## 4. 启动守护进程（用独立数据库，别复用历史台账）

**这一步很关键**：`./data/agent.sqlite` 里如果有历史单据，会干扰演练——
- 旧的 `disk_full:/data` 单仍处于 `open/reported` 时，台账去重会阻止开新单 → **没有诊断、没有审批**；
- 其它旧单的 `lastSeenAt` 是很久以前，而演示配置 `recoveryQuietMs=9s`，启动后会立刻收到一串「已结案」。

用 `STORAGE_PATH` 指向一个全新的库：

```bash
STORAGE_PATH=./data/demo-feishu.sqlite CONFIG_PATH=config.feishu.json node dist/index.js
```

> `STORAGE_PATH` 必须是命令行环境变量（模块加载时读取）；不要写进 `.env`。
> 想彻底重来就删掉 `data/demo-feishu.sqlite*`；不要删 `data/agent.sqlite`（那是你的正式台账）。

演示配置里 `notify.kinds` 已设为 `["approval"]`，所以飞书只会收到审批卡片（不会收到新告警/报告/结案）；
想连报告一起看就改成 `["approval","report"]`。

预期日志（时间/单据号会不同）：

```
[patrol] 周期 4 ⚠ 升级为 incident: 挂载点 /data 使用率 96.0%（阈值 90%）（窗口内命中 3 次）
[patrol] 周期 4 📋 开单 inc-1 → 分诊任务 9: ...
[incident inc-1] 收集证据: 磁盘 96% 相关进程 1 个 / 整机 1 个
[incident inc-1] 诊断结论（模型(结构化提交)）: ...
[incident inc-1] 📄 报告已提交，台账 open → reported
[incident inc-1] 🛠 建议 clean_disk(/data/runs/exp3)，进入审批
[incident inc-1] ⏳ 等待人工审批：clean_disk key=xxxxxxxxxxxxxxxx，截止 ...
```

同时飞书群会收到一条卡片，形如：

```
🚨 需要审批 [P3] 需要审批：clean_disk（/data/runs/exp3：2 个文件 / 2.0 MiB）
单据 approval-<key> · clean_disk:<key>

工具: clean_disk
目标: /data/runs/exp3：2 个文件 / 2.0 MiB
单据: inc-1
理由: ...
诊断: ...
  · exp3/ckpt-1.pt  1.0 MiB  ...
  · exp3/ckpt-2.pt  1.0 MiB  ...
合计 2 个文件 / 2.0 MiB
隔离到 .../data/runs/.sentry-trash/<digest>（同文件系统 rename，可人工移回）

审批页（点开选择批准/拒绝）:
http://<publicUrl>/review/<taskId>/<key>[?token=...]
命令行批准: POST .../approve/<taskId>/<key>[?token=...]
命令行拒绝: POST .../deny/<taskId>/<key>[?token=...]
有效期: 600 秒
```

## 5. 审批

- **手机/浏览器**：点卡片里的「审批页」链接 → 看到任务状态与目标 → 点「批准」或「拒绝」→ 页面显示结果。
- **命令行**（在 daemon 所在机器）：

```bash
curl -X POST 'http://127.0.0.1:4780/approve/<taskId>/<key>'
# 拒绝:
curl -X POST 'http://127.0.0.1:4780/deny/<taskId>/<key>'
```

批准后日志会出现：

```
[incident inc-1] ⚠ 动作未生效（dry_run）: [dry-run] 将隔离 2 个文件 / 2.0 MiB 到 ...
```

这是**预期的**：`actions.dryRun=true` 时不会真的移动文件，台账保持 `reported` 并记录一条 `dry_run` 动作。

想看真实效果，把 `actions.dryRun` 设为 `false` 并重启，但务必注意：
- `clean_disk` 会真的把清单里的文件 rename 到 `.sentry-trash`（可移回）；
- `kill_pid` 会真的对本机 `pid` 发 SIGTERM，而**合成指标里的 4242 与宿主机真实进程无关**——可能误杀一个完全不相干的进程。
  除非在一次性容器/VM 里，否则**不要**在个人机器上关闭 dryRun 跑 kill。

## 6. 观察结果

```bash
# daemon 运行时用只读工具，避免与单写者冲突
npx tsx scripts/inspect.ts

# 或停掉 daemon 后再:
npm run status
```

审批通道自检：

```bash
curl http://127.0.0.1:4780/health
curl http://127.0.0.1:4780/pending     # 配置 token 时加 -H 'Authorization: Bearer ...'
```

## 7. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 飞书没收到任何消息，日志有 `[notify] ... 未送达：... provider code 19002` | 机器人开了签名校验；关闭，或让关键词包含“审批” |
| 收到了告警/报告，但**没有审批卡片** | 模型没给处置建议（`proposed_tool=none`），或建议未通过白名单/清单校验；看日志里的“建议未通过校验/无法生成清理清单” |
| 飞书突然收到一串「已结案」，但没有审批 | 复用了旧台账：旧单 `lastSeenAt` 很旧，`recoveryQuietMs` 一到就批量结案；其中某个 `disk_full` 旧单还 active，会阻止新开单。改用 `STORAGE_PATH=./data/demo-feishu.sqlite` 从空库开始 |
| 飞书收到新告警/诊断报告/结案，只想看审批 | `notify.kinds` 设为 `["approval"]`（演示配置已默认） |
| 卡片链接是 `/review/...` 没有域名 | `server.publicUrl` 没配，或用了模板默认值；改成审批人可达地址并重启 |
| 手机点链接打不开 | 模式 A 的 `127.0.0.1` 在手机上指向手机自己；改 B/C，或检查防火墙 |
| 审批页 401 | 配置了 `server.token`，链接里的 `?token=` 丢失/被截断；用卡片里的完整链接 |
| 批准后 `result=closed` | 审批超时（`approval.deadlineMs`）或任务已结束；重新触发一次故障 |
| 想重来 | `Ctrl+C` 停 daemon；`rm -rf data`（会清台账/会话）；可保留 `config.feishu.json` |

## 8. 安全说明

- `actions.dryRun` 默认 `true`；`clean_disk` 在 P0 只做 **rename 到隔离区**，没有永久 purge。
- token 放在 URL 里是因为浏览器表单无法设置 Authorization 头；它等同于审批权限，**不要把卡片转发到不可信群**。
- 模式 B/C 会让审批端口离开本机；只开隧道/临时放行防火墙，演练结束关闭。
- 同一 SQLite 只有一个写者：daemon 运行时不要执行 `npm run status` / `scripts/close.ts`；`scripts/inspect.ts` 是只读的，可以用。
