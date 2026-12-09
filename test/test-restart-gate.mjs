import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// plan.js 在模块顶层算好 PLAN_FILE，所以必须先把状态目录隔离到临时目录
const dir = mkdtempSync(path.join(os.tmpdir(), 'hk-gate-'))
process.env.HOUSEKEEPER_RESTART_DIR = dir

const { installRestart } = await import('../lib/restart.js')

const ctx = { reflect: { get: () => undefined } }
const svc = installRestart({ ctx, log: () => {}, qqDataDir: dir })
const results = []
function check(name, cond) { results.push((cond ? 'PASS ' : 'FAIL ') + name) }

const r1 = await svc.restart({ force: true })
check('service 层无票拒绝重启', r1.ok === false && r1.error && r1.error.code === 'needs-ticket')
const r2 = await svc.shutdown({ force: true })
check('service 层无票拒绝关闭', r2.ok === false && r2.error && r2.error.code === 'needs-ticket')
const r3 = await svc.restart({ force: true, ticket: 'forged-ticket' })
check('伪造票据被拒', r3.ok === false && r3.error.code === 'needs-ticket')

console.log(results.join('\n'))
const failed = results.filter((x) => x.startsWith('FAIL'))
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed')
rmSync(dir, { recursive: true, force: true })
process.exit(failed.length === 0 ? 0 : 1)
