/**
 * dsh-housekeeper（原 dsh-memory-archivist）—— 宿主半
 *
 * 职责：群会话要消失之前的那一段
 *   1. 巡检已绑定的 QQ 群会话，看群还在不在（GET /v2/groups/{openid}/info）
 *   2. 群没了（被踢 / 解散）→ T0 原文落 raw/sessions/，摘要追加进 groups/<openid8>-<群名>.md
 *   3. 落盘成功后才删会话（sessionCleaner），并清掉 model-prefs.json 的映射
 *   4. 顺手做 node_modules 补丁的启动自愈（锚点不匹配就跳过并记日志，绝不拦启动）
 *
 * 只 import node: 内置模块 —— link: 安装时裸包名解析不到，依赖一律从 Cordis 上下文拿。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// 版本号从 package.json 读，避免每次发版忘同步（status 里展示用）
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()

import { repairPatches } from './patches.js'
import { checkProactiveDelivery } from './config-guard.js'
import { createNotifier } from './notify.js'
import { createScheduleGuard } from './schedule-guard.js'
import { installRestart, reconcileRestartBoot } from './restart.js'
import { createRestartApi } from './restart/routes.js'
import { startScheduler } from './restart/schedule.js'
import { installRestartTool } from './restart/tool.js'
import { ticketFrom, NEEDS_TICKET } from './restart/ticket.js'
import { createSettingsApi, maskOpenid } from './settings.js'
import { installApprovalSync } from './approval-sync.js'

export const name = 'memory-archivist'

// 仅用于本地测试脚本直接 import 源码时检查纯函数；对宿主无副作用
export const __test = { pruneImages, imageStats, resolveImageDirs, listImages, guardRememberConfig, readRememberFile }

export const inject = ["webServer"]

const API_PREFIX = '/api/memory-archivist'
const envPath = (name, fallback) => {
  const value = process.env[name]
  return typeof value === 'string' && value !== '' ? value : fallback
}
const DSH_HOME = envPath('DSH_HOME', path.join(os.homedir(), '.dsh'))

/** 支持 ~ 前缀；不认识的路径原样返回 */
function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/** 记忆库根目录：跟随 dsh-plugin-memory 的 memory.json 配置，没有配置就用默认 ~/.memory */
function memoryRoot() {
  const fromEnv = process.env.MEMORY_ARCHIVIST_MEMORY
  if (typeof fromEnv === 'string' && fromEnv !== '') return expandHome(fromEnv)
  try {
    const raw = JSON.parse(readFileSync(path.join(DSH_HOME, 'memory.json'), 'utf8'))
    const dir = raw?.memoryDir
    if (typeof dir === 'string' && dir.trim() !== '') return expandHome(dir.trim())
  } catch { /* 没配置就回落到默认 */ }
  return path.join(os.homedir(), '.memory')
}

const MEMORY_ROOT = memoryRoot()
const RAW_DIR = envPath('MEMORY_ARCHIVIST_RAW', path.join(MEMORY_ROOT, 'raw', 'sessions'))
const GROUPS_DIR = envPath('MEMORY_ARCHIVIST_GROUPS', path.join(MEMORY_ROOT, 'groups'))
const QQ_DATA_DIR = envPath('MEMORY_ARCHIVIST_QQ_DATA', path.join(os.homedir(), '.dsh-qqbot'))
const PREFS_FILE = envPath('MEMORY_ARCHIVIST_PREFS', path.join(QQ_DATA_DIR, 'model-prefs.json'))
const LOG_FILE = envPath('MEMORY_ARCHIVIST_LOG', path.join(QQ_DATA_DIR, 'memory-archivist.log'))
/** 待定表：被踢/自退的群先保留会话，宽限期过了才归档删除 */
const PENDING_FILE = envPath('MEMORY_ARCHIVIST_PENDING', path.join(QQ_DATA_DIR, 'group-pending.json'))

const DEFAULTS = Object.freeze({
  enabled: true,
  dryRun: true,
  sweepMinutes: 5,
  firstSweepDelaySec: 60,
  probeGroups: true,
  maxPerSweep: 5,
  rawRetentionDays: 30,
  /** 生图保留：超过这么多天先删 */
  imageRetentionDays: 30,
  /** 生图保留：数量上限，超了从最老的删到 80% */
  imageRetentionCount: 200,
  /** 生图保留：目录总字节上限（MB），超了同样从最老的删 */
  imageMaxTotalMB: 512,
  /** 生图目录，留空自动找 <QQ_DATA_DIR>/workspace 下的 generate/image；相对路径按 QQ_DATA_DIR 解析 */
  imageDirs: [],
  /** 连手动改名/非 image-* 命名的图片也一起纳入清理（默认 false，只清生图插件自动命名的） */
  imageCleanAll: false,
  /** 被踢/自退后保留会话的宽限期（天），到期仍未回群才归档删除 */
  groupPendingGraceDays: 15,
  /** 待定期间每隔多少小时才探测一次，避免 15 天里每 5 分钟打一次 API */
  pendingProbeHours: 6,
  /**
   * dsh-remember 的参数守护：这些键在 ~/.dsh-memory/config.json 的 user 层里
   * 缺失或被改回默认时，巡检会自动补回。空对象 = 不守护。
   * 取值理由见 decisions/plugin-memory-coordination.md（v3）：群聊不进跨会话记忆、
   * 空闲 24h 才提炼、输入只喂 30%、摘要压到 1200 token、一轮最多 2 个会话。
   */
  rememberOverrides: {
    minRolloutIdleHours: 24,
    extractInputContextRatio: 0.3,
    summaryTokenLimit: 1200,
    phase2SuccessCooldownSeconds: 21600,
    phase1MaxPerCycle: 2,
  },
  /** 定时任务跟随：目标会话被删/重建后，自动把任务改绑到 QQ 私聊工作区的当前会话 */
  scheduleFollow: true,
  /** 定时任务跟随的工作区路径；留空 = <home>/.dsh-qqbot/workspace（自动推导） */
  qqWorkspace: '',
  /** 主动通知：定时任务那一轮结束后，把结果自动发到老大 QQ 私聊 */
  notifyEnabled: true,
  /** 通知发给谁：接收人私聊 openid，必须自己填；留空则不发送 */
  notifyOwnerOpenid: '',
  /** 单条通知的最大字数（超出截断），避免 QQ 拒收 */
  notifyMaxChars: 1500,
})

