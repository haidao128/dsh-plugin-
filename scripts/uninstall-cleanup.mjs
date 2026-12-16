#!/usr/bin/env node
/**
 * dsh-housekeeper 卸载清理
 *
 * 用法：
 *   node scripts/uninstall-cleanup.mjs                          预览：只列会清什么，不改任何东西
 *   node scripts/uninstall-cleanup.mjs --yes                    执行：清数据 + profile 登记 + node_modules 入口
 *   node scripts/uninstall-cleanup.mjs --yes --keep-data        保留数据（状态目录/日志/插件配置），只清登记与入口
 *   node scripts/uninstall-cleanup.mjs --profile <name|路径>     指定 profile（默认自动探测；多候选时建议显式指定）
 *   node scripts/uninstall-cleanup.mjs --yes --restore-patches  同时还原 .bak-housekeeper 备份并删除备份
 *
 * 说明：
 * - 清理顺序：先跑本脚本 → 删插件源码目录 → 按包管理器刷新 profile 锁文件（如有）→ 重启 DSH。
 * - 脚本只清 housekeeper 自己的数据、profile 登记与 node_modules 入口；删插件源码目录需要在脚本跑完后手动做（脚本就在源码目录里）。
 * - profile 选择优先级：DSH_PROFILE_DIR > --profile > 登记了 housekeeper 的 profile（唯一时）> desktop > 唯一 profile。
 * - 支持 DSH_HOME、QQ_DATA_DIR、MEMORY_ARCHIVIST_LOG、MEMORY_ARCHIVIST_MEMORY、HOUSEKEEPER_RESTART_DIR 环境变量。
 * - 记忆库与群归档是用户数据，不删除，只提示位置。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = os.homedir()
const envPath = (name, fallback) => {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}
const DSH_HOME = path.resolve(envPath('DSH_HOME', path.join(HOME, '.dsh')))
const PROFILES_ROOT = path.join(DSH_HOME, 'profiles')
const STATE_DIR = path.resolve(envPath('HOUSEKEEPER_RESTART_DIR', path.join(HOME, '.dsh-housekeeper')))
const QQ_DATA_DIR = path.resolve(envPath('QQ_DATA_DIR', path.join(HOME, '.dsh-qqbot')))
const LOG_FILE = path.resolve(envPath('MEMORY_ARCHIVIST_LOG', path.join(QQ_DATA_DIR, 'memory-archivist.log')))
const PLUGIN_SOURCE = path.join(DSH_HOME, 'plugins', 'dsh-housekeeper')

let yes = false
let keepData = false
let restorePatches = false
let profileArg = null
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--yes') yes = true
  else if (a === '--keep-data') keepData = true
  else if (a === '--restore-patches') restorePatches = true
  else if (a === '--profile') {
    profileArg = process.argv[++i] || ''
    if (!profileArg) { console.error('--profile 需要一个 profile 名或路径'); process.exit(2) }
  } else if (a.startsWith('--profile=')) profileArg = a.slice('--profile='.length)
  else if (a === '--help' || a === '-h') {
    console.log('用法: node scripts/uninstall-cleanup.mjs [--yes] [--keep-data] [--profile <name|path>] [--restore-patches]')
    process.exit(0)
  } else {
    console.error('未知参数：' + a)
    process.exit(2)
  }
}

function listProfileDirs() {
  try {
    return fs.readdirSync(PROFILES_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(PROFILES_ROOT, d.name))
  } catch { return [] }
}
function isProfileDir(dir) {
  return fs.existsSync(path.join(dir, 'cordis.patch.yml')) || fs.existsSync(path.join(dir, 'package.json'))
}
function readProfilePkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch { return null }
}
function hasHousekeeperRegistration(dir) {
  const pkg = readProfilePkg(dir)
  if (!pkg) return false
  const inDeps = Boolean(pkg.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, 'dsh-housekeeper'))
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
  return inDeps || bundles.includes('dsh-housekeeper')
}
function resolveProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return path.resolve(process.env.DSH_PROFILE_DIR)
  if (profileArg) {
    if (path.isAbsolute(profileArg) || /[\\/]/.test(profileArg)) return path.resolve(profileArg)
    return path.join(PROFILES_ROOT, profileArg)
  }
  const all = listProfileDirs().filter(isProfileDir)
  const registered = all.filter(hasHousekeeperRegistration)
  if (registered.length === 1) return registered[0]
  if (registered.length > 1) {
    const desktop = registered.find((d) => path.basename(d) === 'desktop')
    if (desktop) return desktop
    throw new Error('多个 profile 都登记了 dsh-housekeeper：' + registered.join(', ') + '；请用 --profile <name|路径> 指定')
  }
  const desktop = all.find((d) => path.basename(d) === 'desktop')
  if (desktop) return desktop
  if (all.length === 1) return all[0]
  if (all.length === 0) return path.join(PROFILES_ROOT, 'desktop')
  throw new Error('多个 profile 且无法判断目标：' + all.join(', ') + '；请用 --profile <name|路径> 指定')
}

let PROFILE_DIR
try {
  PROFILE_DIR = resolveProfileDir()
} catch (e) {
  console.error('错误：' + (e instanceof Error ? e.message : String(e)))
  process.exit(2)
}
const PROFILE_PKG = path.join(PROFILE_DIR, 'package.json')
const NODE_MODULES = path.join(PROFILE_DIR, 'node_modules')
const NM_ENTRY = path.join(NODE_MODULES, 'dsh-housekeeper')
const ARCHIVE_CONFIG = path.join(PROFILE_DIR, 'memory-archivist.json')

const PATCH_ROOTS = [
  path.join(NODE_MODULES, '@tencent-connect', 'dsh-qqbot', 'lib'),
  path.join(NODE_MODULES, 'dsh-remember', 'lib'),
  path.join(NODE_MODULES, 'dsh-help-me-to-ask'),
  path.join(NODE_MODULES, 'dsh-plugin-memory', 'lib'),
]

function resolveMemoryDir() {
  const fromEnv = envPath('MEMORY_ARCHIVIST_MEMORY', '')
  if (fromEnv) return path.resolve(fromEnv)
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(DSH_HOME, 'memory.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (typeof conf.memoryDir === 'string' && conf.memoryDir.trim()) return path.resolve(conf.memoryDir)
  } catch { /* fall back */ }
  return path.join(HOME, '.memory')
}
const MEMORY_DIR = resolveMemoryDir()

