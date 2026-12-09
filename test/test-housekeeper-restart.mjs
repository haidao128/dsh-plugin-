import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { describeSchedule, nextOccurrence } from '../lib/restart/schedule.js'
import { collectActivity } from '../lib/restart/guard.js'

const NODE = process.execPath
const WORK = path.join(process.cwd(), 'hk-test')
const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : ''))
}
function alive(pid) {
  const out = spawnSync('tasklist', ['/FI', 'PID eq ' + pid, '/NH'], { encoding: 'utf8' })
  return String(out.stdout || '').includes(String(pid))
}

// ---- 4. 定时 ----
const daily = { enabled: true, mode: 'daily', at: '00:05', weekday: 1 }
const now2359 = new Date(2026, 11, 8, 23, 59, 0)
const n1 = nextOccurrence(daily, now2359)
check('4a daily 23:59 -> 次日 00:05', !!n1 && n1.getDate() === 9 && n1.getHours() === 0 && n1.getMinutes() === 5)
const now1200 = new Date(2026, 11, 8, 12, 0, 0)
const n2 = nextOccurrence({ enabled: true, mode: 'daily', at: '04:00' }, now1200)
check('4b daily 12:00 -> 次日 04:00', !!n2 && n2.getDate() === 9 && n2.getHours() === 4)
const weekly = { enabled: true, mode: 'weekly', at: '04:00', weekday: 1 }
const n3 = nextOccurrence(weekly, now1200)
check('4c weekly 周二 -> 下周一', !!n3 && n3.getDay() === 1 && n3.getDate() === 14)
check('4d disabled -> null', nextOccurrence({ enabled: false, mode: 'daily', at: '04:00' }, now1200) === null)
check('4e 非法 at -> null', nextOccurrence({ enabled: true, mode: 'daily', at: '25:99' }, now1200) === null)
check('4f describe', describeSchedule(daily) === '每天 00:05' && describeSchedule(weekly) === '每周一 04:00' && describeSchedule({ enabled: false }) === '未开启',
  [describeSchedule(daily), describeSchedule(weekly), describeSchedule({ enabled: false })].join(' / '))

// ---- 5. 安全闸 ----
const runningCtx = { reflect: { get: (name) => name === 'agents' ? { list: () => [{ id: 'a1', status: 'running', title: 't' }] } : undefined } }
const a1 = collectActivity(runningCtx)
check('5a 有活跃 agent -> active', a1.active === true && a1.checked === true && a1.agents.length === 1)
const idleCtx = { reflect: { get: (name) => name === 'jobs' ? { list: () => [{ id: 'j1', status: 'completed' }] } : name === 'agents' ? { list: () => [] } : undefined } }
const a2 = collectActivity(idleCtx)
check('5b 空闲 -> 不拦', a2.active === false && a2.checked === true)
check('5c 注册表拿不到 -> checked:false 放行', (() => { const a = collectActivity({}); return a.active === false && a.checked === false })())
check('5d 注册表抛错 -> 放行', (() => { const a = collectActivity({ reflect: { get: () => { throw new Error('boom') } } }); return a.active === false && a.checked === false })())

// ---- 1. spawn 失败（隔离：A 当 shell，B 当 host，target 是存在的假 exe）----
mkdirSync(WORK, { recursive: true })
const A = spawn(NODE, ['-e', 'setTimeout(()=>{},120000)'], { stdio: 'ignore', windowsHide: true })
const B = spawn(NODE, ['-e', 'setTimeout(()=>{},120000)'], { stdio: 'ignore', windowsHide: true })
await new Promise((r) => setTimeout(r, 600))
const badExe = path.join(WORK, 'bad.exe')
writeFileSync(badExe, 'not a real exe', 'utf8')
const planPath = path.join(WORK, 'restart-plan.json')
const plan = {
  pid: B.pid, appPid: A.pid, shellPid: A.pid,
  action: 'restart', strategy: 'tree-kill',
  helper: { node: NODE, electron: false },
  target: { cmd: badExe, args: [], mode: 'app', cwd: WORK },
  node: badExe, args: [], cwd: WORK, env: {}, port: '', origin: '',
  qqDataDir: WORK, log: path.join(WORK, 'test.log'),
  killTimeoutMs: 4000, settleMs: 200, readyTimeoutMs: 4000,
  requestedAt: new Date().toISOString(), reason: 'test', force: true,
}
writeFileSync(planPath, JSON.stringify(plan), 'utf8')
const helper = path.join(import.meta.dirname, '..', 'lib', 'relaunch-helper.mjs')
const run = spawnSync(NODE, [helper, planPath], { encoding: 'utf8', timeout: 60000, windowsHide: true })
const statusPath = path.join(WORK, 'restart-status.json')
const st = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) : null
const err = (st && st.error) || ''
check('1a spawn 失败写 launch-failed', !!st && st.state === 'launch-failed' && err !== 'target missing', JSON.stringify({ state: st && st.state, error: err }).slice(0, 140))
check('1b helper 退出码非 0', run.status !== 0, 'status=' + run.status)
check('1c 宿主进程 B 已结束', !alive(B.pid))
check('1d 映像不符时不误杀 shell A', alive(A.pid))

// ---- 3. 探测路径 ----
const qqDataDir = process.env.QQ_DATA_DIR || path.join(os.homedir(), '.dsh-qqbot')
const origin = readFileSync(path.join(qqDataDir, 'gui-url.txt'), 'utf8').trim()
let probed = false
try { probed = (await fetch(origin + '/api/memory-archivist/status', { signal: AbortSignal.timeout(3000) })).ok } catch {}
check('3a gui-url.txt + status 探测可用', probed, origin)

try { A.kill(); B.kill() } catch {}
try { /* keep for debug */ } catch {}

const failed = results.filter((r) => !r.pass)
console.log('\nTOTAL ' + results.length + '  PASS ' + (results.length - failed.length) + '  FAIL ' + failed.length)
process.exit(failed.length ? 1 : 0)
