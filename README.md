# dsh-housekeeper

> 0.2.0 起由 `dsh-memory-archivist` 改名为 `dsh-housekeeper`：功能不变，配置文件名、API 前缀与内部 id 仍沿用 `memory-archivist` 以保持兼容。

QQ 群会话「被解散 / 被踢 / 自己退群」时的自动归档，第三方插件补丁的启动自愈，以及审批双端同步（原 guard `approval-sync` 已迁入）。

被踢只是「先离开」，会话保留 15 天：期间拉回去就原地复活，到期还没回群才落盘归档并删除。

0.3.1 起还顺带做「调度轮通知」：定时任务（schedule）触发的那一轮结束后，把结果自动发到配置的 QQ 私聊——不用再让模型或人肉补发。

0.3.2 起静默判定加固：`[SILENT]`、`【静默】` 以及带 markdown/空白的变体都跳过；不止本插件的 notify，`dsh-qqbot` 自己的出站也会被补丁拦住。

0.6.0 起接管**审批双端同步**：原 `dsh-agent-guard` 的 `approval-sync` 核心 hook 迁入本插件（启动时通过 `typertGateway` / `approval` 服务安装），负责「QQ 先答时取消桌面端审批卡、桌面先答时通知 QQ 作废」的双端一致性；与 `qqbot.approval-dual` / `qqbot.approval-desktop-notice` 补丁配合工作。

> **针对 `@tencent-connect/dsh-qqbot` 与 `dsh-plugin-memory` 优化**
>
> - 群会话映射直接读 `dsh-qqbot` 的 `model-prefs.json`（`qqbot:<appId>:group:<group_openid>`），探测复用它的 access_token 打 `GET /v2/groups/{openid}/info`；
> - 归档产物完全按 `dsh-plugin-memory` 的目录协议落盘（`raw/sessions/`、`groups/`、`log.md`，群页按 frontmatter 的 `group_openid` 索引）。
>
> 两个宿主插件都不装时本插件不报错、只是没东西可归档（会记一条 `no group sessions`）。
> 另有一处**可选**依赖：`dsh-plugin-session-cleaner` —— 没有 `sessionCleaner` 服务时只归档、不删会话。

> **重启功能要填一个「主人 openid」**：装好后点右下角小鲸鱼 → 卡片底部「主人 openid」→ 先在 QQ 私聊里给机器人发一句话，再点「识别最近私聊」，点一条填进去保存即可。也可以自己打开 `<QQ_DATA_DIR>/model-prefs.json`，找 `qqbot:<appId>:c2c:<openid>` 键里最后那段。不填只影响 QQ 通知与「在 QQ 里说重启」，其他功能照常。
> **只支持官方 QQ 机器人**：openid 必须是官方 QQ bot 平台下发的私聊 openid；个人 QQ 号、NTQQ/NapCat 等第三方协议端的 openid 不适用。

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

