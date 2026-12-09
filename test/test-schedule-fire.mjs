import path from 'node:path'
import { mkdirSync, rmSync, readFileSync } from 'node:fs'

const WORK = path.join(process.cwd(), 'sched-test')
rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
process.env.HOUSEKEEPER_RESTART_DIR = WORK

const { saveSchedule, loadSchedule } = await import('../lib/restart/schedule.js')
const { startScheduler } = await import('../lib/restart/schedule.js')

const pad = (n) => String(n).padStart(2, '0')
const target = new Date(Date.now() + 70000)
const at = pad(target.getHours()) + ':' + pad(target.getMinutes())
saveSchedule({ enabled: true, mode: 'daily', at })

let fired = null
const logs = []
const svc = {
  restart: async (options) => {
    fired = options
    return { ok: true }
  },
}
const scheduler = startScheduler({ service: svc, log: (line) => logs.push(line) })
const next = scheduler.arm()
console.log('now', new Date().toString(), 'at', at, 'next', next && next.toString())

const started = Date.now()
while (!fired && Date.now() - started < 95000) {
  await new Promise((r) => setTimeout(r, 1000))
}
scheduler.clear()

const confAfter = loadSchedule()
const pass1 = !!fired && fired.force === true && fired.reason === 'schedule'
const pass2 = !!confAfter.lastFiredAt
console.log(pass1 ? 'PASS D1 到点调用 restart(force:true, reason:schedule)' : 'FAIL D1 fired=' + JSON.stringify(fired))
console.log((pass2 ? 'PASS' : 'FAIL') + ' D2 写回 lastFiredAt=' + confAfter.lastFiredAt)
console.log('waitedMs', Date.now() - started)
console.log('logs', JSON.stringify(logs))
rmSync(WORK, { recursive: true, force: true })
process.exit(pass1 && pass2 ? 0 : 1)
