import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profileName = process.env.DSH_PROFILE || 'desktop'
const prodPath = path.join(dshHome, 'profiles', profileName, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'features', 'approval-channel.js')
const prod = fs.readFileSync(prodPath, 'utf8')
if (!prod.includes('dualPark(')) {
  console.log('SKIP: 当前安装的 approval-channel.js 还没打 qqbot.approval-dual（重启 housekeeper 后生效）')
  process.exit(0)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-dual-test-'))
const fdir = path.join(tmp, 'features')
fs.mkdirSync(fdir, { recursive: true })
fs.copyFileSync(prodPath, path.join(fdir, 'approval-channel.js'))
fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ type: 'module' }))
fs.writeFileSync(path.join(fdir, 'button-utils.js'), 'export function decodeButtonData() { return null }\n')
fs.writeFileSync(path.join(fdir, 'approval-renderer.js'), 'export function buildApprovalText() { return "t" }\nexport function buildApprovalKeyboard(n) { return { n } }\n')

const { ApprovalChannel } = await import(pathToFileURL(path.join(fdir, 'approval-channel.js')).href)
const logger = { info() { }, warn() { }, error() { } }
const mk = (sent = []) => new ApprovalChannel({}, { sendMarkdown: async (target, text) => { sent.push({ target, text }) } }, { access: { c2cMode: 'allowlist', c2cAllow: [] } }, logger, undefined)
const record = { sessionKey: 'sk1', sessionId: 'sid1' }
const target = { scope: 'c2c', targetId: 'u1' }
const deferred = () => { let res, rej; const p = new Promise((a, b) => { res = a; rej = b }); return { promise: p, resolve: res, reject: rej } }
const tick = () => new Promise((r) => setTimeout(r, 0))

// 1. QQ 先答：返回结果并 abort 组合信号（桌面端收到 cancel）
{
  const ch = mk()
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const req = { toolName: 'restart_dsh', reason: 'x' }
  const p = ch.dualPark(record, target, req, () => desk.promise)
  assert.ok(req.signal instanceof AbortSignal)
  assert.equal(req.signal.aborted, false)
  qq.resolve('allowed-once')
  assert.equal(await p, 'allowed-once')
  assert.equal(req.signal.aborted, true)
  desk.resolve('rejected')
  await tick()
}

// 2. 桌面先答：清理 pending 并取消 QQ
{
  const sent = []
  const ch = mk(sent)
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const req = { toolName: 'restart_dsh', reason: 'x' }
  let cancelled = null
  const entry = { request: req, resolve: (v) => { cancelled = v }, onAbort: () => { } }
  ch.pending.set('sk1', entry)
  const p = ch.dualPark(record, target, req, () => desk.promise)
  desk.resolve('rejected')
  assert.equal(await p, 'rejected')
  assert.equal(ch.pending.has('sk1'), false)
  assert.equal(cancelled, 'cancelled')
  assert.equal(req.signal.aborted, true)
  await tick()
  assert.equal(sent.length, 1, '桌面先答应发一条作废通知')
  assert.match(sent[0].text, /已拒绝/)
  assert.match(sent[0].text, /作废/)
  assert.match(sent[0].text, /restart_dsh/)
  assert.equal(sent[0].target.forceProactive, true)
  qq.resolve('allowed-once')
  await tick()
}

// 2b. 桌面先答批准：通知文案是已批准
{
  const sent = []
  const ch = mk(sent)
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const req = { toolName: 'restart_dsh', reason: 'x' }
  const p = ch.dualPark(record, target, req, () => desk.promise)
  desk.resolve('allowed-once')
  assert.equal(await p, 'allowed-once')
  await tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /已批准/)
  assert.match(sent[0].text, /作废/)
  qq.resolve('rejected')
  await tick()
}

// 2c. QQ 先答：不发桌面作废通知
{
  const sent = []
  const ch = mk(sent)
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const req = { toolName: 'restart_dsh', reason: 'x' }
  const p = ch.dualPark(record, target, req, () => desk.promise)
  qq.resolve('allowed-once')
  assert.equal(await p, 'allowed-once')
  await tick()
  assert.equal(sent.length, 0)
  desk.resolve('rejected')
  await tick()
}

// 3. QQ unavailable -> 继续等桌面
{
  const ch = mk()
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const req = { toolName: 'restart_dsh', reason: 'x' }
  const p = ch.dualPark(record, target, req, () => desk.promise)
  qq.resolve('unavailable')
  await tick()
  let done = false
  const winner = p.then((v) => { done = true; return v })
  await tick()
  assert.equal(done, false)
  desk.resolve('allowed-once')
  assert.equal(await winner, 'allowed-once')
}

// 4. 两侧都 unavailable
{
  const ch = mk()
  const req = { toolName: 'restart_dsh', reason: 'x' }
  ch.park = () => Promise.resolve('unavailable')
  const p = ch.dualPark(record, target, req, () => Promise.resolve('unavailable'))
  assert.equal(await p, 'unavailable')
}

// 5. next 抛异常
{
  const ch = mk()
  const req = { toolName: 'restart_dsh', reason: 'x' }
  ch.park = () => Promise.resolve('unavailable')
  const p = ch.dualPark(record, target, req, () => { throw new Error('boom') })
  assert.equal(await p, 'unavailable')
}

// 6. 已有 signal 被 abort：组合信号仍然收到
{
  const ch = mk()
  const qq = deferred(), desk = deferred()
  ch.park = () => qq.promise
  const base = new AbortController()
  const req = { toolName: 'restart_dsh', reason: 'x', signal: base.signal }
  const p = ch.dualPark(record, target, req, () => desk.promise)
  let aborted = false
  req.signal.addEventListener('abort', () => { aborted = true })
  base.abort()
  assert.equal(aborted, true)
  qq.resolve('cancelled')
  assert.equal(await p, 'cancelled')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log('ALL DUAL TESTS PASS')