| id | 目标插件 | 文件 | 已验证版本 | 作用 / 失配后的现象 |
|---|---|---|---|---|
| `qqbot.group-at-mention` | `@tencent-connect/dsh-qqbot` | `lib/gateway/middleware-setup.js` | 0.5.5 / 0.5.6 | QQ 纯文本 `@昵称` 也算提及本 bot。<br>失配后：群里 @ 机器人没反应（消息被 mentionGate 静默丢掉，日志无痕） |
| `qqbot.show-tool-errors` | `@tencent-connect/dsh-qqbot` | `lib/config.js` | 0.5.5 / 0.5.6 | 新增 `showToolErrors` 配置键（默认 false）。<br>失配后：工具报错会刷到 QQ |
| `qqbot.tool-error-gate` | `@tencent-connect/dsh-qqbot` | `lib/transport/outbound.js` | 0.5.5 / 0.5.6 | 工具失败结果默认不再推到 QQ。<br>失配后：`❌ 工具 xxx 执行失败` 会发到 QQ |
| `qqbot.silent-outbound-filter` | `@tencent-connect/dsh-qqbot` | `lib/transport/outbound.js` | 0.5.5 / 0.5.6 | 调度轮的静默标记（`[SILENT]`、`【静默】`）不推出站；只拦短文本，正常余额提醒照发。<br>失配后：QQ 里会出现 `[SILENT]` |
| `help-me-to-ask.skip-group-sessions` | `dsh-help-me-to-ask` | `index.js` | 1.0.5 | 群会话跳过提问引导（群里没有桌面卡片可点，会卡住整轮）。<br>失配后：群里 @ 之后要回桌面点「跳过」才回复 |
| `qqbot.persist-session-on-reuse` | `@tencent-connect/dsh-qqbot` | `lib/session/session-manager.js` | 0.5.5 / 0.5.6 | 复用内存会话时也把映射写回 `model-prefs.json`。<br>失配后：同一个群反复出现新会话（双会话/多会话） |
| `qqbot.approval-session-fallback` | `@tencent-connect/dsh-qqbot` | `lib/features/approval-channel.js` | 0.5.6 | 审批请求改用会话 id 找 QQ 记录（`agent.id` 不一定等于 sessionId）。<br>失配后：QQ 里点重启看不到审批卡，1ms 内直接返回 rejected |
| `qqbot.approval-dual` | `@tencent-connect/dsh-qqbot` | `lib/features/approval-channel.js` | 0.5.6 | 审批双端并行：QQ 点击卡和桌面/Web 审批弹窗同时等待，谁先有效回答算谁（QQ 先答会取消另一端弹出，桌面先答清理 QQ pending）。<br>失配后：QQ 审批通道重新独占 waterfall，桌面弹窗收不到审批请求 |
| `qqbot.approval-desktop-notice` | `@tencent-connect/dsh-qqbot` | `lib/features/approval-channel.js` | 0.5.6 | 桌面先答后往 QQ 发一条「审批卡已作废」通知（已批准/已拒绝 + 工具/命令）。<br>失配后：桌面点了同意/拒绝，QQ 卡还停在可点状态、没有作废提示 |
| `qqbot.housekeeper-approval-card` | `@tencent-connect/dsh-qqbot` | `lib/features/approval-channel.js` | 0.5.6 | 管家重启审批借用 qqbot 点击卡（`housekeeper/approval-card` 事件发「允许一次/拒绝」按钮消息，默认 60s 过期）。<br>失配后：QQ 里看不到管家重启审批卡 |
| `qqbot.housekeeper-approval-click` | `@tencent-connect/dsh-qqbot` | `lib/features/approval-channel.js` | 0.5.6 | 重启后内存会话表为空时，按钮点击用 `model-prefs` 会话映射兜底匹配 pending。<br>失配后：重启后点 QQ 审批按钮无反应 |
| `remember.skip-group-sessions` | `dsh-remember` | `lib/index.js` | 0.3.2 | 跨会话记忆提炼跳过 QQ 群会话（群里闲聊不进长期记忆，由本插件的 T0–T3 归档负责）。<br>失配后：群聊内容会被提炼进记忆库，费 token 又串味 |
| `memory.injection-marker` | `dsh-plugin-memory` | `lib/boot.js` | 0.22.0 | 记忆注入块开头加醒目标记「系统注入，不是用户发言」，降低模型把注入当用户消息的幻觉。<br>失配后：注入内容开头没有这行标记，幻觉概率回升 |

写前备份 `<文件>.bak-housekeeper`。结果在 `GET /api/memory-archivist/status` 的 `patches` 字段里，每项都带目标插件与版本对照（见下节）。

### 插件升级后，怎么判断补丁还对不对

补丁是照目标插件的源码结构写的，**插件一升级就可能失配**。所以每条补丁都绑了「目标插件 + 已验证版本」：

- `patches[]` 每项带四个字段：`plugin`（目标插件）、`pluginVersion`（当前装的版本）、`verified`（验证过的版本）、`versionState`（对照结论）。
- `versionState` 三种取值：
  - `verified` —— 当前版本在已验证列表里，锚点就是照它写的，放心；
  - `untested` —— 插件升到了没验证过的版本，锚点可能失配。启动日志会打一条告警，但**不会拦启动**；
  - `unknown` —— 读不到插件版本（没装 / 目录不对），这条补丁不会打。
- 到底有没有真打上，看同一项的 `status`：`already`（之前就打过，跳过）/ `applied`（这次刚打上）/ `anchor-mismatch`（锚点对不上，一个字没改）/ `missing-file`（目标文件不存在）/ `verify-failed`（写完了读回校验没通过）。

