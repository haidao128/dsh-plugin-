# dsh-housekeeper

> 0.2.0 起由 `dsh-memory-archivist` 改名为 `dsh-housekeeper`：功能不变，配置文件名、API 前缀与内部 id 仍沿用 `memory-archivist` 以保持兼容。

QQ 群会话「被解散 / 被踢 / 自己退群」时的自动归档，以及第三方插件补丁的启动自愈。

被踢只是「先离开」，会话保留 15 天：期间拉回去就原地复活，到期还没回群才落盘归档并删除。

0.3.1 起还顺带做「调度轮通知」：定时任务（schedule）触发的那一轮结束后，把结果自动发到配置的 QQ 私聊——不用再让模型或人肉补发。

0.3.2 起静默判定加固：`[SILENT]`、`【静默】` 以及带 markdown/空白的变体都跳过；不止本插件的 notify，`dsh-qqbot` 自己的出站也会被补丁拦住。

> **针对 `@tencent-connect/dsh-qqbot` 与 `dsh-plugin-memory` 优化**
>
> - 群会话映射直接读 `dsh-qqbot` 的 `model-prefs.json`（`qqbot:<appId>:group:<group_openid>`），探测复用它的 access_token 打 `GET /v2/groups/{openid}/info`；
> - 归档产物完全按 `dsh-plugin-memory` 的目录协议落盘（`raw/sessions/`、`groups/`、`log.md`，群页按 frontmatter 的 `group_openid` 索引）。
>
> 两个宿主插件都不装时本插件不报错、只是没东西可归档（会记一条 `no group sessions`）。
> 另有一处**可选**依赖：`dsh-plugin-session-cleaner` —— 没有 `sessionCleaner` 服务时只归档、不删会话。

## 它解决什么

QQ 解散群**不会**下发事件（只有被踢才推 `GROUP_DEL_ROBOT`），所以靠事件监听必然漏。
本插件每 N 分钟用 `GET /v2/groups/{openid}/info` 探测所有已绑定群，按结果分三条路：

**① 群还在（200）** → 不动。如果它之前被标过「待定」，说明又被拉回去了：清掉标记，**原会话继续用**。

**② 被踢 / 自己退群（11293「鉴权失败，机器人非群成员」）** → **会话不删**：

1. 读会话全文落 T0（`<记忆库>/raw/sessions/<日期>-<群8位>-<会话8位>.md`）
2. 在 `group-pending.json` 记下 `since`，进入「待定」
3. 宽限期（默认 **15 天**）内每隔几小时才复探一次，不反复打扰 API、不删会话
4. 过期仍未回群 → 转 ③ 的归档流程
5. 期间又被拉回群 → 看到 200 就取消待定，原会话继续用，上下文、映射都不丢

**③ 群解散 / 注销（11255「用户/群已注销」）** → 群已经没了，立刻收尾：

1. T0 原文落盘
2. 群页「历史」追加 T1 明细（群页按 frontmatter 的 `group_openid` 找，不靠文件名）
3. 调 `sessionCleaner` 删掉会话
4. 清掉 `model-prefs.json` 里的对应键

任一步失败 → 保留会话，只记日志。**宁可留会话，也不静默丢记录。**

## 路径怎么来的（可移植，不写死）

从小到大逐级解析，任何一级缺失就往下回落：

| 目录 | 解析顺序 |
|---|---|
| 记忆库根（`<记忆库>`） | `MEMORY_ARCHIVIST_MEMORY` → `<DSH_HOME>/memory.json` 的 `memoryDir` → `~/.memory` |
| T0 原文 | `MEMORY_ARCHIVIST_RAW` → `<记忆库>/raw/sessions` |
| 群页 | `MEMORY_ARCHIVIST_GROUPS` → `<记忆库>/groups` |
| QQ 数据目录 | `MEMORY_ARCHIVIST_QQ_DATA` → `~/.dsh-qqbot` |
| `model-prefs.json` | `MEMORY_ARCHIVIST_PREFS` → `<QQ 数据目录>/model-prefs.json` |
| 日志 | `MEMORY_ARCHIVIST_LOG` → `<QQ 数据目录>/memory-archivist.log` |
| 待定表 | `MEMORY_ARCHIVIST_PENDING` → `<QQ 数据目录>/group-pending.json` |
| 宿主 profile 目录 | `DSH_PROFILE_DIR` → `<DSH_HOME>/profiles` 下第一个含 `cordis.patch.yml` 的目录 → `<DSH_HOME>/profiles/desktop` |

- `DSH_HOME` 取环境变量，默认 `~/.dsh`。
- `~` 前缀会自动展开成当前用户家目录。
- `<DSH_HOME>/memory.json` 是 dsh-plugin-memory 的配置，键 `memoryDir` 就是记忆库位置 —— 本插件跟着它走，不自己另立一套。
- 换机器 / 换用户名 / 换 profile 名都不需要改代码；实际生效的路径随时可以在 `GET /api/memory-archivist/status` 的 `paths` 字段里核对。

