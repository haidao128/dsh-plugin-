/**
 * 用 schtasks 起一个一次性任务来跑助手。
 *
 * 为什么绕这一圈：schtasks 的任务进程树独立于当前应用，
 * 后面 taskkill /F /T 杀掉应用整棵树时不会把助手一起带走。
 * 为什么用 VBS：wscript.exe 是 GUI 程序，不分配控制台，重启时桌面不会闪黑框
 * （老大 2026-12-08 反馈过直接跑 .cmd 会弹窗）。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { HELPER, PLAN_FILE, nodeExecutable, stateDir, writeJson } from './plan.js'

/** schtasks 的一次性开始时间，必须晚于当前时间（现在 +2 分钟） */
function scheduleClock() {
  const at = new Date(Date.now() + 2 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return pad(at.getHours()) + ':' + pad(at.getMinutes())
}

/**
 * 写 VBS → 建任务 → 立即运行，返回任务名。
 * 失败直接抛错（由 restart.js 回滚 pending 并写 failed）。
 */
export function scheduleHelper(plan, options = {}) {
  const planFile = options.planFile || PLAN_FILE
  const log = typeof options.log === 'function' ? options.log : () => {}
  mkdirSync(stateDir(), { recursive: true })
  const helperNode = (plan.helper && plan.helper.node) || nodeExecutable()
  const vbsPath = path.join(stateDir(), 'restart-helper.vbs')
  const esc = (s) => String(s).replace(/"/g, '""')
  const inner = '"' + helperNode + '" "' + HELPER + '" "' + planFile + '"'
  const vbsLines = [
    'Set sh = CreateObject("WScript.Shell")',
    'sh.Run "' + esc(inner) + '", 0, False',
    '',
  ]
  writeFileSync(vbsPath, vbsLines.join('\r\n'))

  const taskName = 'DSH-Housekeeper-' + Date.now().toString(36)
  plan.launcher = { kind: 'schtasks', name: taskName, vbs: vbsPath }
  writeJson(planFile, plan)

  const create = spawnSync('schtasks', [
    '/create', '/tn', taskName, '/tr', 'wscript.exe //B //Nologo "' + vbsPath + '"',
    '/sc', 'once', '/st', scheduleClock(), '/f',
  ], { encoding: 'utf8', windowsHide: true })
  if (create.status !== 0) {
    throw new Error('schtasks create 失败：' + String(create.stderr || create.stdout || create.status).trim())
  }
  const run = spawnSync('schtasks', ['/run', '/tn', taskName], { encoding: 'utf8', windowsHide: true })
  if (run.status !== 0) {
    throw new Error('schtasks run 失败：' + String(run.stderr || run.stdout || run.status).trim())
  }
  try {
    log('助手任务已启动：' + taskName)
  } catch {
    /* 日志失败不影响流程 */
  }
  return taskName
}