**升级后的检查顺序**：

1. 看 `versionState`：出现 `untested` 就说明目标插件升级了，先别慌 —— 多半锚点还能命中；
2. 再看 `status`：只有出现 `anchor-mismatch` 才是真失配，按「作用 / 失配后的现象」那一列去实测确认；
3. 要修：在 `lib/patches.js` 对应 `ops` 里补一个 `variants` 分支（新版本的锚点 + 同样的替换文本），再把新版本号加进该条的 `verified`。`variants` 就是为「同一处改动、不同版本形态」准备的，老版本分支留着不删；
4. 改完先拿假 profile 试跑（见本仓库的测试脚本），确认新锚点唯一命中、写回后 marker 校验通过，再重启应用。

**DSH / 目标插件升级后的硬项（2026-12-16 起）**：只看插件 `active` 与 engines 兼容不够——① 逐项核对 `patches`（`versionState` + `status`），手改文件不在 patches 里就查 `.bak-housekeeper` 备份和文件内 marker；② 关键功能真机点一遍，至少跑一次审批双端（桌面弹卡 + QQ 弹卡、桌面先答后 QQ 收到「审批卡已作废」通知）。不能用「插件 active」代替功能验收。

**为什么只告警不拦启动**：补丁是增强、不是必需。失配最坏是回到插件原行为（比如群里 @ 不响应），DSH 本体和私聊照常 —— 宁可少一个功能，也不能让应用起不来。

### 审批双端同步（原 guard 迁入）

- `lib/approval-sync.js` 在插件启动时通过 `ctx.inject(['typertGateway', 'approval'], ...)` 安装，日志写入 `[housekeeper] approval-sync installed=true`（服务缺失或接口不支持时 `installed=false`，不拦启动）。
- 包装 `typertGateway.startRemoteEvent` 记录 `pending ↔ request`，再包装 `approval.request`；任一回答结算后若仍有对应 pending，就调用 `cancelRemoteEvent` 让桌面客户端收到 cancel 帧关闭审批卡。
- 使用独立标记 `__dshHousekeeperApprovalSync`；若检测到旧 guard 包装标记 `__dshGuardApprovalSync` 则跳过重复包装。任何异常只记日志，不影响审批本身的返回值。
- 依赖 DSH 内部接口 `typertGateway.pendingRemoteEvents` / `cancelRemoteEvent`；DSH 升级后需复核。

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

## 重启开关（界面）

不用手动关窗口再开：点界面右下角的小鲸鱼 🐳 →「重启 DSH」，窗口会直接消失、一两秒后自己回来。命令行兜底在插件目录里跑 `node lib/restart-cli.mjs`（桌面不再放脚本）。

为什么不能让宿主自己退出：桌面版里宿主是 Electron 主进程的子进程，宿主一退出主进程就判定「应用意外停止」，弹「应用无法启动或已意外停止」。所以改成由**脱离进程树**的助手把整棵树结束掉再重开。

机制：

1. `POST /api/memory-archivist/restart` 先过安全闸：有 `running` 的 agent 或未完成的 job 就返回 409（带 `force` 可强制）
2. 写 plan 到 `~/.dsh-housekeeper/restart-plan.json`（宿主 pid、主进程 pid、动作 restart|quit、解释器、启动目标、环境、日志）
3. 用**计划任务**（`schtasks /create /run`）拉起 `lib/relaunch-helper.mjs`——任务由 Task Scheduler 启动，进程树独立于应用，后面 `taskkill /T` 杀不到它
4. 接口立刻返回 202；助手先等 1.2 秒让响应刷出去
5. 助手校验主进程映像确实是 `DeepSeek Harness.exe`（对不上就只结束宿主，不 /T 乱杀），然后 `taskkill /F /T <主进程>` 整树结束
6. 等旧进程消失、再 settle 1.5 秒让端口释放，按 plan 拉起应用；`action=quit` 到此为止
7. 拉起主程序时会**删掉 `ELECTRON_RUN_AS_NODE`**——宿主自己是靠这个变量以 node 模式跑的，留着会让主程序以 node 模式启动、没有窗口
8. 最后删掉临时计划任务、写状态到 `~/.dsh-housekeeper/restart-status.json`

