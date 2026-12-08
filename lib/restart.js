/**
 * 重启 / 关闭开关（dsh-housekeeper 内置）
 *
 * 为什么不再让宿主自己 process.exit：
 *   桌面版里 host 是 Electron 主进程（DeepSeek Harness.exe）的 node 子进程，
 *   host 一死主进程就判定「应用意外停止」，弹「应用无法启动或已意外停止」的崩溃窗。
 *   所以改成 tree-kill：由脱离进程树的助手把「主进程 + host + 所有子进程」整体结束，
 *   等几秒再拉起 exe —— 窗口会直接消失再回来，不弹崩溃窗。
 *
 * 分层（2026-12-08）：
 *   plan.js     路径解析、进程探测、plan/status 读写
 *   guard.js    安全闸（agents / jobs 注册表）
 *   launcher.js schtasks + VBS 起独立助手
 *   schedule.js 定时重启
 *   routes.js   /api/housekeeper/* 路由处理
 *   本文件      状态机 + 兼容导出（旧的 /api/memory-archivist/restart 走这里）
 *
 * 状态机：idle → pending → stopping → spawning → ready / launch-failed
 *   写状态的是三方：这里写 pending，助手写 stopping / spawning / launch-failed，
 *   新实例启动时 reconcileRestartBoot 把「还在重启」收尾成 ready。
 *
 * 只 import node: 内置模块 —— link: 安装时裸包名解析不到。
 */

import { rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  APP_EXE_FALLBACK,
  PLAN_FILE,
  STATUS_FILE,
  PKG_VERSION,
  readJson,
  writeJson,
  nodeExecutable,
  launchTarget,
  parentAppPid,
  currentOrigin,
  isNodeExe,
  rememberOrigin as rememberOriginTo,
} from './restart/plan.js'
import { collectActivity, waitIdle } from './restart/guard.js'
import { scheduleHelper } from './restart/launcher.js'
import { loadSchedule, nextOccurrence, describeSchedule } from './restart/schedule.js'
import { consumeTicket, NEEDS_TICKET } from './restart/ticket.js'

/** 重启阶段给人看的一句话 */
const PHASE_TEXT = {
  idle: '空闲',
  pending: '已受理，准备重启',
  stopping: '正在结束旧实例',
  spawning: '正在拉起新实例',
  ready: '已就绪',
  'launch-failed': '启动失败',
  failed: '失败',
  quit: '已关闭',
  // 旧状态名（0.5.0 及以前），读旧 status 文件时兼容
  restarting: '正在重启',
  killing: '正在结束旧实例',
  launching: '正在拉起新实例',
}

/** 还在进行中的状态：这几个人工轮询 / 启动收尾都要认 */
const RUNNING_STATES = new Set(['pending', 'stopping', 'spawning', 'restarting', 'killing', 'launching'])

function phaseNote(state, last) {
  const text = PHASE_TEXT[state] || state
  if ((state === 'launch-failed' || state === 'failed') && last && last.error) return text + '：' + last.error
  return text
}

