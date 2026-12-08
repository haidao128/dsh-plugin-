/**
 * 桌面重启开关（命令行）
 *
 * 用法（在插件目录里执行；日常请点界面右下角的小鲸鱼）：
 *   node restart-cli.mjs            正常重启（走插件安全闸）
 *   node restart-cli.mjs --force    有任务在跑也强制重启
 *   node restart-cli.mjs --hard     跳过插件，直接杀主进程重开（插件坏了时的兜底）
 *   node restart-cli.mjs --status   只看状态
 *   node restart-cli.mjs --delay 10 延迟 10 秒再执行（脚本自己触发时用）
 *
 * 只 import node: 内置模块。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'

const args = process.argv.slice(2)
const force = args.includes('--force')
const hard = args.includes('--hard')
const onlyStatus = args.includes('--status')
const urlArgIndex = args.indexOf('--url')
const urlArg = urlArgIndex >= 0 ? args[urlArgIndex + 1] : ''
const delayArgIndex = args.indexOf('--delay')
const delaySec = delayArgIndex >= 0 ? Math.max(0, Number(args[delayArgIndex + 1]) || 0) : 0

const QQ_DATA_DIR = process.env.MEMORY_ARCHIVIST_QQ_DATA || path.join(os.homedir(), '.dsh-qqbot')
/**
 * 主程序路径：DSH_APP_EXE → DSH_INSTALL_DIR → 运行中进程的 ExecutablePath，
 * 最后才回落到固定名。不写死任何人的安装盘符。
 */
function detectAppExe() {
  const fromEnv = process.env.DSH_APP_EXE
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    const candidate = path.join(installDir, 'DeepSeek Harness.exe')
    if (existsSync(candidate)) return candidate
  }
  try {
    const script = "Get-CimInstance Win32_Process -Filter \"Name = 'DeepSeek Harness.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' } | Select-Object -First 1 -ExpandProperty ExecutablePath"
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true })
    const found = String(r.stdout || '').trim()
    if (found !== '' && existsSync(found)) return found
  } catch { /* 用默认名 */ }
  return 'DeepSeek Harness.exe'
}
const APP_EXE = detectAppExe()
const EXE_NAME = path.basename(APP_EXE)

function say(line) { console.log(line) }

function readOriginFile() {
  try {
    const text = readFileSync(path.join(QQ_DATA_DIR, 'gui-url.txt'), 'utf8').trim()
    if (/^https?:\/\//.test(text)) return text.replace(/\/$/, '')
  } catch { /* 没写就是没启动过 */ }
  return ''
}

/** 主进程正在监听的端口（DSH 每次重启端口都会变，gui-url.txt 可能是旧的） */
function listListeningPorts(pids) {
  if (!pids || pids.length === 0) return []
  const filter = pids.map((pid) => '$_.OwningProcess -eq ' + pid).join(' -or ')
  const script = 'Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { ' + filter + ' } | Select-Object -ExpandProperty LocalPort'
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true })
  return [...new Set(String(r.stdout || '').split(/\s+/).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0 && x < 65536))]
}

/** 依次试候选地址，返回第一个能应答插件 /status 的 */
async function resolveOrigin() {
  const candidates = []
  if (urlArg) candidates.push(urlArg)
  if (process.env.HOUSEKEEPER_GUI_URL) candidates.push(process.env.HOUSEKEEPER_GUI_URL)
  const fromFile = readOriginFile()
  if (fromFile) candidates.push(fromFile)
  for (const port of listListeningPorts(listAppProcesses())) candidates.push('http://127.0.0.1:' + port)
  const tried = new Set()
  for (const raw of candidates) {
    const base = String(raw || '').trim().replace(/\/$/, '')
    if (!/^https?:\/\//.test(base) || tried.has(base)) continue
    tried.add(base)
    try {
      const res = await fetch(base + '/api/memory-archivist/status', { signal: AbortSignal.timeout(2500) })
      if (res.ok) {
        if (base !== fromFile) {
          try { writeFileSync(path.join(QQ_DATA_DIR, 'gui-url.txt'), base + '\n') } catch { /* 能读就够 */ }
        }
        return base
      }
    } catch { /* 下一个 */ }
  }
  return ''
}

function listAppProcesses() {
  const script = 'Get-CimInstance Win32_Process -Filter "Name = \'' + EXE_NAME.replace(/'/g, "''") + '\'" | Where-Object { $_.CommandLine -notmatch "--type=" } | Select-Object -ExpandProperty ProcessId'
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true })
  return String(r.stdout || '').split(/\s+/).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)
}

function appRunning() {
  return listAppProcesses().length > 0
}