脚本参数：直接运行 = 重启；`--force` 跳过安全闸；`--status` 只看状态；`--hard` 不走接口、直接杀主进程再启动（接口本身还没加载时用）。

边界：只做重启与关闭，不做更新、自动更新、开机自启或诊断包。有任务在跑时默认拒绝，避免把对话写坏。

## 界面里的重启开关（右下角小鲸鱼）

除了桌面脚本，应用界面右下角常驻一个 44px 的小鲸鱼浮标（`shell.overlay`，z-index 900），点开是一张卡片：

- 状态：当前阶段（见下面「状态机」）与一句话说明；失败的会显示错误。
- 版本：管家自己的版本号。
- 上次：上一次动作的结果。
- 定时重启：开关 + 周期 + 时间（见下节）。
- 「重启 DSH」按钮：走 `POST /api/housekeeper/restart`。

有 agent 在跑或 job 没完成时，接口回 409 `active-work`，卡片变成「还有 N 个任务在跑」+「仍然重启」——点后者带 `force:true` 强推。

卡片**不显示秒级计时**：打开时只拉一次状态，只有在 `pending/stopping/spawning` 这几个进行中的状态才每 2 秒刷新；点外部或按 Esc 收起。

前端是 `lib/client.js`，单文件 `window.__ModuleLoader__.load(...)` 格式，只 `require("react")`；注册到布局插槽 `shell.overlay`（id `housekeeper-restart`，order 20）。改动它同样要重启应用才生效。

## 设置主人 openid（卡片里直接填，0.5.7）

不用手改 json 了：打开右下角小鲸鱼，卡片底部就是「主人 openid」。

- 没配时显示「未配置」，下面一行提示；把私聊 openid 粘进输入框，点「保存」。
- 不知道 openid：点「识别最近私聊」，它列出 `model-prefs.json` 里所有的 `c2c` 会话（打码显示 + 最近活动时间）。**点一个只会填进输入框，不会自动保存**——防止把别人的私聊误认成主人。核对后再按「保存」。
- 保存后立刻生效，不用重启：`notifyOwnerOpenid` 会被原地更新，对应文件是 `<profile>/memory-archivist.json`（原子写，先写 `.tmp` 再 rename）。
- 清空输入框再保存 = 清除配置：QQ 通知不发，`restart_dsh` 返回 `not-configured`。
- 环境变量 `HOUSEKEEPER_OWNER_OPENID` 优先级更高，适合多台机器部署时覆盖配置文件。
- 状态接口不回显完整 openid：`/status` 里是 `notifyOwnerConfigured` + `notifyOwnerOpenidMasked`（前 4 … 后 4）。

对应接口：`GET /api/housekeeper/config`、`POST /api/housekeeper/config`、`POST /api/housekeeper/config/candidates`。

## 定时重启

**默认关闭**，不点就不会自动重启。

卡片里只有一个开关按钮：显示「开启定时重启」时点一下变开启；显示「关闭定时重启」时点一下变关闭，来回切换。旁边可选「每天 / 每周」、周几、时间。

- 开启状态下改时间或周期：立刻生效（自动提交）。
- 关闭状态下改时间或周期：只改界面上的值，等你点「开启定时重启」时一起提交。
- 关闭后 `next` 变 null，卡片底部显示「默认关闭，不会自动重启」；开启时显示「下次：MM-DD HH:MM」（本地时间，不带秒）。

存储：`~/.dsh-housekeeper/restart-schedule.json`，字段 `{enabled, mode, at, weekday, updatedAt, lastFiredAt}`。`at` 是 `HH:MM` 本地时间。

触发：到点由 scheduler 调 `restart({force:true, reason:"schedule", ticket})`——**定时是你自己定的，所以不因为「正好有任务在跑」而跳过**；如果当时确实在写东西，重启会打断它。0.5.11 起 scheduler 自己先签票（`issueTicket('schedule')`）再走接口；0.5.11 之前漏了签票，会被接口以 `needs-ticket` 拒绝（见 `memory-archivist.log` 的「定时重启未受理」）。

错过怎么办：应用关着或电脑休眠时到点的，不会补跑；下次启动重新 arm，按当前时间算下一次。`lastFiredAt` 只记录最后一次真正触发的时间。

