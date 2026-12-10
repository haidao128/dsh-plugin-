/**
 * 定时任务跟随：把指向「已消失会话」的 DSH 定时任务自动改绑到 QQ 私聊工作区的当前会话。
 *
 * 背景：DSH 的 schedule target 是硬编码的 sessionId；QQ 私聊会话被删/重建后
 * （housekeeper 归档删除、用户手动删、DSH 重启重建），到点投递会报
 * ENOENT: session.v4.jsonl.zstd 不存在。本模块在插件启动、新会话建立、
 * 以及每 10 分钟兜底扫描时各扫一次，把失效任务改绑到工作区里仍然有效的会话。
 *
 * 边界：
 *   - 只动 target.kind === 'session' 且目标已失效的 active 任务；
 *   - 改绑走 ctx.get('schedule').edit（DSH 官方服务），不直接写 storages 文件；
 *   - schedule 服务不可用（老版 DSH）时只记日志，不影响管家主流程；
 *   - 私聊/群聊在文件系统里无法区分，选「最近写入的有效会话」；改绑会记日志，
 *     嫌不对可把任务的 target 手动改回来。
 *
 * 只 import node: 内置模块（link: 安装时裸包名解析不到）。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_QQ_WORKSPACE = 'C:\\Users\\14634\\.dsh-qqbot\\workspace'
const SWEEP_INTERVAL_MS = 10 * 60 * 1000
const START_DELAY_MS = 3000
const SESSION_FILE = 'session.v4.jsonl.zstd'
const SESSION_DIR_PREFIX = 'session-'

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv !== '' ? fromEnv : path.join(os.homedir(), '.dsh')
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
 * 装到宿主上：返回 { start, dispose, sweep }。
 * start() 调一次即可（内部会防重入）；dispose() 清掉定时器。
 */
export function createScheduleGuard({ ctx, report, config, scheduleIntervalMs = SWEEP_INTERVAL_MS }) {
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
      const target = live.length > 0 ? live[0].id : ''
      const tasks = await listAll(schedule)
      const active = tasks.filter((task) => task && task.status === 'active' && task.target && task.target.kind === 'session')
      const stale = active.filter((task) => !liveIds.has(String(task.target.sessionId)))
      if (stale.length === 0) return
      if (target === '') {
        say('定时任务跟随：' + stale.length + ' 个任务的目标会话已失效，但工作区里没有有效会话，先不动')
        return
      }
      let rebound = 0
      for (const task of stale) {
        const title = String(task.title || task.id)
        try {
          const result = await schedule.edit({ id: task.id, action: 'update', patch: { target: { kind: 'session', sessionId: target } } })
          if (result && (result.code === 'schedule_not_found' || result.code === 'schedule_conflict')) {
            say('定时任务跟随：' + title + ' 改绑冲突（' + result.code + '），下次再试')
            continue
          }
          rebound += 1
          say('定时任务跟随：' + title + ' 已从 ' + short(task.target.sessionId) + ' 改绑到 ' + short(target) + '（' + reason + '）')
        } catch (error) {
          say('定时任务跟随：' + title + ' 改绑失败：' + (error instanceof Error ? error.message : String(error)))
        }
      }
      if (rebound > 0) say('定时任务跟随：本轮改绑 ' + rebound + ' 个任务（' + reason + '）')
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
