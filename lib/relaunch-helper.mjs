/**
 * 重启助手（脱离进程树的独立进程，由 schtasks 拉起）
 *
 * 参数：plan JSON 的路径。
 * 只 import node: 内置模块 —— 不依赖任何插件包。
 *
 * 流程：
 *   1. 等 1.2s，让宿主的 HTTP 响应先刷出去
 *   2. 校验 shellPid 映像确实是 DeepSeek Harness.exe（不是就只杀宿主，别误伤别人）
 *   3. taskkill /F /T <shellPid> 整树结束 —— 主进程、宿主、渲染进程、工具子进程一起走；
 *      这是唯一不弹「应用无法启动或已意外停止」的做法（宿主自己退出会被主进程判成崩溃）
 *   4. 等旧进程消失、再 settle 一会儿让端口释放
 *   5. action=restart 时用 plan.target 拉起应用；action=quit 到此为止
 *   6. 写状态、删临时计划任务、退出
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const planPath = process.argv[2]
let plan = null

function readPlan(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function log(line) {
  try {
    if (plan && plan.log) {
      appendFileSync(plan.log, new Date().toISOString() + ' [relaunch] ' + line + '\n')
      return
    }
  } catch { /* 落盘日志写不了就只写 stdout */ }
  try { console.log('[relaunch] ' + line) } catch { /* 忽略 */ }
}

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 进程的映像名，拿不到返回空串。
 * 不用 /FI "PID eq" —— 某些 Windows 版本上这个过滤会漏掉刚启动的进程，
 * 全量列一遍再按 pid 列匹配最稳。
 */
function imageName(pid) {
  const want = String(pid)
  try {
    const out = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    for (const line of String(out.stdout || '').split(/\r?\n/)) {
      const m = line.match(/^"([^"]+)","(\d+)"/)
      if (m && m[2] === want) return m[1]
    }
  } catch { /* 落到空串 */ }
  return ''
}

function killPid(pid, tree) {
  if (!pid || !alive(pid)) return
  const args = ['/PID', String(pid), '/F']
  if (tree) args.push('/T')
  try {
    spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' })
  } catch { /* 杀不掉就让后面的等待逻辑兜底 */ }
}

async function waitExit(pid, timeoutMs) {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await sleep(200)
  }
  return !alive(pid)
}

function deleteTask(name) {
  if (!name) return
  try {
    spawnSync('schtasks', ['/delete', '/tn', name, '/f'], { windowsHide: true, stdio: 'ignore' })
  } catch { /* 删不掉最多留一个一次性任务，不影响启动 */ }
}

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

/** 新实例启动时会把真实端口写进 gui-url.txt，mtime 就是「它起来过」的证据 */
function readOriginFile(dir) {
  if (!dir) return { origin: '', mtimeMs: 0 }
  try {
    const file = path.join(dir, 'gui-url.txt')
    const stat = statSync(file)
    const text = String(readFileSync(file, 'utf8')).trim()
    return { origin: text, mtimeMs: stat.mtimeMs }
  } catch {
    return { origin: '', mtimeMs: 0 }
  }
}