## 在 QQ 里说「重启」：先弹审批卡

在 QQ 私聊里跟鱼鱼说「重启一下 DSH」，不会立刻重启——会先发一张 DSH 原生审批卡：

    🔐 执行审批
    🔧 工具: restart_dsh
    📝 重启 DSH 会中断正在跑的任务；只有你点「允许一次」才会执行
    👇 点击下方按钮确认是否允许执行

下面两个按钮「✅ 允许一次」「❌ 拒绝」。点允许才真正重启，拒绝就什么都不做。卡片由 `@tencent-connect/dsh-qqbot` 自带的 `ApprovalChannel` 渲染，管家只负责在工具里发起 `approval.request`。

为什么做成工具而不是路由：DSH 的审批只能在「打开的回合」里请求（`approval.request()` 在 turn 外直接抛错），只有工具执行处在回合内。批准后延迟 5 秒重启，留出回一句话的时间。

只在**主人私聊**里生效：工具会拿当前会话去 `model-prefs.json` 里对，只有 `qqbot:<appId>:c2c:<主人 openid>` 这一种会话放行；群聊、别人私聊、桌面本地会话一律直接拒绝，连审批卡都不弹。

### 审批策略：完全权限下也要能弹卡（0.5.5）

DSH 的权限档是「一个下拉绑两个开关」：沙箱模式 + 审批策略。内置的「完全权限」= `danger-full-access` + `never`，也就是**不弹任何审批**——`restart_dsh` 会立刻拿到 `rejected`，卡片根本发不出来。

要在完全权限下保留审批，用 profile 里自定义的第四档 `danger-full-access-ask`（写在 `<DSH_HOME>/profiles/<profile>/cordis.patch.yml` 末尾，`@deepseek-ai/dsh-permission-presets` 的 `config.presets`；默认 `DSH_HOME` 是 `~/.dsh`）：

| 下拉里显示的档位 | sandbox | approval |
|---|---|---|
| 只读 | read-only | ask |
| 工作区内修改 | workspace-write | ask |
| 完全权限 | danger-full-access | never |
| 完全权限（需审批） | danger-full-access | ask |

用法：重启应用 → 输入框上方下拉选「完全权限（需审批）」。

- **会话在创建时 pin 住权限档**：老会话不会自动切，要手动选一次；新建会话按 `defaultPreset` 来。
- 内外两个开关本来是分开的（`setSandboxMode` 与 `setApprovalPolicy` 各写各的），只是内置预设把它们打包成一个下拉，所以加一档并不会削弱沙箱。
- 怎么判断当前是不是 `never`：`restart_dsh` 返回 `decision: "rejected"`、1ms 内返回、QQ 里没有卡片——这就是审批被禁，不是卡片坏了。

## 重启要票：接口不认调用者（0.5.4）

**为什么有这个**：0.5.3 之前审批只长在 `restart_dsh` 工具上，而 `POST /api/housekeeper/restart` 是个裸接口。模型（或机器上任何进程）只要绕开工具直接 POST 一下，应用就重启了，审批卡等于摆设。2026-12-08 老大就是发现「我没点卡片，它怎么就重启了」。

现在的规则：

- `POST /restart` 和 `POST /shutdown` **必须带一次性票据**，请求头 `x-housekeeper-ticket` 或 body 里的 `ticket`；没有票、票过期、票用过了，一律 403 `needs-ticket`。
- 票只有三处能签：`restart_dsh` 审批通过后（kind=approval）、右下角按钮点下去时（kind=ui）、定时重启到点自己签（kind=schedule）。
- 票只存内存（`lib/restart/ticket.js`），60 秒过期、用一次就作废、进程重启即清空——不留长期后门。
- 界面按钮先 `POST /api/housekeeper/restart/ui-ticket` 换票；这个换票口校验来源像浏览器（0.5.9 起）：
  - 有 `Origin`/`Referer` 且指向本机回环地址 → 放行；`Sec-Fetch-Site: cross-site` 一律拒；
  - Electron 渲染进程发同源 POST 时常常既没 `Origin` 也没 `Referer`（被 no-referrer 挡了），此时认浏览器自带的 `Sec-Fetch-Site: same-origin`/`same-site` + `Sec-Fetch-Mode`；
  - 页面是自定义协议、`Origin: null` 时同样认 `Sec-Fetch-Mode`；
  - **DSH 桌面端实测（2026-12-08）会把 `Origin`/`Referer`/`Sec-Fetch-Site`/`Sec-Fetch-Dest` 全剥掉，只剩 `Sec-Fetch-Mode: cors`**（日志：`origin=- referer=- sec-fetch-site=- sec-fetch-mode=cors`），所以 0.5.10 起「只要有 `Sec-Fetch-Mode` 就放行」；
  - Node 里的 `fetch`/curl 不带任何 `Sec-Fetch-*`，仍然拿不到票。