function pathExists(p) {
  try { fs.lstatSync(p); return true } catch { return false }
}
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
function removeLinkOrDir(p) {
  const st = fs.lstatSync(p)
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(p); return } catch { /* Windows junction */ }
    try { fs.rmdirSync(p); return } catch { /* fallback */ }
  }
  fs.rmSync(p, { recursive: true, force: true })
}
function findPatchBackups() {
  const out = []
  const walk = (d) => {
    if (!pathExists(d)) return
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
console.log(yes ? '模式：执行（--yes）' : '模式：预览（加 --yes 才会改）')
console.log('HOME：' + HOME)
console.log('DSH_HOME：' + DSH_HOME)
console.log('profile：' + PROFILE_DIR)
console.log('')

// 1. 数据：状态目录 / 日志 / 插件配置
for (const [label, p] of [
  ['数据目录', STATE_DIR],
  ['插件日志', LOG_FILE],
  ['插件配置', ARCHIVE_CONFIG],
]) {
  if (!pathExists(p)) {
    console.log('[' + label + '] ' + p + ' 不存在，跳过')
    continue
  }
  const st = fs.lstatSync(p)
  const detail = st.isDirectory() ? (() => { const s = dirSize(p); return s.files + ' 个文件，' + fmt(s.total) })() : fmt(st.size)
  console.log('[' + label + '] ' + p + '（' + detail + '）')
  if (keepData) console.log('  → 保留（--keep-data）')
  else if (yes) {
    fs.rmSync(p, { recursive: true, force: true })
    console.log('  → 已删除')
  } else console.log('  → 执行时删除')
}

// 2. profile 登记（dependencies + dsh.profile.bundles）
console.log('')
let pkg = null
try { pkg = readProfilePkg(PROFILE_DIR) } catch { /* ignore */ }
if (!pkg) {
  console.log('[profile 登记] 读不到 ' + PROFILE_PKG + '，跳过')
} else {
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : null
  const hasDep = Boolean(deps && Object.prototype.hasOwnProperty.call(deps, 'dsh-housekeeper'))
  const bundles = Array.isArray(pkg.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : null
  const hasBundle = Boolean(bundles && bundles.includes('dsh-housekeeper'))
  if (!hasDep && !hasBundle) {
    console.log('[profile 登记] 无 dsh-housekeeper 登记，跳过')
  } else {
    console.log('[profile 登记] ' + PROFILE_PKG + '：' + [hasDep ? 'dependencies.dsh-housekeeper' : null, hasBundle ? 'dsh.profile.bundles' : null].filter(Boolean).join(' + '))
    if (yes) {
      if (hasDep) delete pkg.dependencies['dsh-housekeeper']
      if (hasBundle) pkg.dsh.profile.bundles = bundles.filter((x) => x !== 'dsh-housekeeper')
      const tmp = PROFILE_PKG + '.tmp-' + process.pid + '-' + Date.now()
      fs.writeFileSync(tmp, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
      JSON.parse(fs.readFileSync(tmp, 'utf8'))
      fs.renameSync(tmp, PROFILE_PKG)
      console.log('  → 已移除依赖与 bundles 登记（已写回 package.json）')
    } else console.log('  → 执行时移除')
  }
}

// 3. node_modules 入口
console.log('')
if (pathExists(NM_ENTRY)) {
  let isLink = false
  try { isLink = fs.lstatSync(NM_ENTRY).isSymbolicLink() } catch { /* ignore */ }
  console.log('[node_modules 入口] ' + NM_ENTRY + '（' + (isLink ? '符号链接/junction，只删链接不动源码目录' : '实际目录') + '）')
  if (yes) {
    removeLinkOrDir(NM_ENTRY)
    console.log('  → 已移除')
  } else console.log('  → 执行时移除')
} else {
  console.log('[node_modules 入口] 不存在，跳过')
}

// 4. 其它也登记了 housekeeper 的 profile（只提示）
const otherProfiles = listProfileDirs().filter((d) => path.resolve(d) !== path.resolve(PROFILE_DIR) && hasHousekeeperRegistration(d))
if (otherProfiles.length) {
  console.log('')
  console.log('[其它 profile] 这些 profile 也登记了 dsh-housekeeper：' + otherProfiles.join(', '))
  console.log('  如需一并清理，请分别加 --profile <name|路径> 运行')
}

// 5. 第三方插件补丁（.bak-housekeeper 备份 = 打补丁前原文）
console.log('')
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
  } else if (restorePatches) {
    console.log('  → 执行时加 --yes 一起还原')
  } else {
    console.log('  → 执行时可加 --restore-patches 还原')
  }
} else {
  console.log('[补丁备份] 未发现 .bak-housekeeper，跳过')
}

// 6. 用户数据（不删）
console.log('')
console.log('== 用户数据（本脚本不删）==')
console.log('记忆库：' + MEMORY_DIR + (pathExists(MEMORY_DIR) ? '（保留）' : '（不存在）'))
console.log('群归档：' + path.join(MEMORY_DIR, 'raw', 'sessions') + '（保留）')

// 7. 手动步骤
console.log('')
console.log('== 还需手动完成 ==')
console.log('1) 删除插件源码目录（如存在）：' + PLUGIN_SOURCE)
console.log('   （脚本在源码目录内运行，删目录请在脚本结束后做；npm 安装则在 node_modules 内）')
console.log('2) 若 profile 使用 pnpm/npm 锁文件：本脚本已改 package.json，但锁文件可能仍含旧条目，请按你的包管理器刷新（如 pnpm install）；脚本不自动改锁文件')
console.log('3) 重启 DSH')
console.log('')
console.log('完成' + (yes ? '' : '（预览模式，未做任何修改）'))
