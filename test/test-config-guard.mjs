import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkProactiveDelivery } from '../lib/config-guard.js'

const REAL_YAML = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', 'yaml')

function makeProfile(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'))
  const qq = path.join(dir, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib')
  fs.mkdirSync(qq, { recursive: true })
  fs.writeFileSync(path.join(qq, 'config.js'), mode === 'no-field'
    ? 'export const Config = {}'
    : 'export const Config = { proactiveDelivery: { externalTurns: "off" } }')
  // 让 createRequire 在这个临时目录里也能找到 yaml
  try {
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
    fs.symlinkSync(REAL_YAML, path.join(dir, 'node_modules', 'yaml'), 'junction')
  } catch { /* 没有 yaml 就走文本分支 */ }
  const yaml = mode === 'missing' ? '- id: im-qqbot\n  config:\n    appId: "1"\n' : mode === 'bare'
    ? '- id: im-qqbot\n  config:\n    proactiveDelivery:\n      externalTurns: off\n'
    : mode === 'c2c'
      ? '- id: im-qqbot\n  config:\n    proactiveDelivery:\n      externalTurns: c2c\n'
      : mode === 'bool'
        ? '- id: im-qqbot\n  config:\n    proactiveDelivery:\n      externalTurns: false\n'
        : '- id: im-qqbot\n  config:\n    proactiveDelivery:\n      externalTurns: "off"\n'
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), yaml)
  fs.writeFileSync(path.join(dir, 'package.json'), '{}')
  return dir
}

let pass = 0, fail = 0
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS', name) }
  else { fail++; console.log('FAIL', name, JSON.stringify(extra)) }
}

// 1 带引号 off → 正常
{
  const dir = makeProfile('quoted')
  const r = checkProactiveDelivery({ profileDir: dir, log: () => {} })
  check('带引号 "off" 正常', r.ok === true, r.problems)
}
// 2 裸 off → 告警没加引号
{
  const dir = makeProfile('bare')
  const r = checkProactiveDelivery({ profileDir: dir, log: () => {} })
  check('裸 off 被告警', r.ok === false && r.problems.some(p => p.includes('没加引号')), r.problems)
}
// 3 c2c → 告警不是 off
{
  const dir = makeProfile('c2c')
  const r = checkProactiveDelivery({ profileDir: dir, log: () => {} })
  check('c2c 被告警', r.ok === false && r.problems.some(p => p.includes('不是 off')), r.problems)
}
// 4 布尔 false → 告警
{
  const dir = makeProfile('bool')
  const r = checkProactiveDelivery({ profileDir: dir, log: () => {} })
  check('布尔 false 被告警', r.ok === false, r.problems)
}
// 5 缺配置 → 只 log 不告警
{
  const dir = makeProfile('missing')
  const logs = []
  const r = checkProactiveDelivery({ profileDir: dir, log: (l) => logs.push(l) })
  check('缺配置不告警', r.ok === true && logs.some(l => l.includes('未配置')), { r, logs })
}
// 6 qqbot 源码没字段 → 告警
{
  const dir = makeProfile('no-field')
  const r = checkProactiveDelivery({ profileDir: dir, log: () => {} })
  check('字段消失被告警', r.ok === false && r.problems.some(p => p.includes('已经没有 proactiveDelivery')), r.problems)
}

console.log('----', pass + '/' + (pass + fail), 'PASS')
process.exitCode = fail === 0 ? 0 : 1