> 说明：本机同权限，这道闸挡的是「随手 POST」，挡不住刻意伪造请求头。真要知道谁取过票，看日志里的来源头指纹。
  - 每次取票成功或被拒都会往日志写一行 `界面取票：origin=… referer=… sec-fetch-site=…`，排查「按钮点不动」先看这行。

顺带说明命令行兜底：`node lib/restart-cli.mjs` 拿不到票，接口会回 403，它就自动改成直接结束主进程再拉起（硬重启）。这是有意的——命令行是手动兜底，不该依赖插件状态机；界面里点小鲸鱼才是常态。

## 状态机

一次重启会依次经过下面几个状态，全部写在 `~/.dsh-housekeeper/restart-status.json`：

| 状态 | 含义 |
|---|---|
| `idle` | 没在重启，也没有上一次的结果 |
| `pending` | 接口已受理，plan 写好，助手还没接上 |
| `stopping` | 助手正在结束旧实例（校验映像名后 `taskkill /F /T`） |
| `spawning` | 旧实例已退出，新实例已拉起，正在等它就绪 |
| `ready` | 新实例的 `/api/memory-archivist/status` 已能访问（带 `waitedMs`、`origin`、`version`） |
| `launch-failed` | 拉起后 60 秒内没等到就绪（带 `error`、`lastOrigin`、`waitedMs`） |
| `failed` | 助手自身出错（读 plan、杀进程失败等） |
| `quitting` / `quit` | 只关闭不拉起的进行中 / 已完成 |

判定就绪的方式有两路，任一路通即可：新实例启动后自己回写 `state:"ready", by:"self"`；或者助手每 700ms 探 `<QQ 数据目录>/gui-url.txt`（要求文件 mtime 晚于拉起时间，避免探到旧死端口）并请求它的 `/api/memory-archivist/status`。

卡住了怎么看：`GET /api/housekeeper/restart/status` 的 `state` 停在 `spawning` 超过 60 秒，就是没就绪；去看日志里的 `[relaunch]` 行（默认 `<QQ 数据目录>/memory-archivist.log`），会写「已拉起 pid=…，等新实例就绪」「新实例就绪」「等新实例就绪超时」以及最后一次探测的地址。

开机自检：应用启动时会调 `reconcileRestartBoot()`。如果 status 是 10 分钟内留下的 `pending/stopping/spawning`（说明上次重启走到一半应用就起来了），就把它收尾成 `ready` 并补发一条 QQ 回执；如果是 `launch-failed/failed` 且还没通知过，补发一条失败提醒。这样即使没人打开页面，重启也会有结论。

## 路由

- `GET  /api/memory-archivist/status` —— 配置、最近一次巡检、群列表、补丁状态、实际路径、通知开关、重启开关状态
- `POST /api/memory-archivist/sweep` —— 立刻巡检一次
- `POST /api/memory-archivist/notify` —— 手动发一条 QQ 通知，body：`{"text":"要发的内容"}`
- `GET  /api/memory-archivist/restart/status` —— 重启开关状态（解释器、启动目标、上次 plan/结果）
- `POST /api/memory-archivist/restart` —— 重启应用，body：`{"force":false,"ticket":"<票>"}`；无票 403，受理 202，有任务在跑 409
- `POST /api/memory-archivist/shutdown` —— 只关闭，不拉起（同样要票）

界面用的新前缀（同一套服务，语义更清楚）：

