// test-uninstall-cleanup.mjs — 卸载清理脚本：预览不改、--yes 清数据/登记/入口、--profile 精确选择、--keep-data、DSH_HOME、补丁还原
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'uninstall-cleanup.mjs')
const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-housekeeper-uninstall-'))

function mkHome(name) {
  const home = path.join(baseTmp, name)
  fs.mkdirSync(home, { recursive: true })
  return home
}
function mkProfile(home, name, withHousekeeper = true, dshHome = path.join(home, '.dsh')) {
  const dir = path.join(dshHome, 'profiles', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), 'plugins: {}\n')
  const pkg = {
    dependencies: withHousekeeper ? { 'dsh-housekeeper': 'link:../../plugins/dsh-housekeeper', other: '1.0.0' } : { other: '1.0.0' },
    dsh: { profile: { bundles: withHousekeeper ? ['other-bundle', 'dsh-housekeeper'] : ['other-bundle'] } },
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  if (withHousekeeper) {
    const nm = path.join(dir, 'node_modules', 'dsh-housekeeper')
    fs.mkdirSync(nm, { recursive: true })
    fs.writeFileSync(path.join(nm, 'package.json'), '{"name":"dsh-housekeeper"}\n')
    fs.writeFileSync(path.join(dir, 'memory-archivist.json'), '{"notifyOwnerOpenid":"owner"}\n')
  }
  return dir
}
function mkData(home) {
  const stateDir = path.join(home, '.dsh-housekeeper')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'restart-plan.json'), '{"action":"restart"}\n')
  const qq = path.join(home, '.dsh-qqbot')
  fs.mkdirSync(qq, { recursive: true })
  const log = path.join(qq, 'memory-archivist.log')
  fs.writeFileSync(log, 'log\n')
  const mem = path.join(home, '.memory')
  fs.mkdirSync(path.join(mem, 'raw', 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(mem, 'log.md'), '# log\n')
  fs.writeFileSync(path.join(mem, 'raw', 'sessions', 'x.md'), 'T0\n')
  return { stateDir, log, mem }
}
function mkPatchBackup(profileDir, rel, original, patched) {
  const dir = path.join(profileDir, 'node_modules', ...rel.split('/'))
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.writeFileSync(dir, patched)
  fs.writeFileSync(dir + '.bak-housekeeper', original)
  return dir
}
function run(home, args = [], extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      USERPROFILE: home,
      HOME: home,
      DSH_HOME: extraEnv.DSH_HOME || path.join(home, '.dsh'),
      DSH_PROFILE_DIR: '',
      QQ_DATA_DIR: '',
      MEMORY_ARCHIVIST_LOG: '',
      MEMORY_ARCHIVIST_MEMORY: '',
      HOUSEKEEPER_RESTART_DIR: '',
    },
  })
}

test('卸载清理：预览不改，--yes 清数据/配置/登记/入口，保留用户数据与其它 profile', () => {
  const home = mkHome('home1')
  const desktop = mkProfile(home, 'desktop')
  const alt = mkProfile(home, 'alt')
  const { stateDir, log, mem } = mkData(home)
  const target = mkPatchBackup(desktop, '@tencent-connect/dsh-qqbot/lib/config.js', '// original\n', '// patched\n')

  const preview = run(home)
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /模式：预览/)
  assert.match(preview.stdout, /执行时删除/)
  assert.ok(fs.existsSync(stateDir), '预览不应删状态目录')
  assert.ok(fs.existsSync(log), '预览不应删日志')
  assert.ok(fs.existsSync(path.join(desktop, 'memory-archivist.json')), '预览不应删配置')
  assert.ok(fs.existsSync(path.join(desktop, 'node_modules', 'dsh-housekeeper')), '预览不应删入口')
  assert.equal(fs.readFileSync(target, 'utf8'), '// patched\n')

  const exec = run(home, ['--yes'])
  assert.equal(exec.status, 0, exec.stderr)
  assert.equal(fs.existsSync(stateDir), false, '状态目录应删除')
  assert.equal(fs.existsSync(log), false, '日志应删除')
  assert.equal(fs.existsSync(path.join(desktop, 'memory-archivist.json')), false, '插件配置应删除')
  assert.equal(fs.existsSync(path.join(desktop, 'node_modules', 'dsh-housekeeper')), false, 'desktop 入口应删除')
  const pkg = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'))
  assert.equal('dsh-housekeeper' in pkg.dependencies, false)
  assert.deepEqual(pkg.dsh.profile.bundles, ['other-bundle'])
  assert.equal(pkg.dependencies.other, '1.0.0', '其它依赖保留')
  assert.ok(fs.existsSync(path.join(alt, 'node_modules', 'dsh-housekeeper')), 'alt 不应被动')
  assert.ok(fs.existsSync(path.join(alt, 'memory-archivist.json')), 'alt 配置不应被动')
  assert.ok(fs.existsSync(path.join(alt, 'package.json')))
  assert.equal(JSON.parse(fs.readFileSync(path.join(alt, 'package.json'), 'utf8')).dependencies['dsh-housekeeper'], 'link:../../plugins/dsh-housekeeper')
  assert.equal(fs.readFileSync(target, 'utf8'), '// patched\n', '未加 --restore-patches 不应还原补丁')
  assert.ok(fs.existsSync(target + '.bak-housekeeper'), '补丁备份应保留')
  assert.ok(fs.existsSync(path.join(mem, 'raw', 'sessions', 'x.md')), '用户数据必须保留')
  assert.ok(fs.existsSync(path.join(mem, 'log.md')), '记忆库必须保留')
})