async function probeOrigin(origin) {
  try {
    const res = await fetch(origin.replace(/\/$/, '') + '/api/memory-archivist/status', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    })
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status }
    const body = await res.json()
    if (!body || body.ok !== true) return { ok: false, error: 'status payload not ok' }
    return { ok: true, version: body.version || '' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 等新实例真的就绪，而不是「进程起来了」就算成功：
 *   1. 主路径：新实例自己启动时把状态写成 ready（index.js 的 reconcileRestartBoot）
 *   2. 兜底：轮询 gui-url.txt 里新写入的端口，GET /api/memory-archivist/status 得 200
 * 60s 还没就绪 → launch-failed，带上最后一次探测的错误。
 */
async function waitReady({ statusFile, qqDataDir, launchAt, timeoutMs }) {
  const deadline = Date.now() + timeoutMs
  let lastOrigin = ''
  let lastError = ''
  while (Date.now() < deadline) {
    const current = readJsonFile(statusFile)
    if (current && current.state === 'ready') {
      return {
        ok: true,
        via: 'self',
        origin: current.origin || '',
        version: current.version || '',
        waitedMs: Date.now() - launchAt,
      }
    }
    const probe = readOriginFile(qqDataDir)
    // 旧实例写过的地址（mtime 早于拉起时间）是死端口，不算数
    if (probe.origin && probe.mtimeMs >= launchAt - 1500) {
      lastOrigin = probe.origin
      const result = await probeOrigin(probe.origin)
      if (result.ok) {
        return { ok: true, via: 'http', origin: probe.origin, version: result.version, waitedMs: Date.now() - launchAt }
      }
      lastError = result.error
    }
    await sleep(700)
  }
  return {
    ok: false,
    error: lastError || '新实例未在 ' + Math.round(timeoutMs / 1000) + 's 内响应',
    lastOrigin,
    waitedMs: Date.now() - launchAt,
  }
}

async function main() {
  plan = readPlan(planPath)
  if (!plan || !plan.pid) {
    log('plan 不可读，退出')
    return 1
  }
  const statusFile = path.join(path.dirname(planPath), 'restart-status.json')
  const writeStatus = (value) => {
    try {
      mkdirSync(path.dirname(statusFile), { recursive: true })
      writeFileSync(statusFile, JSON.stringify({ ...value, at: new Date().toISOString() }, null, 2))
    } catch { /* 状态写不进去不影响重启 */ }
  }

  const target = plan.target && plan.target.cmd ? plan.target : {
    cmd: plan.node,
    args: /^node(\.exe)?$/i.test(path.basename(plan.node || '')) ? (Array.isArray(plan.args) ? plan.args : []) : [],
    mode: 'app',
  }
  const action = plan.action === 'quit' ? 'quit' : 'restart'
  const shellPid = Number(plan.shellPid || plan.appPid) || 0
  const killTimeoutMs = Number(plan.killTimeoutMs) || 12000
  const settleMs = Number(plan.settleMs) || 1500

  if (action === 'restart') {
    if (!target.cmd || !existsSync(target.cmd)) {
      log('启动目标不存在：' + target.cmd)
      writeStatus({ state: 'launch-failed', error: 'target missing' })
      deleteTask(plan.launcher && plan.launcher.name)
      return 1
    }
    if (plan.cwd && !existsSync(plan.cwd)) {
      log('工作目录不存在：' + plan.cwd)
      writeStatus({ state: 'launch-failed', error: 'cwd missing' })
      deleteTask(plan.launcher && plan.launcher.name)
      return 1
    }
  }

  // 先让宿主把 202 响应发完，再动手
  await sleep(1200)

  const image = imageName(shellPid)
  const expected = path.basename(target.cmd).toLowerCase()
  const treeSafe = !!image && (image.toLowerCase() === expected || /deepseek harness/i.test(image))
  writeStatus({ state: 'stopping', action, hostPid: plan.pid, shellPid, shellImage: image, treeKill: treeSafe })
  log('开始结束：host=' + plan.pid + ' shell=' + shellPid + ' image=' + (image || '(未知)') + ' tree=' + treeSafe)

  if (treeSafe) {
    killPid(shellPid, true)
    const gone = await waitExit(shellPid, killTimeoutMs)
    log('整树结束完成，shell 已退出=' + gone)
    if (!gone) {
      // 主进程没走，至少把宿主结束掉
      killPid(plan.pid, false)
      await waitExit(plan.pid, 4000)
    }
  } else {
    // 映像对不上就别 /T 乱杀，退一步只结束宿主（可能留一个崩溃窗，但不会误伤别的程序）
    log('映像校验未通过，降级为只结束宿主')
    killPid(plan.pid, false)
    await waitExit(plan.pid, 4000)
  }
  await waitExit(plan.pid, 2000)

  if (action === 'quit') {
    writeStatus({ state: 'quit', hostPid: plan.pid, shellPid })
    log('关闭流程结束')
    deleteTask(plan.launcher && plan.launcher.name)
    return 0
  }

  // 等端口与文件句柄释放，再拉起；过早起会撞上「另一个实例已在运行」
  await sleep(settleMs)

  const args = Array.isArray(target.args) ? target.args : []
  writeStatus({ state: 'spawning', node: target.cmd })
  log('拉起：' + target.cmd + (args.length ? ' ' + args.join(' ') : ''))

  const launchEnv = { ...process.env, ...(plan.env || {}) }
  // 插件宿主自己是 ELECTRON_RUN_AS_NODE=1 跑起来的，传给主程序会让它以 node 模式启动（没窗口、直接退）
  delete launchEnv.ELECTRON_RUN_AS_NODE
  delete launchEnv.ELECTRON_NO_ATTACH_CONSOLE

  let child
  try {
    child = spawn(target.cmd, args, {
      cwd: target.cwd || plan.cwd || path.dirname(target.cmd),
      env: launchEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
  } catch (error) {
    // spawn 同步抛错（比如 exe 不是有效 PE）时也要落终态，否则前端永远停在 spawning
    const message = error instanceof Error ? error.message : String(error)
    log('拉起失败：' + message)
    writeStatus({ state: 'launch-failed', error: message })
    deleteTask(plan.launcher && plan.launcher.name)
    return 1
  }

  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
    setTimeout(() => reject(new Error('spawn timeout')), 15000)
  }).catch((error) => {
    log('拉起失败：' + (error instanceof Error ? error.message : String(error)))
    writeStatus({ state: 'launch-failed', error: String(error) })
    deleteTask(plan.launcher && plan.launcher.name)
    throw error
  })

  child.unref()
  const launchAt = Date.now()
  log('已拉起 pid=' + child.pid + '，等新实例就绪（最多 ' + Math.round((Number(plan.readyTimeoutMs) || 60000) / 1000) + 's）')
  writeStatus({ state: 'spawning', launchedPid: child.pid, launchedAt: new Date(launchAt).toISOString() })

  const qqDataDir = plan.qqDataDir || (plan.log ? path.dirname(plan.log) : '')
  const ready = await waitReady({
    statusFile,
    qqDataDir,
    launchAt,
    timeoutMs: Number(plan.readyTimeoutMs) || 60000,
  })
  deleteTask(plan.launcher && plan.launcher.name)
  if (ready.ok) {
    log('新实例就绪：' + (ready.origin || '(地址未知)') + ' via=' + ready.via + ' 用时 ' + ready.waitedMs + 'ms')
    writeStatus({
      state: 'ready',
      launchedPid: child.pid,
      origin: ready.origin || '',
      version: ready.version || '',
      via: ready.via,
      waitedMs: ready.waitedMs,
    })
    return 0
  }
  log('新实例未就绪：' + ready.error)
  writeStatus({
    state: 'launch-failed',
    launchedPid: child.pid,
    error: ready.error,
    lastOrigin: ready.lastOrigin || '',
    waitedMs: ready.waitedMs,
  })
  return 1
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    log('异常退出：' + message)
    try {
      const statusFile = path.join(path.dirname(planPath), 'restart-status.json')
      writeFileSync(statusFile, JSON.stringify({ state: 'launch-failed', error: message, at: new Date().toISOString() }, null, 2))
    } catch {
      /* 状态写不进去不影响退出 */
    }
    process.exit(1)
  })
