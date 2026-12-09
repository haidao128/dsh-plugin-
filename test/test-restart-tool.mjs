import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { installRestartTool } from '../lib/restart/tool.js'

// 隔离一个假 QQ 数据目录：只有主人私聊 session-a 在里面
const dir = path.join(os.tmpdir(), 'hk-tool-test-' + process.pid)
mkdirSync(dir, { recursive: true })
writeFileSync(path.join(dir, 'model-prefs.json'), JSON.stringify({
  sessionIds: { 'qqbot:1906608501:c2c:OWNEROPENID': 'session-a' },
}))

const out = []
const log = (s) => out.push(s)
let registered = null
let decision = 'allowed-once'
let restarted = null
const ctx = {
  get: (n) => n === 'tools' ? {
    register: (def) => { registered = def; return () => { registered = null } }
  } : n === 'approval' ? {
    request: async (req) => { out.push('approval:' + req.toolName + ':' + req.reason); return decision }
  } : undefined,
}
const service = { restart: async (o) => { restarted = o; return { ok: true } } }
const agent = { id: 'x', session: { id: 'session-a' } }

let failed = null
function check(name, cond) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name)
  if (!cond) failed = name
}

try {
  installRestartTool({ ctx, service, qqDataDir: dir, ownerOpenid: 'OWNEROPENID', log })
  check('已注册且名字正确', registered && registered.name === 'restart_dsh')

  let r = await registered.execute({}, { agent })
  await new Promise((res) => setTimeout(res, 5600))
  console.log('allow ->', JSON.stringify(r), 'restarted=', JSON.stringify(restarted))
  check('主人的私聊：弹审批并执行', r.ok === true && restarted && restarted.force === true)

  decision = 'rejected'; restarted = null
  r = await registered.execute({ reason: '测试拒绝' }, { agent })
  await new Promise((res) => setTimeout(res, 200))
  console.log('reject ->', JSON.stringify(r))
  check('审批被拒绝则不执行', r.ok === false && r.decision === 'rejected' && restarted === null)

  r = await registered.execute({}, {})
  console.log('no-agent ->', JSON.stringify(r))
  check('没有 agent 则不执行', r.ok === false)

  // 别人的会话：不弹卡，直接拒绝
  decision = 'allowed-once'; restarted = null
  r = await registered.execute({}, { agent: { id: 'y', session: { id: 'session-b' } } })
  console.log('other-session ->', JSON.stringify(r))
  check('非主人私聊直接拒绝', r.ok === false && r.decision === 'wrong-session' && restarted === null)

  // 没配 owner：工具整体禁用
  registered = null
  installRestartTool({ ctx, service, qqDataDir: dir, ownerOpenid: '', log })
  r = await registered.execute({}, { agent })
  console.log('not-configured ->', JSON.stringify(r))
  check('没配 owner 时禁用', r.ok === false && r.decision === 'not-configured')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

if (failed) { console.error('FAILED: ' + failed); process.exit(1) }
console.log('ALL PASS')
