# dsh-memory-archivist

QQ 群会话「被解散/被踢」时的自动归档 + 删除，以及第三方插件补丁的启动自愈。

> **针对 `@tencent-connect/dsh-qqbot` 与 `dsh-plugin-memory` 优化**
>
> - 群会话映射直接读 `dsh-qqbot` 的 `model-prefs.json`（`qqbot:<appId>:group:<group_openid>`），探测复用它的 access_token 打 `GET /v2/groups/{openid}/info`；
> - 归档产物完全按 `dsh-plugin-memory` 的目录协议落盘（`raw/sessions/`、`groups/`、`log.md`，群页按 frontmatter 的 `group_openid` 索引）。
>
> 两个宿主插件都不装时本插件不报错、只是没东西可归档（会记一条 `no group sessions`）。
> 另有一处**可选**依赖：`dsh-plugin-session-cleaner` —— 没有 `sessionCleaner` 服务时只归档、不删会话。

## 它解决什么

QQ 解散群**不会**下发事件（只有被踢才推 `GROUP_DEL_ROBOT`），所以靠事件监听必然漏。
本插件每 N 分钟用 `GET /v2/groups/{openid}/info` 探测所有已绑定群：

- 群还在 → 不动
- 群没了（code 11255 / 304003 / 304014，或消息含「已注销/不存在」）→ 依次：
  1. 读该群会话全文，原样写进 `<记忆库>/raw/sessions/<日期>-<群8位>-<会话8位>.md`（T0）
  2. 在 `<记忆库>/groups/<群8位>-<群名>.md` 的「历史」里追加去噪明细（T1，群页按 frontmatter 的 `group_openid` 找，不靠文件名）
  3. 调 `sessionCleaner` 删掉会话
  4. 清掉 `model-prefs.json` 里的对应键

任一步失败 → 保留会话，只记 warn。**宁可留会话，也不静默丢记录。**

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
| `help-me-to-ask.skip-group-sessions` | dsh-help-me-to-ask index.js | 群会话跳过提问引导（群聊里没有卡片可点，会卡住整轮） |

写前备份 `<文件>.bak-memory-archivist`。结果在 `GET /api/memory-archivist/status` 的 `patches` 字段里。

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
  "rawRetentionDays": 30
}
```

`dryRun: true` 时只探测、只写日志，不归档不删会话、也不过期删除原文。

## T0 原文的 30 天过期

每次巡检开始时扫一遍 `<记忆库>/raw/sessions/`，按**文件名开头的日期**判断：
超过 `rawRetentionDays`（默认 30 天）的 `.md` 就删掉，并在 `<记忆库>/log.md` 追一条
`## [日期] forget | T0 原文过期清理（保留 N 天）`，列出删掉的文件——这是 `MEMORY.md`
里「raw/sessions 可过期删但要在 log.md 记录」的落地实现。

文件名不合 `YYYY-MM-DD-` 格式的一律不动。

## 路由

- `GET  /api/memory-archivist/status` —— 配置、最近一次巡检、群列表、补丁状态、实际路径
- `POST /api/memory-archivist/sweep` —— 立刻巡检一次

## 日志

默认写在 `<QQ 数据目录>/memory-archivist.log`，可用 `MEMORY_ARCHIVIST_LOG` 改。

## 安装

三种方式，任选其一（装完都要把 `dsh-memory-archivist` 加进 profile `package.json` 的 `dsh.profile.bundles`）：

```jsonc
// 1) 直接从 GitHub 装（推荐先试这个，不用等 npm）
"dsh-memory-archivist": "github:haidao128/dsh-plugin-"

// 2) 从 npm 装（发布之后）
"dsh-memory-archivist": "^0.1.0"

// 3) 本地开发用 link
"dsh-memory-archivist": "link:../../plugins/dsh-memory-archivist"
```

仓库根目录就是包根，所以 `github:` 这种写法不用带 `#path`。

源码改动后要**重启应用**才生效（ESM 模块缓存）；只改 `cordis.patch.yml` 会热重载 fiber，但不会重载模块代码。

## 发布

仓库带了 `.github/workflows/publish.yml`：在 GitHub Settings → Secrets 里配一个 `NPM_TOKEN`（npm 的 Automation token），然后打 tag 就会自动 `npm publish`：

```bash
git tag v0.1.0 && git push origin v0.1.0
```

也可以在能连 npm 的机器上手动发：`npm publish --access public`。