export function installRestart({ ctx, log, qqDataDir }) {
  const say = typeof log === 'function' ? log : () => {}
  let pending = false

  function rememberOrigin(explicit) {
    rememberOriginTo(qqDataDir, explicit)
    // 顺手把地址补进状态文件：新实例启动时 DSH_WEB_URL 往往还没定，
    // reconcile 写出来的 origin 是空串；等第一次页面/接口请求带上 Host 头时补上，
    // status 里才有真实的 url 可看（大纲测试点 3）。
    try {
      const origin = typeof explicit === 'string' && /^https?:\/\//.test(explicit)
        ? explicit.replace(/\/$/, '')
        : currentOrigin()
      if (!origin) return
      const last = readJson(STATUS_FILE)
      if (last && !last.origin) {
        // at 保持原值：改掉它会让 reconcile 的 10 分钟年龄判断失真
        writeJson(STATUS_FILE, { ...last, origin, at: last.at || new Date().toISOString() })
      }
    } catch {
      /* 补地址失败不影响重启 */
    }
  }

  function scheduleState() {
    const conf = loadSchedule()
    const next = nextOccurrence(conf)
    return {
      ...conf,
      text: describeSchedule(conf),
      next: next ? next.toISOString() : null,
    }
  }

  function status() {
    const helperNode = nodeExecutable()
    const last = readJson(STATUS_FILE)
    // pending 优先：重启用例里宿主还在写 202，旧状态可能是上一次的 ready
    const state = pending ? 'pending' : ((last && last.state) || 'idle')
    return {
      ok: true,
      pending,
      state,
      note: phaseNote(state, last),
      running: RUNNING_STATES.has(state),
      canRestart: true,
      strategy: 'tree-kill',
      node: helperNode,
      helperElectron: !isNodeExe(helperNode),
      target: launchTarget(),
      appPid: parentAppPid(),
      origin: currentOrigin(),
      schedule: scheduleState(),
      plan: readJson(PLAN_FILE),
      last,
    }
  }

  function writeStatus(value) {
    try {
      writeJson(STATUS_FILE, { ...value, at: new Date().toISOString() })
    } catch {
      /* 状态写不进去不算失败 */
    }
  }

  async function begin(action, options = {}) {
    // 硬闸：没票一律不重启（桌面按钮 / QQ 审批 / 定时任务各自签票，见 ticket.js）
    const via = consumeTicket(options.ticket)
    if (!via) return NEEDS_TICKET

    if (pending) return { ok: false, error: { code: 'busy', message: '已有一次重启在进行中' } }

    // 可选：等活跃任务结束（默认不启用，保持「先问一句」的交互）
    let idle = null
    if (options.waitIdle === true) {
      idle = await waitIdle(ctx, { timeoutMs: options.idleTimeoutMs || 60000 })
      if (!idle.ok && options.force !== true) {
        return {
          ok: false,
          error: {
            code: 'active-work',
            message: '等了 ' + Math.round(idle.waitedMs / 1000) + ' 秒还有任务在跑，先等它们结束（或带 force 强制重启）',
            details: idle.activity,
          },
        }
      }
    }

    const guard = collectActivity(ctx)
    if (guard.active && options.force !== true) {
      return {
        ok: false,
        error: {
          code: 'active-work',
          message: action === 'quit' ? '还有任务在跑，先等它们结束' : '还有任务在跑，先等它们结束（或带 force 强制重启）',
          details: guard,
        },
      }
    }

    pending = true
    rememberOrigin()
    const helperNode = nodeExecutable()
    const target = launchTarget()
    const shellPid = parentAppPid()
    const plan = {
      pid: process.pid,
      appPid: shellPid,
      shellPid,
      action,
      strategy: 'tree-kill',
      helper: { node: helperNode, electron: !isNodeExe(helperNode) },
      target,
      // 兼容字段
      node: target.mode === 'node' ? helperNode : target.cmd,
      args: target.args,
      cwd: target.cwd || process.cwd(),
      env: { ...process.env },
      port: currentOrigin(),
      origin: currentOrigin(),
      qqDataDir: qqDataDir || '',
      log: path.join(qqDataDir || os.tmpdir(), 'memory-archivist.log'),
      killTimeoutMs: 12000,
      settleMs: 1500,
      readyTimeoutMs: 60000,
      requestedAt: new Date().toISOString(),
      reason: options.reason || 'manual',
      via,
      force: options.force === true,
    }

    try {
      const taskName = scheduleHelper(plan, { log: say })
      writeStatus({
        state: action === 'quit' ? 'quitting' : 'pending',
        task: taskName,
        hostPid: plan.pid,
        shellPid,
        origin: plan.origin || '',
        reason: plan.reason,
        via,
        requestedAt: plan.requestedAt,
      })
      say((action === 'quit' ? '关闭' : '重启') + '已受理：助手将于 1 秒后结束应用（task=' + taskName + '）')
      // 不 process.exit：交给助手整树结束，避免主进程把 host 的退出误判成崩溃
      return {
        ok: true,
        task: taskName,
        strategy: 'tree-kill',
        state: action === 'quit' ? 'quitting' : 'pending',
        message: action === 'quit' ? '正在关闭' : '正在重启，窗口会自动回来',
      }
    } catch (error) {
      pending = false
      try {
        rmSync(PLAN_FILE, { force: true })
      } catch {
        /* 忽略 */
      }
      const message = error instanceof Error ? error.message : String(error)
      writeStatus({ state: 'failed', error: message })
      say('重启失败：' + message)
      return { ok: false, error: { code: 'schedule-failed', message } }
    }
  }

  return {
    restart: (options = {}) => begin('restart', options),
    shutdown: (options = {}) => begin('quit', options),
    status,
    rememberOrigin,
    collectActivity,
    schedule: scheduleState,
  }
}

/**
 * 新实例启动时调用：把「上一次还在重启」的状态收尾成 ready，并补一条 QQ 回执。
 *
 * 为什么放在这里而不是只靠 helper：
 *   helper 是外部进程，它写完 launch-failed 就退出了，没人再能回写成功；
 *   而新实例自己最清楚「我起来了」。启动顺序上它比 helper 的 700ms 轮询更早落状态，
 *   所以正常重启时这里就是主路径，helper 的 waitReady 只是兜底。
 *
 * 只处理 10 分钟内的状态，避免一个月后普通启动时补发一条莫名其妙的「重启完成」。
 */
export function reconcileRestartBoot({ notify } = {}) {
  const last = readJson(STATUS_FILE)
  if (!last || !last.state) return { handled: false, state: 'none' }
  const at = Date.parse(last.at || '')
  const age = Number.isFinite(at) ? Date.now() - at : Infinity
  if (!Number.isFinite(age) || age > 10 * 60 * 1000) return { handled: false, state: last.state }

  const send = (text) => {
    try {
      if (typeof notify === 'function') Promise.resolve(notify(text)).catch(() => {})
    } catch {
      /* 回执失败不影响启动 */
    }
  }

  if (RUNNING_STATES.has(last.state)) {
    const origin = currentOrigin() || last.origin || ''
    const value = {
      state: 'ready',
      by: 'self',
      hostPid: process.pid,
      origin,
      version: PKG_VERSION,
      waitedMs: age,
      previous: last.state,
      previousAt: last.at,
      requestedAt: last.requestedAt || last.at,
      reason: last.reason || 'manual',
    }
    writeJson(STATUS_FILE, { ...value, at: new Date().toISOString() })
    send('重启完成，鱼鱼已就绪' + (origin ? '（' + origin + '）' : '') + '，用时 ' + (age / 1000).toFixed(1) + ' 秒')
    return { handled: true, state: 'ready', waitedMs: age, origin }
  }

  if ((last.state === 'launch-failed' || last.state === 'failed') && !last.notifiedAt) {
    writeJson(STATUS_FILE, { ...last, notifiedAt: new Date().toISOString() })
    send('上次重启没成功：' + String(last.error || '未知原因') + '。鱼鱼现在是新实例，功能正常，要再来一次吗？')
    return { handled: true, state: last.state, notified: true }
  }

  return { handled: false, state: last.state }
}

export { APP_EXE_FALLBACK, PLAN_FILE, STATUS_FILE, RUNNING_STATES, nodeExecutable, launchTarget, collectActivity }
