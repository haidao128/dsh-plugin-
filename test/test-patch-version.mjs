import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { repairPatches } from '../lib/patches.js'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'hk-patchver-'))
function withVersion(pkg, version) {
  const dir = path.join(tmp, 'node_modules', ...pkg.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version }))
}

let fails = 0
function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' -> ' + detail))
  if (!ok) fails++
}

// 1. qqbot 升到没验证过的版本
withVersion('@tencent-connect/dsh-qqbot', '9.9.9')
withVersion('dsh-help-me-to-ask', '1.0.5')
withVersion('dsh-remember', '0.3.2')
withVersion('dsh-plugin-memory', '0.22.4')
let r = repairPatches(tmp)
const qq = r.filter((x) => x.plugin === '@tencent-connect/dsh-qqbot')
check('qqbot 10 条都识别到版本', qq.length === 10, String(qq.length))
check('qqbot 版本读对', qq.every((x) => x.pluginVersion === '9.9.9'), JSON.stringify(qq.map((x) => x.pluginVersion)))
check('qqbot 全标 untested', qq.every((x) => x.versionState === 'untested'), JSON.stringify(qq.map((x) => x.versionState)))
check('文件不存在记 missing-file', qq.every((x) => x.status === 'missing-file'), qq.map((x) => x.status).join(','))
const hta = r.find((x) => x.id === 'help-me-to-ask.skip-group-sessions')
check('hta verified', hta.versionState === 'verified', JSON.stringify(hta))
const rem = r.find((x) => x.id === 'remember.skip-group-sessions')
check('remember verified', rem.versionState === 'verified', JSON.stringify(rem))
const mem = r.find((x) => x.id === 'memory.injection-marker')
check('memory 0.22.4 verified', mem.versionState === 'verified', JSON.stringify(mem))
check('verified 列表带出来', JSON.stringify(qq[0].verified) === '["0.5.5","0.5.6"]', JSON.stringify(qq[0].verified))

// 2. 版本文件读不到 -> unknown（新目录，避开进程内版本缓存）
const tmp2 = mkdtempSync(path.join(os.tmpdir(), 'hk-patchver2-'))
r = repairPatches(tmp2)
const qq2 = r.filter((x) => x.plugin === '@tencent-connect/dsh-qqbot')
check('读不到版本 -> unknown', qq2.every((x) => x.versionState === 'unknown' && x.pluginVersion === null), JSON.stringify(qq2[0]))

rmSync(tmp, { recursive: true, force: true })
rmSync(tmp2, { recursive: true, force: true })
console.log(fails === 0 ? 'ALL PASS' : 'FAILED ' + fails)
process.exitCode = fails === 0 ? 0 : 1
