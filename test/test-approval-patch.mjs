
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { PATCHES, repairPatches } from '../lib/patches.js'

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const prodPath = path.join(dshHome, 'profiles', process.env.DSH_PROFILE || 'desktop', 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib', 'features', 'approval-channel.js')
const prod = fs.readFileSync(prodPath, 'utf8')
const patch = PATCHES.find((p) => p.id === 'qqbot.approval-session-fallback')
const { anchor, replacement } = patch.ops[0]
const original = prod.replace(replacement, anchor)
console.log('reverse-ok:', original !== prod)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hk-approval-'))
const libDir = path.join(tmp, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'lib')
fs.mkdirSync(path.join(libDir, 'features'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'node_modules', '@tencent-connect', 'dsh-qqbot', 'package.json'), JSON.stringify({ name: '@tencent-connect/dsh-qqbot', version: '0.5.6' }))
fs.writeFileSync(path.join(libDir, 'features', 'approval-channel.js'), original)

const first = repairPatches(tmp)
const hit = first.find((r) => r.id === patch.id)
console.log('first:', hit.status, hit.pluginVersion, hit.versionState)
const after = fs.readFileSync(path.join(libDir, 'features', 'approval-channel.js'), 'utf8')
console.log('identical-to-prod:', after === prod)

const second = repairPatches(tmp)
console.log('second:', second.find((r) => r.id === patch.id).status)
fs.rmSync(tmp, { recursive: true, force: true })