function nowIso() { return new Date().toISOString() }

/** 当前 profile 目录：优先 DSH_PROFILE_DIR，否则在 DSH_HOME/profiles 下找带 cordis.patch.yml 的那个 */
function profileDir() {
  const fromEnv = process.env.DSH_PROFILE_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const base = path.join(DSH_HOME, 'profiles')
  const preferred = path.join(base, 'desktop')
  if (existsSync(path.join(preferred, 'cordis.patch.yml'))) return preferred
  try {
    for (const name of readdirSync(base)) {
      const candidate = path.join(base, name)
      if (existsSync(path.join(candidate, 'cordis.patch.yml'))) return candidate
    }
  } catch { /* 目录不存在就用默认值，让上层报 missing */ }
  return preferred
}

function configPath() { return path.join(profileDir(), 'memory-archivist.json') }

/** QQ 凭据始终读真实 profile 的 cordis.patch.yml（测试可单独覆盖） */
function qqProfileDir() { return envPath('MEMORY_ARCHIVIST_QQ_PROFILE', profileDir()) }

function log(line) {
  const text = nowIso() + ' ' + line
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true })
    appendFileSync(LOG_FILE, text + '\n')
  } catch { /* 日志写不进去不影响主流程 */ }
  return text
}

function loadConfig() {
  const base = { ...DEFAULTS }
  try {
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    for (const key of Object.keys(DEFAULTS)) {
      if (raw[key] !== undefined) base[key] = raw[key]
    }
  } catch { /* 没有配置文件就用默认值 */ }
  return base
}

