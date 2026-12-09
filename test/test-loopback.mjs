
import { readFileSync, writeFileSync, copyFileSync, existsSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const STATUS = path.join(os.homedir(), '.dsh-housekeeper', 'restart-status.json')
const BAK = STATUS + '.test-bak'
if (existsSync(STATUS)) copyFileSync(STATUS, BAK)
process.env.DSH_WEB_URL = 'http://127.0.0.1:12345'

const mod = await import('../lib/restart.js')
const { reconcileRestartBoot } = mod

const results = []
function write(value) {
  writeFileSync(STATUS, JSON.stringify(value, null, 2))
}
function check(name, cond, extra) {
  results.push((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + extra : ''))
}
const sent = []
const notify = (text) => { sent.push(text); return Promise.resolve({ ok: true }) }

// case 1: 重启中 → ready + 回执
write({ state: 'restarting', at: new Date(Date.now() - 8000).toISOString(), requestedAt: new Date(Date.now() - 9000).toISOString() })
let r = reconcileRestartBoot({ notify })
let saved = JSON.parse(readFileSync(STATUS, 'utf8'))
check('restarting -> ready', r.handled === true && r.state === 'ready', JSON.stringify(r))
check('status file ready', saved.state === 'ready' && saved.by === 'self', saved.state + '/' + saved.by)
check('receipt sent', sent.length === 1 && sent[0].includes('重启完成'), sent[0] || '(none)')

// case 2: 再调一次不该重复处理
sent.length = 0
r = reconcileRestartBoot({ notify })
check('ready -> noop', r.handled === false && sent.length === 0, JSON.stringify(r))

// case 3: launch-failed → 只提醒一次
write({ state: 'launch-failed', at: new Date(Date.now() - 5000).toISOString(), error: '新实例未在 60s 内响应' })
sent.length = 0
r = reconcileRestartBoot({ notify })
check('launch-failed -> notify once', r.handled === true && r.notified === true && sent.length === 1, JSON.stringify(r) + ' / ' + (sent[0] || ''))
sent.length = 0
r = reconcileRestartBoot({ notify })
check('second boot no repeat', r.handled === false && sent.length === 0, JSON.stringify(r))

// case 4: 太旧的不处理
write({ state: 'restarting', at: new Date(Date.now() - 20 * 60 * 1000).toISOString() })
sent.length = 0
r = reconcileRestartBoot({ notify })
check('stale ignored', r.handled === false && sent.length === 0, JSON.stringify(r))

// case 5: 普通启动（上次 quit）不处理
write({ state: 'quit', at: new Date(Date.now() - 2000).toISOString() })
sent.length = 0
r = reconcileRestartBoot({ notify })
check('quit noop', r.handled === false, JSON.stringify(r))

if (existsSync(BAK)) copyFileSync(BAK, STATUS)
if (existsSync(BAK)) rmSync(BAK)

console.log(results.join('\n'))
console.log(results.every((x) => x.startsWith('PASS')) ? 'ALL PASS' : 'HAS FAILURE')
