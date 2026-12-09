import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'hk-origin-'))
process.env.HOUSEKEEPER_RESTART_DIR = dir
const statusFile = path.join(dir, 'restart-status.json')
const at = '2026-12-08T07:00:00.000Z'
writeFileSync(statusFile, JSON.stringify({ state: 'ready', origin: '', at }), 'utf8')

const { installRestart } = await import('../lib/restart.js')
const svc = installRestart({ ctx: {}, log: () => {}, qqDataDir: dir })

let pass = 0, fail = 0
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); ok ? pass++ : fail++ }

svc.rememberOrigin('http://127.0.0.1:9999')
let st = JSON.parse(readFileSync(statusFile, 'utf8'))
check('空 origin 被补上', st.origin === 'http://127.0.0.1:9999', st.origin)
check('at 未被改动', st.at === at, st.at)

svc.rememberOrigin('http://127.0.0.1:1234')
st = JSON.parse(readFileSync(statusFile, 'utf8'))
check('已有 origin 不被覆盖', st.origin === 'http://127.0.0.1:9999', st.origin)

// 非 http 的显式值要忽略
svc.rememberOrigin('ftp://x')
st = JSON.parse(readFileSync(statusFile, 'utf8'))
check('非法协议不写入', st.origin === 'http://127.0.0.1:9999', st.origin)

rmSync(dir, { recursive: true, force: true })
console.log('\nTOTAL ' + (pass + fail) + '  PASS ' + pass + '  FAIL ' + fail)
process.exit(fail ? 1 : 0)