/** T0 原文过期清理：按文件名里的日期，超过 rawRetentionDays 天就删，并在记忆 log.md 记一笔 */
function pruneRawSessions(conf, reporter) {
  const say = typeof reporter === 'function' ? reporter : (line) => log(line)
  const out = { scanned: 0, removed: [], dryRun: (conf && conf.dryRun) === true }
  let names = []
  try { names = readdirSync(RAW_DIR) } catch { return out }
  const days = Math.max(1, Number(conf && conf.rawRetentionDays) || 30)
  const cutoff = Date.now() - days * 86400000
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const m = /^(\d{4})-(\d{2})-(\d{2})-/.exec(name)
    if (m === null) continue
    out.scanned += 1
    const day = Date.parse(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00Z')
    if (!Number.isFinite(day) || day >= cutoff) continue
    if (out.dryRun === true) { out.removed.push(name); continue }
    try {
      rmSync(path.join(RAW_DIR, name), { force: true })
      out.removed.push(name)
    } catch (error) {
      say('raw 过期删除失败 ' + name + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  if (out.removed.length > 0) {
    say('[raw] 过期 T0 清理 ' + out.removed.length + ' 个' + (out.dryRun ? '（dryRun，未删）' : '') + '：' + out.removed.join(', '))
    if (out.dryRun !== true) appendMemoryLog(out.removed, days, say)
  }
  return out
}

/** 按记忆库协议在 log.md 追一条 forget 记录 */
function appendMemoryLog(removed, days, say) {
  try {
    const file = path.join(MEMORY_ROOT, 'log.md')
    const day = nowIso().slice(0, 10)
    const lines = ['', '## [' + day + '] forget | T0 原文过期清理（保留 ' + days + ' 天）', '']
    for (const name of removed) lines.push('- 删除 raw/sessions/' + name)
    appendFileSync(file, lines.join('\n') + '\n')
  } catch (error) {
    if (typeof say === 'function') say('写记忆 log.md 失败: ' + (error instanceof Error ? error.message : String(error)))
  }
}

/** 生图目录候选：默认找 <QQ_DATA_DIR>/workspace 下的 generate/image（含一层子目录），也可用 imageDirs 显式指定 */
function resolveImageDirs(conf) {
  const configured = Array.isArray(conf && conf.imageDirs) ? conf.imageDirs : []
  if (configured.length > 0) {
    return configured.map((dir) => {
      const text = String(dir)
      return path.isAbsolute(text) ? expandHome(text) : path.join(QQ_DATA_DIR, text)
    })
  }
  const out = []
  const workspace = path.join(QQ_DATA_DIR, 'workspace')
  const tryAdd = (dir) => {
    try {
      if (statSync(dir).isDirectory() && !out.includes(dir)) out.push(dir)
    } catch { /* 不存在就跳过 */ }
  }
  tryAdd(path.join(workspace, 'generate', 'image'))
  try {
    for (const entry of readdirSync(workspace, { withFileTypes: true })) {
      if (entry.isDirectory()) tryAdd(path.join(workspace, entry.name, 'generate', 'image'))
    }
  } catch { /* 工作区不存在就算了 */ }
  return out
}

/** 只认生图插件的命名：image-<ISO 时间>-<随机>.<ext>，别人的文件一律不碰 */
const IMAGE_FILE_RE = /^image-\d{4}-\d{2}-\d{2}T.*\.(png|jpe?g|webp)$/i

function listImages(dirs, cleanAll = false) {
  const anyImage = /\.(png|jpe?g|webp)$/i
  const files = []
  for (const dir of dirs) {
    let names = []
    try { names = readdirSync(dir) } catch { continue }
    for (const name of names) {
      if (!(cleanAll === true ? anyImage : IMAGE_FILE_RE).test(name)) continue
      const file = path.join(dir, name)
      try {
        const st = statSync(file)
        if (st.isFile()) files.push({ file, name, size: st.size, mtime: st.mtimeMs })
      } catch { /* 单个文件读不到就跳过 */ }
    }
  }
  return files.sort((a, b) => a.mtime - b.mtime)
}

function imageStats(conf) {
  const dirs = resolveImageDirs(conf)
  const files = listImages(dirs, conf && conf.imageCleanAll === true)
  return { dirs, count: files.length, bytes: files.reduce((sum, item) => sum + item.size, 0) }
}

/**
 * 生图保留策略：先按天数过期，再看数量与目录总体积；任一超限就按 mtime 从最老的删到上限的 80%。
 * 只处理 image-<ISO 时间>-*.png|jpg|webp，其他文件不动；dryRun 只报告不删。
 */
function pruneImages(conf, reporter) {
  const say = typeof reporter === 'function' ? reporter : (line) => log(line)
  const out = { dirs: [], scanned: 0, bytes: 0, removed: [], kept: 0, dryRun: (conf && conf.dryRun) === true }
  const dirs = resolveImageDirs(conf)
  out.dirs = dirs
  if (dirs.length === 0) return out
  const files = listImages(dirs, conf && conf.imageCleanAll === true)
  out.scanned = files.length
  out.bytes = files.reduce((sum, item) => sum + item.size, 0)
  if (files.length === 0) return out

  const days = Math.max(1, Number(conf && conf.imageRetentionDays) || 30)
  const maxCount = Math.max(1, Number(conf && conf.imageRetentionCount) || 200)
  const maxBytes = Math.max(1, Number(conf && conf.imageMaxTotalMB) || 512) * 1024 * 1024
  const targetCount = Math.max(1, Math.floor(maxCount * 0.8))
  const targetBytes = Math.floor(maxBytes * 0.8)
  const cutoff = Date.now() - days * 86400000
  const drop = new Set()
  for (const item of files) if (item.mtime < cutoff) drop.add(item.file)

  const remaining = files.filter((item) => !drop.has(item.file))
  let bytes = remaining.reduce((sum, item) => sum + item.size, 0)
  let index = 0
  while (index < remaining.length && (remaining.length - index > maxCount || bytes > maxBytes)) {
    bytes -= remaining[index].size
    drop.add(remaining[index].file)
    index += 1
    if (remaining.length - index <= targetCount && bytes <= targetBytes) break
  }

  for (const item of files) {
    if (!drop.has(item.file)) continue
    if (out.dryRun === true) { out.removed.push(item.name); continue }
    try {
      rmSync(item.file, { force: true })
      out.removed.push(item.name)
    } catch (error) {
      say('生图删除失败 ' + item.name + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  out.kept = files.length - out.removed.length
  if (out.removed.length > 0) {
    say('[images] 生图清理 ' + out.removed.length + ' 张（保留 ' + out.kept + ' 张 / ' + Math.round(out.bytes / 1024) + ' KB）' + (out.dryRun ? '（dryRun，未删）' : ''))
  }
  return out
}

/** model-prefs.json 里 qqbot:<appId>:group:<group_openid> → sessionId */
function listGroupSessions() {
  let prefs
  try {
    prefs = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
  } catch {
    return []
  }
  const ids = prefs && prefs.sessionIds
  if (ids === undefined || ids === null || typeof ids !== 'object') return []
  const out = []
  for (const [key, sessionId] of Object.entries(ids)) {
    const m = /^qqbot:([^:]+):group:(.+)$/.exec(key)
    if (m === null) continue
    if (typeof sessionId !== 'string' || sessionId === '') continue
    out.push({ key, appId: m[1], groupOpenid: m[2], sessionId })
  }
  return out
}

/** 清掉 model-prefs.json 里的某个群映射 */
function clearPrefsKey(key) {
  try {
    const prefs = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
    if (!prefs || !prefs.sessionIds || prefs.sessionIds[key] === undefined) return false
    delete prefs.sessionIds[key]
    writeFileSync(PREFS_FILE + '.tmp', JSON.stringify(prefs, null, 2))
    writeFileSync(PREFS_FILE, readFileSync(PREFS_FILE + '.tmp'))
    return true
  } catch {
    return false
  }
}

/** 从 profile 的 cordis.patch.yml 取 appId/appSecret（只用于换 token，不落日志） */
function readQqCredentials() {
  let text
  try {
    text = readFileSync(path.join(qqProfileDir(), 'cordis.patch.yml'), 'utf8')
  } catch {
    return null
  }
  const appId = /appId:\s*["\x27]?([0-9A-Za-z]+)["\x27]?/.exec(text);
  const secret = /appSecret:\s*["\x27]?([0-9A-Za-z]+)["\x27]?/.exec(text);
  if (appId === null || secret === null) return null
  return { appId: appId[1], appSecret: secret[1] }
}

async function fetchJson(url, init) {
  const res = await fetch(url, init)
  let body = null
  try { body = await res.json() } catch { /* 非 JSON */ }
  return { status: res.status, body }
}

async function getAccessToken(creds) {
  const { status, body } = await fetchJson('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: creds.appId, clientSecret: creds.appSecret }),
  })
  const token = body && body.access_token
  if (status !== 200 || typeof token !== 'string' || token === '') {
    return { ok: false, message: String((body && body.message) || ('HTTP ' + status)) }
  }
  return { ok: true, token, expiresIn: (body && body.expires_in) || 0 }
}

/** 被移出群：QQ 返回 11293「鉴权失败，机器人非群成员」 */
const KICKED_CODES = new Set([11293, 304003, 304014])
/** 群被解散/注销：11255「请求的资源不存在(用户/群已注销)」 */
const DISSOLVED_CODES = new Set([11255])

/**
 * 200=群还在；kicked=被踢/自己退群（会话要先保留）；dissolved=群已解散（可立即归档）；
 * unknown=探测失败，不动手（宁可留着也不误删）。
 */
async function probeGroup(token, groupOpenid) {
  const url = 'https://api.sgroup.qq.com/v2/groups/' + groupOpenid + '/info'
  const { status, body } = await fetchJson(url, { headers: { Authorization: 'QQBot ' + token } })
  if (status === 200) return { state: 'alive' }
  const code = body && body.code
  const message = String((body && body.message) || '')
  if (DISSOLVED_CODES.has(code) || /已注销|注销|不存在|not exist/i.test(message)) return { state: 'gone', kind: 'dissolved', code, message }
  if (KICKED_CODES.has(code) || /非群成员|not in (the )?group|kicked/i.test(message)) return { state: 'gone', kind: 'kicked', code, message }
  return { state: 'unknown', code, message: message || ('HTTP ' + status) }
}

/** 按 frontmatter 的 group_openid 找群页，不靠文件名 */
function findGroupPage(groupOpenid) {
  try {
    for (const entry of readdirSync(GROUPS_DIR)) {
      if (!entry.endsWith('.md')) continue
      const full = path.join(GROUPS_DIR, entry)
      const head = readFileSync(full, 'utf8').slice(0, 2000)
      if (head.includes('group_openid: ' + groupOpenid)) return full
    }
  } catch { /* 目录不存在 */ }
  return null
}

/** 读待定表：{ <group_openid>: { sessionId, key, since, t0, nextProbeAt } } */
function readPending() {
  try {
    const raw = JSON.parse(readFileSync(PENDING_FILE, 'utf8'))
    return raw && typeof raw === 'object' && Array.isArray(raw) === false ? raw : {}
  } catch { return {} }
}

function writePending(map) {
  try {
    mkdirSync(path.dirname(PENDING_FILE), { recursive: true })
    writeFileSync(PENDING_FILE, JSON.stringify(map, null, 2))
    return true
  } catch (error) {
    log('写待定表失败：' + (error instanceof Error ? error.message : String(error)))
    return false
  }
}

/** dsh-remember 的覆盖配置：~/.dsh-memory/config.json，结构 { user, revision } */
function rememberConfigPath() {
  return envPath('MEMORY_ARCHIVIST_REMEMBER_CONFIG', path.join(os.homedir(), '.dsh-memory', 'config.json'))
}

function readRememberFile() {
  const file = rememberConfigPath()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const user = parsed && typeof parsed === 'object' && parsed.user && typeof parsed.user === 'object' && !Array.isArray(parsed.user)
      ? parsed.user
      : {}
    return { file, user, revision: parsed && typeof parsed.revision === 'number' ? parsed.revision : 1 }
  } catch {
    return { file, user: {}, revision: 1 }
  }
}

/**
 * 守护 dsh-remember 的参数。它的设置页只写 user 覆盖层，插件升级或误点「恢复默认」
 * 都会把这些键抹掉；这里每轮巡检对一遍，缺什么补什么，其余键一律不动。
 * dryRun 时只报告不写。
 */
function guardRememberConfig(config, report) {
  const wanted = config.rememberOverrides
  const result = { file: rememberConfigPath(), applied: [], current: {}, dryRun: config.dryRun === true }
  if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) return result
  const entries = Object.entries(wanted)
  if (entries.length === 0) return result
  const loaded = readRememberFile()
  result.current = { ...loaded.user }
  const patch = {}
  for (const [key, value] of entries) {
    if (loaded.user[key] !== value) {
      patch[key] = value
      result.applied.push(key)
    }
  }
  if (result.applied.length === 0) return result
  if (config.dryRun === true) {
    report('remember 参数待补：' + result.applied.join(', ') + '（dryRun 未写）')
    return result
  }
  const next = { user: { ...loaded.user, ...patch }, revision: loaded.revision + 1 }
  try {
    mkdirSync(path.dirname(loaded.file), { recursive: true })
    const tmp = loaded.file + '.tmp-housekeeper'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
    renameSync(tmp, loaded.file)
    report('remember 参数已补：' + result.applied.map((k) => k + '=' + String(patch[k])).join(', '))
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    report('remember 参数写入失败：' + result.error)
  }
  return result
}

function hoursLater(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString()
}

function createState() {
  return { startedAt: nowIso(), lastSweepAt: null, lastSweepResult: null, sweeps: 0, lastError: null }
}

export function apply(ctx) {
  const logger = ctx.logger || console
  const config = loadConfig()
  const state = createState()

  // 启动自愈：node_modules 里的补丁（QQ 插件升级会覆盖）
  let patchResults = []
  try {
    patchResults = repairPatches(qqProfileDir())
  } catch (error) {
    patchResults = [{ id: 'all', status: 'error', error: error instanceof Error ? error.message : String(error) }]
  }

  const cleaner = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('sessionCleaner') : undefined
    } catch {
      return undefined
    }
  }

  const report = (line) => {
    log(line)
    try { if (logger && logger.info) logger.info('[housekeeper] ' + line) } catch { /* 无所谓 */ }
  }

  // 主动通知：调度轮（schedule 触发）结束自动发 QQ；普通聊天不转发
  const notifier = createNotifier({
    config,
    report,
    deps: { readQqCredentials, getAccessToken },
  })
  ctx.on('session/event', notifier.onSessionEvent)

  // 审批双端同步（原 guard 迁入）：QQ 先答时主动取消桌面端审批卡。
  try {
    ctx.inject(['typertGateway', 'approval'], (scope) => {
      try {
        const ok = installApprovalSync(scope, report)
        report('approval-sync installed=' + ok)
      } catch (error) {
        report('approval-sync failed: ' + (error instanceof Error ? error.message : String(error)))
      }
    })
  } catch (error) {
    report('approval-sync inject failed: ' + (error instanceof Error ? error.message : String(error)))
  }

  // 定时任务跟随：任务目标会话被删/重建后，自动改绑到 QQ 私聊工作区的当前会话
  if (config.scheduleFollow !== false) {
    const scheduleGuard = createScheduleGuard({ ctx, report, config, notify: (text) => notifier.sendOwner(text) })
    ctx.effect(() => {
      try {
        scheduleGuard.start()
      } catch (error) {
        report('定时任务跟随启动失败：' + (error instanceof Error ? error.message : String(error)))
      }
      return () => scheduleGuard.dispose()
    }, 'housekeeper.schedule-guard')
  }

  // 重启 / 关闭开关：界面右下角小鲸鱼走 /api/housekeeper/*；命令行兜底 restart-cli.mjs 走 /api/memory-archivist/restart
  const restartService = installRestart({ ctx, log: report, qqDataDir: QQ_DATA_DIR })

  // restart_dsh 工具：模型在 QQ 回合里调用，先走 DSH 审批（QQ 卡片按钮），批准才重启
  ctx.effect(() => {
    const dispose = installRestartTool({ ctx, service: restartService, qqDataDir: QQ_DATA_DIR, ownerOpenid: () => config.notifyOwnerOpenid, log: report })
    return () => { try { dispose() } catch { /* 注销失败无所谓 */ } }
  }, 'housekeeper.restart-tool')

  // 把上一次还没收尾的重启写成 ready（新实例自己最清楚起没起来），并补一条 QQ 回执。
  // 放在这里而不是等第一次 HTTP 请求：没人开页面的时候也要能收尾。
  try {
    restartService.rememberOrigin()
    const settled = reconcileRestartBoot({
      notify: (text) => notifier.sendOwner(text),
    })
    if (settled.handled) report('重启收尾：' + settled.state + (settled.waitedMs ? '（' + Math.round(settled.waitedMs) + 'ms）' : ''))
  } catch (error) {
    report('重启收尾失败：' + (error instanceof Error ? error.message : String(error)))
  }

  // 配置护栏：externalTurns 是「桌面回复别推 QQ」的唯一闸，字段改名或配置被改回都会静默复发。
  // 只在启动时查，坏了发一条 QQ；正常只记日志，不打扰。
  try {
    checkProactiveDelivery({
      profileDir: qqProfileDir(),
      log: report,
      notify: (text) => notifier.sendOwner(text),
    })
  } catch (error) {
    report('配置护栏检查失败：' + (error instanceof Error ? error.message : String(error)))
  }

  // 地址可能比插件启动晚到（webServer 绑定端口之后 DSH_WEB_URL 才稳定）：
  // 过几秒再补一次，别让 status 里的 origin 一直空着。
  for (const delay of [8000, 20000]) {
    try {
      const timer = setTimeout(() => { try { restartService.rememberOrigin() } catch { /* 忽略 */ } }, delay)
      if (timer && typeof timer.unref === 'function') timer.unref()
    } catch { /* 忽略 */ }
  }

  // 定时重启：进程启动时 arm 一次，改了排程由路由重新 arm
  const scheduler = startScheduler({ service: restartService, log: report })
  ctx.effect(() => {
    try {
      const next = scheduler.arm()
      if (next) report('定时重启已排程：' + restartService.schedule().text + '，下次 ' + next.toISOString())
    } catch (error) {
      report('定时重启排程失败：' + (error instanceof Error ? error.message : String(error)))
    }
    return () => scheduler.clear()
  }, 'housekeeper.scheduler')

  async function sweepOnce(reason) {
    const started = Date.now()
    const result = { reason, at: nowIso(), raw: { scanned: 0, removed: [], dryRun: config.dryRun === true }, images: { scanned: 0, removed: [], dryRun: config.dryRun === true }, remember: { applied: [], dryRun: config.dryRun === true }, groups: [], archived: 0, pending: 0, recovered: 0, skipped: 0, errors: [] }
    try { result.raw = pruneRawSessions(config, report) } catch (error) {
      result.errors.push('raw: ' + (error instanceof Error ? error.message : String(error)))
    }
    try { result.images = pruneImages(config, report) } catch (error) {
      result.errors.push('images: ' + (error instanceof Error ? error.message : String(error)))
    }
    try { result.remember = guardRememberConfig(config, report) } catch (error) {
      result.errors.push('remember: ' + (error instanceof Error ? error.message : String(error)))
    }
    const groups = listGroupSessions()
    report('sweep(' + reason + ') 开始：' + groups.length + ' 个群会话，dryRun=' + config.dryRun)
    if (groups.length === 0) {
      result.ms = Date.now() - started
      state.sweeps += 1; state.lastSweepAt = nowIso(); state.lastSweepResult = result
      return result
    }

    let tokenInfo = { ok: false, message: 'probeGroups=false' }
    if (config.probeGroups) {
      const creds = readQqCredentials()
      tokenInfo = creds === null
        ? { ok: false, message: 'cordis.patch.yml 里找不到 appId/appSecret' }
        : await getAccessToken(creds)
      if (!tokenInfo.ok) result.errors.push('token: ' + tokenInfo.message)
    }

    const batch = groups.slice(0, Math.max(1, Number(config.maxPerSweep) || 5))
    const pendingMap = readPending()
    const graceDays = Math.max(1, Number(config.groupPendingGraceDays) || 15)
    const graceMs = graceDays * 86400000
    const probeHours = Math.max(1, Number(config.pendingProbeHours) || 6)
    for (const item of batch) {
      const row = { groupOpenid: item.groupOpenid, sessionId: item.sessionId, state: 'unknown', action: 'none', page: findGroupPage(item.groupOpenid) }
      if (tokenInfo.ok !== true) {
        result.skipped += 1; result.groups.push(row); continue
      }
      try {
        const probe = await probeGroup(tokenInfo.token, item.groupOpenid)
        row.state = probe.state + (probe.kind ? '/' + probe.kind : '')
        const pend = pendingMap[item.groupOpenid]

        // ① 群还在：之前标过待定就说明又被拉回去了，取消标记、原会话继续用
        if (probe.state === 'alive') {
          if (pend) {
            delete pendingMap[item.groupOpenid]
            writePending(pendingMap)
            row.action = 'recovered'
            result.recovered += 1
            report('群 ' + item.groupOpenid + ' 已恢复（重新进群），取消待定标记，会话 ' + item.sessionId + ' 继续用')
          } else {
            result.skipped += 1
          }
          result.groups.push(row)
          continue
        }
        if (probe.state !== 'gone') { result.skipped += 1; result.groups.push(row); continue }

        // ② 群解散：群已经没了，立刻归档 + 删会话
        if (probe.kind === 'dissolved') {
          row.action = config.dryRun ? 'would-archive' : 'archiving'
          result.groups.push(row)
          if (config.dryRun) {
            report('[dryRun] 群 ' + item.groupOpenid + ' 已注销（' + (probe.code || '') + '），会归档并删会话 ' + item.sessionId)
            continue
          }
          const done = await archiveAndDelete(item, probe, cleaner())
          row.action = done.ok ? 'archived+deleted' : 'failed'
          if (done.ok) {
            result.archived += 1
            if (pend) { delete pendingMap[item.groupOpenid]; writePending(pendingMap) }
          } else result.errors.push(item.groupOpenid + ': ' + done.reason)
          continue
        }

        // ③ 被踢 / 自己退群：先落 T0、标待定，会话保留；宽限期过了还没回群才归档删除
        result.groups.push(row)
        if (!pend) {
          if (config.dryRun) {
            row.action = 'would-stage-t0'
            report('[dryRun] 群 ' + item.groupOpenid + ' 已不在（' + (probe.code || '') + '），会先存 T0 并保留会话')
            continue
          }
          const staged = await stageT0(item)
          pendingMap[item.groupOpenid] = {
            sessionId: item.sessionId,
            key: item.key,
            since: nowIso(),
            t0: staged.path === null ? null : path.basename(staged.path),
            nextProbeAt: hoursLater(probeHours),
          }
          writePending(pendingMap)
          row.action = 'staged-t0(会话保留)'
          result.pending += 1
          report('群 ' + item.groupOpenid + ' 已不在（' + (probe.code || 'kicked') + '）：T0 ' + (staged.path === null ? '写盘失败' : '已存') + '，会话保留，' + graceDays + ' 天后复查')
          continue
        }

        const sinceMs = Date.parse(pend.since) || 0
        const nowMs = Date.now()
        if (nowMs < sinceMs + graceMs) {
          const nextProbe = Date.parse(pend.nextProbeAt || '')
          if (Number.isFinite(nextProbe) && nextProbe > nowMs) {
            row.action = 'pending-wait'
            result.skipped += 1
            continue
          }
          pend.nextProbeAt = hoursLater(probeHours)
          writePending(pendingMap)
          row.action = 'pending-wait'
          result.skipped += 1
          const leftDays = Math.max(1, Math.ceil((sinceMs + graceMs - nowMs) / 86400000))
          report('群 ' + item.groupOpenid + ' 仍在待定（还剩 ' + leftDays + ' 天），' + probeHours + ' 小时后再看')
          continue
        }

        // ④ 宽限期已满，仍未回群：按 T0→T1→删会话收尾
        row.action = config.dryRun ? 'would-archive' : 'archiving'
        if (config.dryRun) {
          report('[dryRun] 群 ' + item.groupOpenid + ' 待定已满 ' + graceDays + ' 天，会归档并删会话 ' + item.sessionId)
          continue
        }
        const done = await archiveAndDelete(item, probe, cleaner())
        row.action = done.ok ? 'archived+deleted' : 'failed'
        if (done.ok) {
          result.archived += 1
          delete pendingMap[item.groupOpenid]
          writePending(pendingMap)
        } else result.errors.push(item.groupOpenid + ': ' + done.reason)
      } catch (error) {
        result.errors.push(item.groupOpenid + ': ' + (error instanceof Error ? error.message : String(error)))
      }
    }

    result.ms = Date.now() - started
    state.sweeps += 1; state.lastSweepAt = nowIso(); state.lastSweepResult = result
    report('sweep(' + reason + ') 结束：归档 ' + result.archived + '，跳过 ' + result.skipped + '，错误 ' + result.errors.length + '，耗时 ' + result.ms + 'ms')
    return result
  }

  /** 被踢/自退时只做 T0：读原文落 raw/sessions，不写群页、不删会话 */
  async function stageT0(item) {
    const service = cleaner()
    if (service === undefined || service === null) return { path: null, reason: 'sessionCleaner 不可用' }
    let transcript
    try {
      transcript = await service.read(item.sessionId)
    } catch (error) {
      return { path: null, reason: (error instanceof Error ? error.message : String(error)) }
    }
    if (!transcript || transcript.ok !== true) {
      return { path: null, reason: String((transcript && transcript.error) || '会话不可读') }
    }
    const file = writeRawSession(item, transcript)
    return { path: file, reason: file === null ? 'T0 写盘失败' : '' }
  }

  async function archiveAndDelete(item, probe) {
    const service = cleaner()
    if (service === undefined || service === null) {
      return { ok: false, reason: 'sessionCleaner 不可用' }
    }
    let transcript
    try {
      transcript = await service.read(item.sessionId)
    } catch (error) {
      return { ok: false, reason: (error instanceof Error ? error.message : String(error)) }
    }
    if (!transcript || transcript.ok !== true) {
      const msg = String((transcript && transcript.error) || '会话不可读')
      if (/not ?found|ENOENT|does not exist|不存在/i.test(msg)) {
        clearPrefsKey(item.key)
        return { ok: true, reason: '会话早就不在了，已清理映射' }
      }
      return { ok: false, reason: '会话不可读：' + msg }
    }
    const rawPath = writeRawSession(item, transcript)
    const pagePath = appendToGroupPage(item, transcript, probe, rawPath)
    if (rawPath === null || pagePath === null) return { ok: false, reason: '归档写盘失败' }
    let deleted
    try {
      deleted = await service.delete([item.sessionId], {})
    } catch (error) {
      return { ok: false, reason: '删除失败：' + (error instanceof Error ? error.message : String(error)) }
    }
    if (!deleted || deleted.ok !== true) return { ok: false, reason: '删除失败：' + String((deleted && deleted.error) || 'unknown') }
    clearPrefsKey(item.key)
    report('已归档 ' + item.groupOpenid + ' → ' + path.basename(rawPath) + ' / ' + path.basename(pagePath) + '，会话已删');
    return { ok: true }
  }

  function rawFileName(item, day) {
    const short = item.sessionId.replace(/^session-/, '').slice(0, 8)
    return day + '-' + item.groupOpenid.slice(0, 8) + '-' + short + '.md'
  }

  function writeRawSession(item, transcript) {
    try {
      mkdirSync(RAW_DIR, { recursive: true })
      const day = nowIso().slice(0, 10)
      const file = path.join(RAW_DIR, rawFileName(item, day))
      if (existsSync(file)) return file
      const lines = []
      lines.push('---')
      lines.push('title: 群会话原文 ' + item.groupOpenid.slice(0, 8))
      lines.push('date: ' + day)
      lines.push('type: raw')
      lines.push('group_openid: ' + item.groupOpenid)
      lines.push('session_id: ' + item.sessionId)
      lines.push('session_title: ' + String(transcript.title || ''))
      lines.push('archived_at: ' + nowIso())
      lines.push('messages: ' + (Array.isArray(transcript.messages) ? transcript.messages.length : 0))
      lines.push('---', '')
      const messages = Array.isArray(transcript.messages) ? transcript.messages : []
      messages.forEach((msg, index) => {
        if (index > 0 && index % 500 === 0) lines.push('', '<!-- seg ' + (index / 500) + ' -->', '')
        const who = msg.role === 'user' ? '对方' : '鱼鱼'
        const time = typeof msg.time === 'number' ? new Date(msg.time).toISOString() : ''
        lines.push('**' + who + '**' + (time === '' ? '' : '（' + time + '）') + '：' + String(msg.text || '').replace(/\r/g, ''))
        lines.push('')
      })
      writeFileSync(file, lines.join('\n'))
      return file
    } catch (error) {
      report('写 T0 失败：' + (error instanceof Error ? error.message : String(error)))
      return null
    }
  }

  function appendToGroupPage(item, transcript, probe, rawPath) {
    try {
      mkdirSync(GROUPS_DIR, { recursive: true })
      const short = item.groupOpenid.slice(0, 8)
      let page = findGroupPage(item.groupOpenid)
      const messages = Array.isArray(transcript.messages) ? transcript.messages : []
      const rawName = rawPath === null || rawPath === undefined ? '（T0 写盘失败）' : path.basename(rawPath)
      const all = messages.map((msg) => {
        const who = msg.role === 'user' ? '对方' : '鱼鱼'
        const time = typeof msg.time === 'number' ? new Date(msg.time).toTimeString().slice(0, 5) : ''
        return '- ' + time + ' ' + who + '：' + String(msg.text || '').replace(/\s+/g, ' ').slice(0, 400)
      })
      // T1：去噪明细。短群只留一行指向 T0；超预算的长群明细留在 T0，等 digest 提炼成 T2。
      const DETAIL_BUDGET = 24 * 1024
      let detail
      if (messages.length <= 20) {
        const head = all.slice(0, 5).join('\n')
        detail = '- 共 ' + messages.length + ' 条，原文见 raw/sessions/' + rawName
        if (head !== '') detail += '\n' + head + (all.length > 5 ? '\n- ……' : '')
      } else if (all.join('\n').length > DETAIL_BUDGET) {
        detail = [
          '- 共 ' + messages.length + ' 条，超过单页预算，明细留在 raw/sessions/' + rawName,
          '- 待精修：下次 digest 时按 T2 模板提炼（核心结论 / 已确认信息 / 未解决问题）',
          '',
          all.slice(0, 5).join('\n'),
          '- ……',
          all.slice(-5).join('\n'),
        ].join('\n')
      } else {
        detail = all.join('\n')
      }
      const section = [
        '',
        '### ' + nowIso().slice(0, 16).replace('T', ' ') + ' · 群失效（' + (probe.code || 'gone') + '）自动归档',
        '',
        '- 会话：' + item.sessionId + '（' + messages.length + ' 条）',
        '- 原标题：' + String(transcript.title || ''),
        '',
        detail === '' ? '（无消息）' : detail,
        '',
      ].join('\n')
      if (page === null) {
        page = path.join(GROUPS_DIR, short + '-待命名.md')
        const head = [
          '---',
          'title: 群 ' + short,
          'date: ' + nowIso().slice(0, 10),
          'type: group',
          'salience: 2',
          'summary: QQ 群 ' + short + '（群名待补）：自动归档的会话摘要。',
          'group_openid: ' + item.groupOpenid,
          '---',
          '',
          '# ' + short,
          '',
          '## 群档案',
          '',
          '- group_openid：' + item.groupOpenid,
          '- 群名：（待补）',
          '',
          '## 长期结论',
          '',
          '_（T3，一行一条）_',
          '',
          '## 历史',
          '',
        ].join('\n')
        writeFileSync(page, head + section)
      } else {
        appendFileSync(page, section)
      }
      return page
    } catch (error) {
      report('写群页失败：' + (error instanceof Error ? error.message : String(error)))
      return null
    }
  }

  let timer = null
  ctx.effect(() => {
    if (config.enabled !== true) {
      report('已禁用（config.enabled=false），不启动巡检')
      return () => {}
    }
    const delay = Math.max(5, Number(config.firstSweepDelaySec) || 60) * 1000
    const interval = Math.max(1, Number(config.sweepMinutes) || 5) * 60 * 1000
    const kick = setTimeout(() => {
      void sweepOnce('startup').catch((error) => {
        state.lastError = String(error); report('启动巡检异常：' + (error instanceof Error ? error.message : String(error)))
      })
      timer = setInterval(() => {
        void sweepOnce('timer').catch((error) => {
          state.lastError = String(error); report('定时巡检异常：' + (error instanceof Error ? error.message : String(error)))
        })
      }, interval)
      if (timer && timer.unref) timer.unref()
    }, delay)
    if (kick && kick.unref) kick.unref()
    report('已启动：每 ' + config.sweepMinutes + ' 分钟巡检，首次 ' + config.firstSweepDelaySec + 's 后，dryRun=' + config.dryRun)
    return () => {
      clearTimeout(kick)
      if (timer !== null) clearInterval(timer)
    }
  }, 'memory-archivist.sweeper')

  const readJsonBody = (req) => new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 200000) { reject(new Error('body too large')); req.destroy() }
    })
    req.on('end', () => { try { resolve(raw === '' ? null : JSON.parse(raw)) } catch (error) { reject(error) } })
    req.on('error', reject)
  })

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload, null, 2)
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(body)
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const route = (req.url || '/').split('?')[0].slice(API_PREFIX.length) || '/'
      // 浏览器/CLI 请求的 Host 头就是当前真实端口：DSH 每次重启端口都会变，靠这个把 gui-url.txt 校准回来
      const hostHeader = req.headers && req.headers.host
      const reqOrigin = typeof hostHeader === 'string' && hostHeader !== '' ? 'http://' + hostHeader : null
      try {
        if (route === '/status' && req.method === 'GET') {
          restartService.rememberOrigin(reqOrigin)
          const groups = listGroupSessions().map((item) => ({
            groupOpenid: item.groupOpenid,
            sessionId: item.sessionId,
            page: findGroupPage(item.groupOpenid),
          }))
          return sendJson(res, 200, {
            ok: true,
            version: PKG_VERSION,
            pending: readPending(),
            // 不对外回显完整 openid：只给「配了没有」和打码值，界面要改就重新输
            config: Object.assign({}, config, {
              notifyOwnerOpenid: '',
              notifyOwnerConfigured: String(config.notifyOwnerOpenid || '').trim() !== '',
              notifyOwnerOpenidMasked: maskOpenid(config.notifyOwnerOpenid),
            }),
            patches: patchResults,
            state,
            groups,
            images: imageStats(config),
            remember: { ...readRememberFile(), wanted: config.rememberOverrides },
            paths: {
              memory: MEMORY_ROOT,
              raw: RAW_DIR,
              groups: GROUPS_DIR,
              qqData: QQ_DATA_DIR,
              log: LOG_FILE,
              config: configPath(),
              profile: profileDir(),
            },
            cleaner: cleaner() === undefined ? 'missing' : 'ok',
            notify: { enabled: config.notifyEnabled !== false, pending: notifier.pendingCount() },
            restart: restartService.status(),
          })
        }
        if (route === '/sweep' && req.method === 'POST') {
          const result = await sweepOnce('manual')
          return sendJson(res, 200, { ok: true, result })
        }
        if (route === '/restart/status' && req.method === 'GET') {
          restartService.rememberOrigin(reqOrigin)
          return sendJson(res, 200, restartService.status())
        }
        if (route === '/restart' && req.method === 'POST') {
          restartService.rememberOrigin(reqOrigin)
          let payload = null
          try { payload = await readJsonBody(req) } catch { return sendJson(res, 400, { ok: false, error: 'invalid json' }) }
          const ticket = ticketFrom(req, payload)
          if (ticket === '') return sendJson(res, 403, NEEDS_TICKET)
          const result = await restartService.restart({
            force: payload && payload.force === true,
            reason: typeof payload?.reason === 'string' ? payload.reason : 'legacy',
            ticket,
          })
          return sendJson(res, result.ok ? 202 : (result.error && result.error.code === 'needs-ticket' ? 403 : 409), result)
        }
        if (route === '/shutdown' && req.method === 'POST') {
          restartService.rememberOrigin(reqOrigin)
          let payload = null
          try { payload = await readJsonBody(req) } catch { payload = null }
          const ticket = ticketFrom(req, payload)
          if (ticket === '') return sendJson(res, 403, NEEDS_TICKET)
          const result = await restartService.shutdown({ force: payload && payload.force === true, ticket })
          return sendJson(res, result.ok ? 202 : (result.error && result.error.code === 'needs-ticket' ? 403 : 409), result)
        }
        if (route === '/notify' && req.method === 'POST') {
          let payload = null
          try { payload = await readJsonBody(req) } catch { return sendJson(res, 400, { ok: false, error: 'invalid json' }) }
          const text = payload && typeof payload.text === 'string' ? payload.text.trim() : ''
          if (text === '') return sendJson(res, 400, { ok: false, error: 'text required' })
          const result = await notifier.sendOwner(text)
          return sendJson(res, result.ok ? 200 : 502, result)
        }
        return sendJson(res, 404, { ok: false, error: 'not found' })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'memory-archivist.routes')

  // 新前缀 /api/housekeeper/*：重启 / 状态 / 定时排程。
  // 旧的 /api/memory-archivist/restart 继续保留（桌面脚本和已有 client 还在用），两边走同一个 service。
  const HOUSEKEEPER_PREFIX = '/api/housekeeper'
  const restartApi = createRestartApi({ service: restartService, scheduler, readJsonBody, sendJson, log: report })
  const settingsApi = createSettingsApi({
    configPath: configPath(),
    config,
    modelPrefsPath: PREFS_FILE,
    sessionsDir: path.join(DSH_HOME, 'sessions'),
    readJsonBody,
    sendJson,
    log: report,
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: HOUSEKEEPER_PREFIX,
    handler: async (req, res) => {
      const route = (req.url || '/').split('?')[0].slice(HOUSEKEEPER_PREFIX.length) || '/'
      const hostHeader = req.headers && req.headers.host
      const reqOrigin = typeof hostHeader === 'string' && hostHeader !== '' ? 'http://' + hostHeader : null
      try {
        restartService.rememberOrigin(reqOrigin)
        if (await settingsApi(route, req, res)) return
        if (await restartApi(route, req, res)) return
        return sendJson(res, 404, { ok: false, error: 'not found' })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'housekeeper.routes')

  for (const item of patchResults) {
    const tail = item.pluginVersion ? '  [' + (item.plugin || '?') + ' ' + item.pluginVersion + ']' : ''
    // 没装的插件：补丁自然找不到文件，属于正常，不刷日志
    if (item.status === 'missing-file' && item.plugin) {
      const pluginDir = path.join(qqProfileDir(), 'node_modules', ...item.plugin.split('/'))
      if (!existsSync(pluginDir)) continue
    }
    // 插件升级过：补丁未必还适配。只告警，不拦启动；真对不上会在下面记 anchor-mismatch。
    if (item.versionState === 'untested')
      report('补丁 ' + item.id + ' 未在该版本验证过' + tail + '（已验证 ' + ((item.verified || []).join(' / ') || '无') + '），锚点失配需复核')
    if (item.status !== 'already') report('补丁 ' + item.id + ' → ' + item.status + (item.error ? '（' + item.error + '）' : '') + tail)
  }
  report('已加载 v' + PKG_VERSION + '：dryRun=' + config.dryRun + '，每 ' + config.sweepMinutes + ' 分钟巡检，待定宽限 ' + config.groupPendingGraceDays + ' 天，生图上限 ' + config.imageRetentionCount + ' 张 / ' + config.imageRetentionDays + ' 天，remember 守护 ' + Object.keys(config.rememberOverrides || {}).length + ' 项')
}