- `GET  /api/housekeeper/restart/status` —— 状态机 + 定时 + 上次结果
- `POST /api/housekeeper/restart` —— 重启，body：`{"force":false,"waitIdle":false,"ticket":"<票>"}`；无票 403 / 202 受理 / 409 有活跃任务
- `POST /api/housekeeper/restart/ui-ticket` —— 界面按钮换票，只接受页面 JS 发起的请求（见上节判定），返回 `{"ok":true,"ticket":"…","expiresIn":60}`
- `POST /api/housekeeper/shutdown` —— 只关闭（要票）
- `GET  /api/housekeeper/schedule` —— 定时配置 + `text` + `next`
- `POST /api/housekeeper/schedule` —— 保存定时：`{"enabled":true,"mode":"daily","at":"04:00","weekday":1}`；`{"enabled":false}` 关闭；`at` 不是 HH:MM 回 400

## 日志

默认写在 `<QQ 数据目录>/memory-archivist.log`，可用 `MEMORY_ARCHIVIST_LOG` 改。

## 安装

profile `package.json` 里以 `link:` 引入，并加进 `dsh.profile.bundles`：

```json
"dsh-housekeeper": "link:../../plugins/dsh-housekeeper"
```

源码改动后要**重启应用**才生效（ESM 模块缓存）；只改 `cordis.patch.yml` 会热重载 fiber，但不会重载模块代码。

### 换台机器 / 别人安装，要自己填的三样

插件不写死任何人的安装路径和 openid，下面三项按需配置：

| 配置 | 在哪填 | 不填会怎样 |
|---|---|---|
| `notifyOwnerOpenid` | `<profile>/memory-archivist.json` | 归档、重启回执等通知都不发；`restart_dsh` 工具直接返回 `not-configured` 并禁用 |
| 主程序路径 | 环境变量 `DSH_APP_EXE`，或 `DSH_INSTALL_DIR`（会自动拼 `DeepSeek Harness.exe`） | 先从运行中的进程取 `ExecutablePath`，取不到就退回 `process.execPath`；都失败才会重启失败 |
| QQ 数据目录 | 环境变量 `QQ_DATA_DIR`（默认 `~/.dsh-qqbot`） | 读不到 `model-prefs.json`，判不出哪条会话是群/私聊，归档与来源闸都会跳过 |

`restart_dsh` 只认**主人私聊**：它的 openid 就是 `notifyOwnerOpenid`，没填就等于这个工具关着。

## 卸载与清理

本插件没有卸载钩子（`link:` 本地安装也不会触发）。卸载后留下的东西和清理方式：

- 重启/定时状态：`~/.dsh-housekeeper/`（`restart-plan.json`、`restart-status.json`、`restart-schedule.json`、`restart-helper.vbs`），可删；
- 插件配置：`<profile>/memory-archivist.json`（含 `notifyOwnerOpenid` 等），清理脚本不删，手动删；
- 记忆库与群归档：`~/.memory/` 与 `~/.memory/raw/sessions/` —— 用户数据，建议保留；要删请先确认；
- profile 登记（`package.json` 的 `dependencies`/`bundles`）、`node_modules` junction、插件源码目录：手动删。

插件自带预览/清理脚本（在插件目录下运行；自动探测 profile 目录，profile 名不是 desktop 也能用）：

```powershell
node scripts/uninstall-cleanup.mjs                           # 预览：只列会清什么
node scripts/uninstall-cleanup.mjs --yes                     # 执行：删重启状态目录 + 插件日志
node scripts/uninstall-cleanup.mjs --yes --restore-patches   # 同时把 .bak-housekeeper 备份还原回第三方插件
```

- `--yes` 会删重启状态目录和 `~/.dsh-qqbot/memory-archivist.log`；
- `--restore-patches` 把补丁自愈写进第三方插件的改动（QQ 插件 4 处 + dsh-remember 1 处，对应 `.bak-housekeeper` 备份）还原成原文，并删掉备份文件。

建议顺序：`npm remove dsh-housekeeper` → 删插件源码目录 → 跑清理脚本（带 `--restore-patches`）→ 重启 DSH。
QQ 插件若被本插件打过补丁（见「补丁自愈」），用 `--restore-patches` 还原最干净；不还原也行——重装 QQ 插件同样能覆盖，补丁失配只影响对应功能，不会拦启动。
