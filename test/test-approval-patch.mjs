
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { PATCHES, repairPatches } from '../lib/patches.js'

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const profileName = process.env.DSH_PROFILE || 'desktop'
const rel = path.join('node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'features', 'approval-channel.js')
const prodPath = path.join(dshHome, 'profiles', profileName, rel)
const prod = fs.readFileSync(prodPath, 'utf8')
const filePatches = PATCHES.filter((p) => p.file === rel)

// 把所有作用于该文件的补丁按应用顺序逆序还原，得到未打这些补丁的原始文件
let original = prod
for (const patch of [...filePatches].reverse()) {
  for (const op of [...patch.ops].reverse()) {
    const variants = op.variants ?? [{ anchor: op.anchor, replacement: op.replacement }]
    for (const v of variants) {
      if (original.includes(v.replacement)) original = original.replace(v.replacement, () => v.anchor)
    }
  }
}
const markersLeft = filePatches.filter((p) => original.includes(p.marker)).map((p) => p.id)
console.log('reverse-ok:', original !== prod && markersLeft.length === 0,
  markersLeft.length ? '(markers left: ' + markersLeft.join(',') + ')' : '')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-approval-'))
const libDir = path.join(tmp, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib')
fs.mkdirSync(path.join(libDir, 'features'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'package.json'), JSON.stringify({ name: '@tencent-connect/dsh-qqbot', version: '0.5.6' }))
fs.writeFileSync(path.join(libDir, 'features', 'approval-channel.js'), original)

const first = repairPatches(tmp)
const relevant = first.filter((r) => r.id.startsWith('qqbot.approval') || r.id.startsWith('qqbot.housekeeper'))
console.log('first:', relevant.map((r) => r.id + '=' + r.status).join(', '))
const after = fs.readFileSync(path.join(libDir, 'features', 'approval-channel.js'), 'utf8')
console.log('identical-to-prod:', after === prod)

const second = repairPatches(tmp)
console.log('second:', second.filter((r) => r.id.startsWith('qqbot.approval') || r.id.startsWith('qqbot.housekeeper')).map((r) => r.id + '=' + r.status).join(', '))
fs.rmSync(tmp, { recursive: true, force: true })
