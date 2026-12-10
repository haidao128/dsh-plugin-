#!/usr/bin/env node
/**
 * dsh-housekeeper 卸载清理
 *
 * 用法：
 *   node scripts/uninstall-cleanup.mjs                          只看会清什么（不删任何东西）
 *   node scripts/uninstall-cleanup.mjs --yes                    执行（删 restart 状态目录 + 日志）
 *   node scripts/uninstall-cleanup.mjs --yes --restore-patches   同时把 .bak-housekeeper 备份还原回第三方插件
 *
 * 说明：
 * - 清「重启/定时」状态目录（restart-plan/status/schedule + helper.vbs）与插件日志 memory-archivist.log。
 * - --restore-patches 把补丁自愈写进第三方插件的改动还原（QQ 插件 config.js/outbound.js 等 5 处）。
 * - 记忆库（~/.memory）与群会话归档是用户数据，本脚本不删，只提示位置。
 * - profile 登记与插件源码目录留给手动删除（命令会打印）。
 * - profile 目录自动探测（DSH_PROFILE_DIR → 带 cordis.patch.yml 的 profile → desktop），
 *   别人的 profile 名不是 desktop 也能找对路径；插件配置 memory-archivist.json 会单独提示。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()

/** 与运行时一致：优先 DSH_PROFILE_DIR，否则找带 cordis.patch.yml 的 profile，最后退回 desktop */
function resolveProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const base = path.join(HOME, '.dsh', 'profiles')
  try {
    const dirs = fs.readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(base, d.name))
    return dirs.find((d) => fs.existsSync(path.join(d, 'cordis.patch.yml')))
      || dirs.find((d) => path.basename(d) === 'desktop')
      || path.join(base, 'desktop')
  } catch {
    return path.join(base, 'desktop')
  }
}

const PROFILE_DIR = resolveProfileDir()
const STATE_DIR = process.env.HOUSEKEEPER_RESTART_DIR || path.join(HOME, '.dsh-housekeeper')
const PROFILE_PKG = path.join(PROFILE_DIR, 'package.json')
const NODE_MODULES = path.join(PROFILE_DIR, 'node_modules')
const ARCHIVE_CONFIG = path.join(PROFILE_DIR, 'memory-archivist.json')
const PLUGIN_DIR = path.join(HOME, '.dsh', 'plugins', 'dsh-housekeeper')
const MEMORY_DIR = path.join(HOME, '.memory')
const LOG_FILE = path.join(HOME, '.dsh-qqbot', 'memory-archivist.log')

const PATCH_ROOTS = [
  path.join(NODE_MODULES, '@tencent-connect', 'dsh-qqbot', 'lib'),
  path.join(NODE_MODULES, 'dsh-remember', 'lib'),
]

const args = new Set(process.argv.slice(2))
const yes = args.has('--yes')
const restorePatches = args.has('--restore-patches')

function dirSize(p) {
  let total = 0
  let files = 0
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name)
      try {
        if (ent.isDirectory()) walk(full)
        else { total += fs.statSync(full).size; files += 1 }
      } catch { /* skip */ }
    }
  }
  walk(p)
  return { total, files }
}

function fmt(n) {
  if (n > 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  if (n > 1024) return (n / 1024).toFixed(1) + ' KB'
  return n + ' B'
}

function findPatchBackups() {
  const out = []
  const walk = (d) => {
    if (!fs.existsSync(d)) return
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.endsWith('.bak-housekeeper')) out.push(full)
    }
  }
  for (const root of PATCH_ROOTS) walk(root)
  return out
}

console.log('== dsh-housekeeper 卸载清理 ==')
console.log(yes ? '模式：执行（--yes）' : '模式：预览（加 --yes 才会删）')
console.log('')

// 1. 重启状态目录
if (fs.existsSync(STATE_DIR)) {
  const s = dirSize(STATE_DIR)
  console.log('[重启状态目录] ' + STATE_DIR + '（' + s.files + ' 个文件，' + fmt(s.total) + '）')
  for (const f of fs.readdirSync(STATE_DIR)) console.log('  - ' + f)
  if (yes) {
    fs.rmSync(STATE_DIR, { recursive: true, force: true })
    console.log('  → 已删除')
  } else {
    console.log('  → 执行时删除')
  }
} else {
  console.log('[重启状态目录] ' + STATE_DIR + ' 不存在，跳过')
}

// 2. 插件日志
if (fs.existsSync(LOG_FILE)) {
  console.log('[插件日志] ' + LOG_FILE + '（' + fmt(fs.statSync(LOG_FILE).size) + '）')
  if (yes) {
    fs.rmSync(LOG_FILE, { force: true })
    console.log('  → 已删除')
  } else {
    console.log('  → 执行时删除')
  }
} else {
  console.log('[插件日志] ' + LOG_FILE + ' 不存在，跳过')
}

// 3. 第三方插件补丁（.bak-housekeeper 备份 = 打补丁前原文）
const baks = findPatchBackups()
if (baks.length > 0) {
  console.log('[补丁备份] 发现 ' + baks.length + ' 个 .bak-housekeeper（补丁自愈改过的第三方插件）')
  for (const b of baks) console.log('  - ' + b)
  if (yes && restorePatches) {
    for (const b of baks) {
      const target = b.replace(/\.bak-housekeeper$/, '')
      if (fs.existsSync(target)) {
        fs.copyFileSync(b, target)
        fs.rmSync(b)
        console.log('  → 已还原 ' + target)
      } else {
        console.log('  ⚠ 目标不存在，跳过：' + target)
      }
    }
  } else if (yes) {
    console.log('  → 加 --restore-patches 可把改动还原回原文（执行时）')
  } else {
    console.log('  → 执行时加 --restore-patches 还原')
  }
} else {
  console.log('[补丁备份] 未发现 .bak-housekeeper，跳过')
}

// 4. profile 登记
let pkg = null
try { pkg = JSON.parse(fs.readFileSync(PROFILE_PKG, 'utf8')) } catch { /* ignore */ }
const inDeps = pkg && pkg.dependencies && pkg.dependencies['dsh-housekeeper']
const inBundles = pkg && Array.isArray(pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles)
  && pkg.dsh.profile.bundles.includes('dsh-housekeeper')

console.log('')
console.log('== 用户数据（本脚本不删）==')
console.log('记忆库：' + MEMORY_DIR + (fs.existsSync(MEMORY_DIR) ? '（保留）' : '（不存在）'))
console.log('群归档：' + path.join(MEMORY_DIR, 'raw', 'sessions') + '（保留）')

console.log('')
console.log('== 还需要手动处理（脚本不碰）==')
console.log('1) profile 登记：' + PROFILE_PKG)
console.log('   dependencies.dsh-housekeeper=' + (inDeps ? '存在（删掉）' : '无') + '，bundles 里' + (inBundles ? '存在' : '无'))
console.log('2) node_modules junction：' + path.join(NODE_MODULES, 'dsh-housekeeper'))
console.log('3) 插件源码目录：' + PLUGIN_DIR)
console.log('4) 插件配置（含通知 openid，脚本不删）：' + ARCHIVE_CONFIG + (fs.existsSync(ARCHIVE_CONFIG) ? '（存在，手动删）' : '（不存在）'))
console.log('5) 建议顺序：npm remove dsh-housekeeper → 删源码目录 → 跑清理脚本 → 重启 DSH')
console.log('')
console.log('完成' + (yes ? '' : '（预览模式，未做任何修改）'))