## 补丁自愈

有几处行为长在第三方插件内部，没有对外钩子，只能改源码；插件一升级就丢。
启动时逐条检查（幂等，已打就跳过；锚点对不上只记日志，绝不拦启动）：

| id | 目标 | 作用 |
|---|---|---|
| `qqbot.group-at-mention` | @tencent-connect/dsh-qqbot lib/gateway/middleware-setup.js | QQ 有时以纯文本 `@昵称` 下发群 @，SDK 误判成未提及 → 补 `isImplicitMention` |
| `qqbot.show-tool-errors` | 同插件 lib/config.js | 新增 `showToolErrors` 配置键 |
| `qqbot.tool-error-gate` | 同插件 lib/transport/outbound.js | 工具失败结果默认不再刷到 QQ |
| `qqbot.silent-outbound-filter` | 同插件 lib/transport/outbound.js | 调度轮的静默标记（`[SILENT]`、`【静默】`）不推出站，短文本才拦，正常余额提醒照发 |
| `help-me-to-ask.skip-group-sessions` | dsh-help-me-to-ask index.js | 群会话跳过提问引导（群聊里没有卡片可点，会卡住整轮） |
| `qqbot.persist-session-on-reuse` | @tencent-connect/dsh-qqbot lib | 复用已有会话时把映射写回 `model-prefs.json`，避免每次 QQ 消息都新建会话 |
| `remember.skip-group-sessions` | dsh-remember lib/index.js | 跨会话记忆提炼跳过 QQ 群会话（群里的闲聊与打探不进长期记忆，由本插件的 T0–T3 归档负责） |

写前备份 `<文件>.bak-housekeeper`。结果在 `GET /api/memory-archivist/status` 的 `patches` 字段里。

## 配置

配置文件在宿主 profile 目录下，文件名 `memory-archivist.json`：

```json
{
  "enabled": true,
  "dryRun": false,
  "sweepMinutes": 5,
  "firstSweepDelaySec": 60,
  "probeGroups": true,
  "maxPerSweep": 5,
  "rawRetentionDays": 30,
  "imageRetentionDays": 30,
  "imageRetentionCount": 200,
  "imageMaxTotalMB": 512,
  "imageDirs": [],
  "imageCleanAll": false,
  "groupPendingGraceDays": 15,
  "pendingProbeHours": 6,
  "rememberOverrides": {
    "minRolloutIdleHours": 24,
    "extractInputContextRatio": 0.3,
    "summaryTokenLimit": 1200,
    "phase2SuccessCooldownSeconds": 21600,
    "phase1MaxPerCycle": 2
  },
  "notifyEnabled": true,
  "notifyOwnerOpenid": "<接收人私聊 openid>",
  "notifyMaxChars": 1500
}
```

`dryRun: true` 时只探测、只写日志，不归档不删会话、也不过期删除原文和图片。

- `rawRetentionDays`（默认 30）：T0 群会话原文保留天数，超期删除。
- `imageRetentionDays`（默认 30）：生图保留天数，超期先删。
- `imageRetentionCount`（默认 200）：生图数量上限，超了从最老的删到不超过上限。
- `imageMaxTotalMB`（默认 512）：生图目录总字节上限，超了同样从最老的删。
- `imageDirs`（默认空）：生图目录列表；留空自动找 `<QQ 数据目录>/workspace` 下的 `generate/image`（含一层子目录），相对路径按 QQ 数据目录解析。
- `imageCleanAll`（默认 false）：只清生图插件自动命名的 `image-<时间>-*.png|jpg|webp`；设为 true 时连手动改名/其他图片一起纳入清理。
- `groupPendingGraceDays`（默认 15）：被踢/自退后保留会话的天数，到期仍未回群才归档删除。
- `pendingProbeHours`（默认 6）：待定期间每隔多少小时复探一次（否则 15 天里每轮都打 API）。
- `rememberOverrides`（默认见上）：给 dsh-remember 的参数守护表，空对象 `{}` 表示不守护。
- `notifyEnabled`（默认 true）：调度轮结束后是否自动把结果发 QQ。
- `notifyOwnerOpenid`（默认空）：接收通知的私聊 openid，**必须自己填**，留空则不发送。
- `notifyMaxChars`（默认 1500）：单条通知最大字数，超出截断。

## dsh-remember 参数守护

`dsh-remember` 的设置存在 `~/.dsh-memory/config.json` 的 `user` 覆盖层里。插件升级、或有人在设置页点「恢复默认」，这些键就会被抹掉，退回默认值——后果是会话只要闲着 1 小时就被提炼一次、一次喂进去上下文窗口的 70%、每轮最多 4 个会话，token 花得快，且群里闲聊也会被卷进跨会话记忆。

本插件每轮巡检对一遍，缺什么补什么，其余键一律不动：

