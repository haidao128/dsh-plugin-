/**
 * 定时任务跟随 v2：绑住「QQ 私聊的当前会话」，并在任务被连坐删后留一份快照。
 *
 * 背景：DSH 的 schedule target 是硬编码 sessionId；QQ 私聊 /new 后新会话建立、
 * 旧会话还在磁盘上，旧逻辑只把「目标目录消失」的任务改绑，于是换会话时任务不跟。
 * 归档旧会话时 DSH 会把该会话名下的定时任务一并删掉（workspace/session-stop →
 * schedule.stopSessionTasks），管家来不及救。
 *
 * 本模块：
 *   A. 跟随：读 QQ 插件的 model-prefs.json，取当前私聊会话（kind === 'c2c'）。
 *      prefs 指向的会话一旦存活，就把仍挂在「旧私聊会话」上的任务改绑过去；
 *      群会话（prefs 里 kind === 'group'）永远不碰。
 *   B. 快照：每轮扫描把 active 任务完整定义写到 schedule-backup.json；
 *      发现备份里有、DSH 里已经没了的任务（被归档连坐删），发一条 QQ 提醒
 *      （同一任务只提醒一次；老大要重建时照着备份重建）。
 *
 * 边界：
 *   - 只动 target.kind === 'session' 且不属于任何群会话的任务；
 *   - 改绑走 ctx.get('schedule').edit（DSH 官方服务），不直接写 storages；
 *   - schedule 服务不可用（老版 DSH）时只记日志，不影响管家主流程；
 *   - 只 import node: 内置模块（link: 安装时裸包名解析不到）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_QQ_WORKSPACE = path.join(os.homedir(), '.dsh-qqbot', 'workspace')
const SWEEP_INTERVAL_MS = 10 * 60 * 1000
const START_DELAY_MS = 3000
const SESSION_FILE = 'session.v4.jsonl.zstd'
const SESSION_DIR_PREFIX = 'session-'

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.dsh')
}

/** QQ 数据目录（与 index.js 的 MEMORY_ARCHIVIST_QQ_DATA 一致） */
function qqDataDir() {
  const fromEnv = process.env.MEMORY_ARCHIVIST_QQ_DATA
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.dsh-qqbot')
}

function prefsPath() {
  const fromEnv = process.env.MEMORY_ARCHIVIST_PREFS
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(qqDataDir(), 'model-prefs.json')
}

function backupPath() {
  const fromEnv = process.env.MEMORY_ARCHIVIST_SCHEDULE_BACKUP
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(qqDataDir(), 'schedule-backup.json')
}

function statePath() {
  const fromEnv = process.env.MEMORY_ARCHIVIST_SCHEDULE_STATE
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(qqDataDir(), 'schedule-guard-state.json')
}

/** 工作区路径 → 会话目录 slug（规则与 DSH 一致：连续的非字母数字压成一个横线，点和横线保留） */
export function workspaceSlug(dir) {
  return String(dir).replace(/[^\w.]+/g, '-')
}

function sessionsRoot() { return path.join(dshHome(), 'sessions') }

function mtime(file) {
  try { return statSync(file).mtimeMs } catch { return 0 }
}