function taskkill(pid) {
  try { spawnSync('taskkill', ['/PID', String(pid), '/F', '/T'], { windowsHide: true, encoding: 'utf8' }) } catch { /* 忽略 */ }
}

function launchApp() {
  spawn(APP_EXE, [], { detached: true, stdio: 'ignore', windowsHide: false, cwd: path.dirname(APP_EXE) }).unref()
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function waitApp(ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (appRunning()) return true
    await sleep(800)
  }
  return false
}

/** 先等旧的那批 pid 消失，再等新进程出现 —— 否则会被「旧的还在跑」骗过去 */
async function waitRestarted(beforePids, ms) {
  const before = new Set(beforePids || [])
  const deadline = Date.now() + ms
  let gone = before.size === 0
  while (Date.now() < deadline) {
    const now = listAppProcesses()
    if (!gone) gone = now.length === 0 || now.every((pid) => !before.has(pid))
    if (gone && now.length > 0) return true
    await sleep(700)
  }
  return false
}

async function callRestart() {
  const origin = await resolveOrigin()
  if (!origin) { say('没找到在跑的 DSH 插件接口（应用可能已经退出，或插件还没加载）。'); return false }
  say('接口：' + origin + '/api/memory-archivist/restart')
  try {
    const res = await fetch(origin + '/api/memory-archivist/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force }),
      signal: AbortSignal.timeout(8000),
    })
    const text = await res.text()
    let payload = null
    try { payload = JSON.parse(text) } catch { /* 非 JSON */ }
    if (res.status === 202 && payload && payload.ok) { say('已受理，正在重启…'); return true }
    if (res.status === 409 && payload && payload.error) {
      say('被安全闸拦下：' + payload.error.message)
      if (!force) say('确实要现在重启，请右键用 --force 再跑一次，或点窗口里的强制重启。')
      return false
    }
    if (res.status === 403) {
      // 0.5.4 起接口要一次性授权票（防止模型绕过审批卡直接 POST）。
      // 命令行是老大亲手双击的，拿不到票，就直接走硬重启。
      say('接口要授权票（防绕过），命令行改走硬重启。')
      return 'forbidden'
    }
    say('接口返回 ' + res.status + '：' + text.slice(0, 300))
    return false
  } catch (error) {
    say('调接口失败：' + (error instanceof Error ? error.message : String(error)))
    return false
  }
}

async function hardRestart() {
  say('走硬重启：直接结束 ' + EXE_NAME + ' 主进程…')
  const pids = listAppProcesses()
  if (pids.length === 0) { say('没有在跑的主进程，直接启动。'); launchApp(); return }
  say('主进程：' + pids.join(', '))
  for (const pid of pids) taskkill(pid)
  await sleep(2500)
  launchApp()
  say('已启动 ' + APP_EXE)
}

async function main() {
  say('=== DSH 重启开关 ===')
  if (delaySec > 0) {
    say('延迟 ' + delaySec + ' 秒执行（先把这条消息送出去）…')
    await sleep(delaySec * 1000)
  }
  if (onlyStatus) {
    const origin = await resolveOrigin()
    say('GUI 地址：' + (origin || '（未记录）'))
    say('主进程：' + (appRunning() ? '在跑' : '没在跑'))
    if (origin) {
      try {
        const res = await fetch(origin + '/api/memory-archivist/restart/status', { signal: AbortSignal.timeout(5000) })
        say('插件状态：HTTP ' + res.status)
        say((await res.text()).slice(0, 1500))
      } catch (error) {
        say('插件状态取不到：' + (error instanceof Error ? error.message : String(error)))
      }
    }
    return
  }

  if (hard) { await hardRestart(); return }

  const beforePids = listAppProcesses()
  const accepted = await callRestart()
  if (accepted === 'forbidden') { await hardRestart(); return }
  if (!accepted) {
    say('接口没成功。10 秒后如果应用没回来，我再兜底硬重启一次。')
    await sleep(10000)
    if (!appRunning()) { await hardRestart(); return }
    say('应用已经在跑，先不动。可以去窗口看看。')
    return
  }

  say('等旧窗口退出、新窗口起来（最多 40 秒）…')
  const ok = await waitRestarted(beforePids, 40000)
  if (!ok) {
    say('40 秒内没等到新主进程，兜底硬重启。')
    await hardRestart()
  } else {
    say('主进程已回来。窗口可能还在加载，稍等一下就好。')
  }
}

main()
  .catch((error) => { say('出错：' + (error instanceof Error ? error.message : String(error))) })
  .finally(() => { setTimeout(() => process.exit(0), 1500) })