| 键 | 默认 | 守护值 | 为什么 |
|---|---|---|---|
| `minRolloutIdleHours` | 1 | 24 | 空闲一天才值得提炼，避免同一会话边聊边重复提取 |
| `extractInputContextRatio` | 0.7 | 0.3 | 只喂 30% 上下文，压住长会话的输入成本 |
| `summaryTokenLimit` | 2500 | 1200 | 注入摘要每轮都进 prompt，压到 1200 |
| `phase2SuccessCooldownSeconds` | 3600 | 21600 | 合并阶段成功但没变化时，6 小时内不再跑 |
| `phase1MaxPerCycle` | 4 | 2 | 一轮最多提炼 2 个会话，避免瞬时并发烧 token |

写入是原子的（临时文件 + rename），改一次 `revision` 加一；`dryRun: true` 时只报告不写。结果在 `status` 的 `remember` 字段里。注意：dsh-remember 启动时只读一次配置，补写后要等它下次启动（或重启 DSH）才生效。

## 待定表

`<QQ 数据目录>/group-pending.json`（可用 `MEMORY_ARCHIVIST_PENDING` 改）记录被踢但还没到期的群：

```json
{
  "816EDEB4E0A44F71076CBF5D3743C890": {
    "sessionId": "session-…",
    "key": "qqbot:<appId>:group:816EDEB4…",
    "since": "2026-12-06T07:06:27.442Z",
    "t0": "2026-12-06-816EDEB4-515cbe0c.md",
    "nextProbeAt": "2026-12-06T13:06:27.442Z"
  }
}
```

想立刻结束等待（比如确认群已经不存在），把 `since` 改成 15 天前、`nextProbeAt` 改成过去，下一次巡检就会归档并删会话。

## T0 原文的 30 天过期

每次巡检开始时扫一遍 `<记忆库>/raw/sessions/`，按**文件名开头的日期**判断：
超过 `rawRetentionDays`（默认 30 天）的 `.md` 就删掉，并在 `<记忆库>/log.md` 追一条
`## [日期] forget | T0 原文过期清理（保留 N 天）`，列出删掉的文件——这是 `MEMORY.md`
里「raw/sessions 可过期删但要在 log.md 记录」的落地实现。

文件名不合 `YYYY-MM-DD-` 格式的一律不动。

## 生图清理（先按时间，再按数量与体积）

每次巡检会顺带扫一遍生图目录（默认 `<QQ 数据目录>/workspace/generate/image`），只处理生图插件自动命名的
`image-<ISO 时间>-<随机>.<png|jpg|jpeg|webp>`：

1. **按天数过期**：mtime 早于 `imageRetentionDays`（默认 30 天）的直接删。
2. **按数量**：剩余超过 `imageRetentionCount`（默认 200 张）时，从最老的开始删，删到不超过上限为止。
3. **按体积**：目录总字节超过 `imageMaxTotalMB`（默认 512 MB）时，同样从最老的删到 80% 以下。

三条规则共用一次排序（mtime 升序），命中哪条都只删最老的。其他文件一概不碰——想把手动命名的图也纳入，把
`imageCleanAll` 设成 `true`。清理结果写进插件日志，并在 `/status` 的 `images` 字段里给出
`dirs / count / bytes` 现状。

## 主动通知（调度轮自动发 QQ）

宿主的定时任务（schedule）会在会话里注入一条带 `[SCHEDULE REMINDER BATCH]` 标记的消息，本插件监听 `session/event` 识别这种轮次：

1. `agent/inbox/spliced` 里出现该标记 → 给这个会话记一笔「调度轮」
2. 收集本轮 `assistant/message` 的文本
3. `turn/end` 时取最后一条发出（最后一条过短时补上倒数第二条），然后清标记

约定与边界：

- 只转发调度轮，普通聊天不转发（没有标记，也就不存在误发）。
- 输出里带 `[SILENT]` 或 `【静默】` 时**不发**——例如余额充足时的巡检就该安静。
- 调度轮出错且没有输出时，发一条「定时任务执行出错：<code>: <message>」。
- 配置了 `notifyOwnerOpenid` 才会发送；发送失败只记日志，不影响归档。
- 也可以手动调 `POST /api/memory-archivist/notify`，body 是 `{"text":"..."}`，用于「这条结论也要让他看到」的兜底。

## 路由

- `GET  /api/memory-archivist/status` —— 配置、最近一次巡检、群列表、补丁状态、实际路径、通知开关
- `POST /api/memory-archivist/sweep` —— 立刻巡检一次
- `POST /api/memory-archivist/notify` —— 手动发一条 QQ 通知，body：`{"text":"要发的内容"}`

## 日志

默认写在 `<QQ 数据目录>/memory-archivist.log`，可用 `MEMORY_ARCHIVIST_LOG` 改。

## 安装

profile `package.json` 里以 `link:` 引入，并加进 `dsh.profile.bundles`：

```json
"dsh-housekeeper": "link:../../plugins/dsh-housekeeper"
```

源码改动后要**重启应用**才生效（ESM 模块缓存）；只改 `cordis.patch.yml` 会热重载 fiber，但不会重载模块代码。