test('卸载清理：--profile 精确选择、--keep-data 保留数据、--restore-patches 还原补丁', () => {
  const home = mkHome('home2')
  const work = mkProfile(home, 'work')
  const alt = mkProfile(home, 'alt2')
  const data = mkData(home)
  const target = mkPatchBackup(alt, '@tencent-connect/dsh-qqbot/lib/config.js', '// original\n', '// patched\n')

  // 无 desktop 且两个 profile 都登记：自动判断报错，显式 --profile 可执行
  const amb = run(home)
  assert.equal(amb.status, 2)
  assert.match(amb.stderr, /多个 profile 都登记了 dsh-housekeeper/)
  assert.ok(fs.existsSync(data.stateDir))

  const exec = run(home, ['--profile', 'alt2', '--yes', '--keep-data', '--restore-patches'])
  assert.equal(exec.status, 0, exec.stderr)
  assert.ok(fs.existsSync(data.stateDir), '--keep-data 应保留状态目录')
  assert.ok(fs.existsSync(data.log), '--keep-data 应保留日志')
  assert.ok(fs.existsSync(path.join(alt, 'memory-archivist.json')), '--keep-data 应保留插件配置')
  assert.equal(fs.existsSync(path.join(alt, 'node_modules', 'dsh-housekeeper')), false, 'alt2 入口应移除')
  const pkg = JSON.parse(fs.readFileSync(path.join(alt, 'package.json'), 'utf8'))
  assert.equal('dsh-housekeeper' in pkg.dependencies, false)
  assert.deepEqual(pkg.dsh.profile.bundles, ['other-bundle'])
  assert.ok(fs.existsSync(path.join(work, 'node_modules', 'dsh-housekeeper')), 'work 不应被动')
  assert.equal(fs.readFileSync(target, 'utf8'), '// original\n', '--restore-patches 应还原原文')
  assert.equal(fs.existsSync(target + '.bak-housekeeper'), false, '还原后应删除备份')
  assert.ok(fs.existsSync(path.join(data.mem, 'raw', 'sessions', 'x.md')))
})

test('卸载清理：支持 DSH_HOME 覆盖与参数校验', () => {
  const home = mkHome('home3')
  const dshHome = path.join(home, 'custom-dsh')
  const profile = mkProfile(home, 'desktop', true, dshHome)
  const data = mkData(home)

  const help = run(home, ['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /用法:/)
  const bad = run(home, ['--nope'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /未知参数/)
  const missing = run(home, ['--profile'])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /--profile 需要/)

  const exec = run(home, ['--yes'], { DSH_HOME: dshHome })
  assert.equal(exec.status, 0, exec.stderr)
  assert.match(exec.stdout, /DSH_HOME：.*custom-dsh/)
  assert.equal(fs.existsSync(path.join(profile, 'node_modules', 'dsh-housekeeper')), false)
  assert.equal(fs.existsSync(path.join(profile, 'memory-archivist.json')), false)
  assert.equal(fs.existsSync(data.stateDir), false)
})