/** 找 QQ 私聊工作区对应的会话目录：先 slug 精确匹配，再模糊匹配（qqbot + workspace）兜底 */
export function findWorkspaceSessionsDir(workspacePath) {
  let dirs = []
  try {
    dirs = readdirSync(sessionsRoot(), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return null
  }
  const root = sessionsRoot()
  const exact = '--' + workspaceSlug(workspacePath) + '--'
  if (dirs.includes(exact)) return path.join(root, exact)
  const fuzzy = dirs.filter((name) => name.includes('qqbot') && name.includes('workspace'))
  if (fuzzy.length === 0) return null
  fuzzy.sort((a, b) => mtime(path.join(root, b)) - mtime(path.join(root, a)))
  return path.join(root, fuzzy[0])
}

/** 列出目录里仍然有效的会话（session 目录存在且会话文件在），按最近写入倒序 */
export function listLiveSessions(sessionsDir) {
  const out = []
  let entries = []
  try {
    entries = readdirSync(sessionsDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(SESSION_DIR_PREFIX)) continue
    const file = path.join(sessionsDir, entry.name, SESSION_FILE)
    if (!existsSync(file)) continue
    // 目录名本身就是 DSH 的 sessionId（带 session- 前缀）；不要切片，否则 schedule.edit 会报 target Session does not exist。
    out.push({ id: entry.name, at: mtime(file) })
  }
  out.sort((a, b) => b.at - a.at)
  return out
}

/**
 * 读 QQ 插件的会话映射（model-prefs.json 的 sessionIds）：
 * key 形如 qqbot:{appId}:{kind}:{peerId}，kind = c2c（私聊）/ group（群聊）。
 * 返回 { c2c: string[], group: string[] }，值按 JSON 里出现顺序排列。
 */
export function readPrefsSessionIds(file = prefsPath()) {
  const out = { c2c: [], group: [] }
  let raw = null
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return out
  }
  const map = raw && typeof raw.sessionIds === 'object' && raw.sessionIds !== null ? raw.sessionIds : {}
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== 'string' || !value.startsWith(SESSION_DIR_PREFIX)) continue
    const parts = key.split(':')
    const kind = parts.length >= 3 ? parts[2] : ''
    if (kind === 'c2c') out.c2c.push(value)
    else if (kind === 'group') out.group.push(value)
  }
  return out
}

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function writeJsonAtomic(file, value) {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** 任务 → 快照条目（只留重建要用的字段） */
function snapshotTask(task) {
  const target = task && task.target && typeof task.target === 'object'
    ? { kind: task.target.kind, sessionId: task.target.sessionId }
    : null
  return {
    id: task.id,
    title: task.title || '',
    prompt: task.prompt || '',
    kind: task.kind || '',
    rrule: task.rrule || '',
    scheduledAt: task.scheduledAt || '',
    target,
    status: task.status || '',
    updatedAt: task.updatedAt || '',
  }
}

/**
 * 装到宿主上：返回 { start, dispose, sweep }。
 * start() 调一次即可（内部会防重入）；dispose() 清掉定时器。
 * notify(text) 可选：任务被连坐删时发 QQ 提醒；不传就只写日志。
 */
export function createScheduleGuard({ ctx, report, config, notify, scheduleIntervalMs = SWEEP_INTERVAL_MS }) {
  const say = (line) => { try { report(line) } catch { /* 日志失败无所谓 */ } }
  const eventCleanup = []
  let timer = null
  let disposed = false
  let running = false

  function service() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('schedule') : undefined
    } catch {
      return undefined
    }
  }

  function short(id) {
    const text = String(id || '')
    return text.length > 18 ? text.slice(0, 18) + '…' : text
  }

  async function listAll(schedule) {
    const items = []
    let offset = 0
    for (let page = 0; page < 20; page++) {
      const result = await schedule.list({ limit: 100, offset })
      const batch = Array.isArray(result && result.items) ? result.items : []
      items.push(...batch)
      offset += batch.length
      if (batch.length === 0 || offset >= Number(result && result.total)) break
    }
    return items
  }

  async function sweep(reason) {
    if (disposed || running) return
    const schedule = service()
    if (!schedule || typeof schedule.list !== 'function' || typeof schedule.edit !== 'function') {
      say('定时任务跟随：schedule 服务不可用，跳过（' + reason + '）')
      return
    }
    running = true
    try {
      const workspacePath = typeof config.qqWorkspace === 'string' && config.qqWorkspace.trim() !== ''
        ? config.qqWorkspace.trim()
        : DEFAULT_QQ_WORKSPACE
      const sessionsDir = findWorkspaceSessionsDir(workspacePath)
      if (!sessionsDir) {
        say('定时任务跟随：没找到 QQ 工作区会话目录（' + workspacePath + '），跳过')
        return
      }
      const live = listLiveSessions(sessionsDir)
      const liveIds = new Set(live.map((session) => session.id))
      const prefs = readPrefsSessionIds()
      const groupIds = new Set(prefs.group)
      const prefId = prefs.c2c.length > 0 ? prefs.c2c[prefs.c2c.length - 1] : ''
      const prefLive = prefId !== '' && liveIds.has(prefId)
      const state = readJsonFile(statePath()) || {}
      const lastC2c = typeof state.c2cSessionId === 'string' ? state.c2cSessionId : ''

      // 跟随目标：优先 prefs 里的当前私聊会话（必须存活）；
      // prefs 会话还没创建（/new 后没发消息）时保持旧私聊会话不动；
      // 首次运行取最近一个不是群会话的存活会话。
      let followTarget = ''
      if (prefLive) followTarget = prefId
      else if (lastC2c !== '' && liveIds.has(lastC2c)) followTarget = lastC2c
      else if (lastC2c === '') {
        const nonGroup = live.filter((session) => !groupIds.has(session.id))
        followTarget = nonGroup.length > 0 ? nonGroup[0].id : ''
      }

      const tasks = await listAll(schedule)
      const active = tasks.filter((task) => task && task.status === 'active')
      const sessionTasks = active.filter((task) => task.target && task.target.kind === 'session')

      // A. 跟随改绑：失效目标 / 旧私聊会话 / 首次运行的其他私聊会话
      const movable = followTarget === ''
        ? []
        : sessionTasks.filter((task) => {
          const sid = String(task.target.sessionId)
          if (sid === followTarget || groupIds.has(sid)) return false
          if (!liveIds.has(sid)) return true
          if (lastC2c !== '' && sid === lastC2c) return true
          if (lastC2c === '' && !groupIds.has(sid)) return true
          return false
        })
      let rebound = 0
      for (const task of movable) {
        const title = String(task.title || task.id)
        try {
          const result = await schedule.edit({ id: task.id, action: 'update', patch: { target: { kind: 'session', sessionId: followTarget } } })
          if (result && (result.code === 'schedule_not_found' || result.code === 'schedule_conflict')) {
            say('定时任务跟随：' + title + ' 改绑冲突（' + result.code + '），下次再试')
            continue
          }
          rebound += 1
          say('定时任务跟随：' + title + ' 已从 ' + short(task.target.sessionId) + ' 改绑到 ' + short(followTarget) + '（' + reason + '）')
        } catch (error) {
          say('定时任务跟随：' + title + ' 改绑失败：' + (error instanceof Error ? error.message : String(error)))
        }
      }
      if (rebound > 0) say('定时任务跟随：本轮改绑 ' + rebound + ' 个任务（' + reason + '）')

      // B. 任务快照 + 连坐删检测
      const backup = readJsonFile(backupPath()) || {}
      const previous = Array.isArray(backup.tasks) ? backup.tasks.filter((item) => item && typeof item.id === 'string') : []
      const currentIds = new Set(active.map((task) => task.id))
      const kept = previous.filter((item) => !currentIds.has(item.id))
      const remembered = new Set(Array.isArray(state.lostNotified) ? state.lostNotified : [])
      const lost = kept.filter((item) => !remembered.has(item.id))
      if (lost.length > 0) {
        const titles = lost.slice(0, 5).map((item) => String(item.title || item.id)).join('、')
        const more = lost.length > 5 ? ' 等 ' + lost.length + ' 个' : ''
        const text = '定时任务不见了：' + titles + more + '。多半是旧会话归档时被连坐删的，备份还在，要重建回我一声。'
        say(text)
        if (typeof notify === 'function') {
          void Promise.resolve()
            .then(() => notify(text))
            .then((result) => {
              if (result && result.ok === false) say('定时任务丢失提醒发送失败：' + (result.message || 'unknown'))
            })
            .catch((error) => say('定时任务丢失提醒发送失败：' + (error instanceof Error ? error.message : String(error))))
        }
        for (const item of lost) remembered.add(item.id)
      }
      for (const id of [...remembered]) {
        if (currentIds.has(id)) remembered.delete(id)
      }
      const snapshot = [...active.map(snapshotTask), ...kept]
      writeJsonAtomic(backupPath(), { savedAt: new Date().toISOString(), tasks: snapshot })

      // 状态：记下当前私聊会话；同一任务只提醒一次
      let nextC2c = ''
      if (prefLive) nextC2c = prefId
      else if (lastC2c !== '') nextC2c = lastC2c
      else if (followTarget !== '' && !groupIds.has(followTarget)) nextC2c = followTarget
      writeJsonAtomic(statePath(), {
        ...state,
        c2cSessionId: nextC2c,
        lostNotified: [...remembered],
        updatedAt: new Date().toISOString(),
      })
    } catch (error) {
      say('定时任务跟随扫描失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      running = false
    }
  }

  function start() {
    if (disposed) return
    try {
      const off = ctx.on('session/created', () => {
        const handle = setTimeout(() => { void sweep('新会话') }, 1500)
        if (handle && typeof handle.unref === 'function') handle.unref()
      })
      if (typeof off === 'function') eventCleanup.push(off)
    } catch (error) {
      say('定时任务跟随：挂 session/created 失败：' + (error instanceof Error ? error.message : String(error)))
    }
    const first = setTimeout(() => { void sweep('启动') }, START_DELAY_MS)
    if (first && typeof first.unref === 'function') first.unref()
    timer = setInterval(() => { void sweep('兜底扫描') }, Math.max(60000, scheduleIntervalMs))
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  function dispose() {
    disposed = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    for (const fn of eventCleanup.splice(0)) {
      try { fn() } catch { /* 注销失败无所谓 */ }
    }
  }

  return { start, dispose, sweep }
}
