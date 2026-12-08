/**
 * 重启相关：路径解析、进程探测、plan/status 文件读写。
 *
 * 只 import node: 内置模块 —— 插件用 link: 安装时裸包名（@deepseek-ai/*）解析不到。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const LIB_ROOT = path.dirname(HERE)
/** 助手是独立文件（被杀进程不能 /T，否则把自己带走） */
export const HELPER = path.join(LIB_ROOT, 'relaunch-helper.mjs')

/**
 * 桌面版主程序兜底：从 DSH_APP_EXE / DSH_INSTALL_DIR 推，推不出来就留空
 * （launchTarget 会退回 process.execPath）——不写死任何人的安装路径。
 */
function detectAppExe() {
  const fromEnv = process.env.DSH_APP_EXE
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) return fromEnv
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    const candidate = path.join(installDir, 'DeepSeek Harness.exe')
    if (existsSync(candidate)) return candidate
  }
  return ''
}
export const APP_EXE_FALLBACK = detectAppExe()

/** plan / status / schedule 放独立目录，避免和 QQ 数据混在一起 */
export function stateDir() {
  return process.env.HOUSEKEEPER_RESTART_DIR || path.join(os.homedir(), '.dsh-housekeeper')
}

export const PLAN_FILE = path.join(stateDir(), 'restart-plan.json')
export const STATUS_FILE = path.join(stateDir(), 'restart-status.json')
export const SCHEDULE_FILE = path.join(stateDir(), 'restart-schedule.json')

export const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(LIB_ROOT, '..', 'package.json'), 'utf8')).version || '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}

/** 这个可执行文件本身就是 node 吗（不是 Electron 主程序） */
export function isNodeExe(file) {
  return /^node(\.exe)?$/i.test(path.basename(String(file || '')))
}

/**
 * 找一个能用跑 .mjs 的解释器。
 * 优先 DSH 自带的真 node；找不到才回落到 DSH_NODE_EXECUTABLE / process.execPath
 * —— 桌面版的这两个都是 Electron 主程序，得靠 ELECTRON_RUN_AS_NODE=1 才能当 node 用。
 */
export function nodeExecutable() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const candidates = []
  try {
    const root = path.join(dshHome, 'dsh-runtimes')
    for (const runtime of readdirSync(root)) {
      candidates.push(path.join(root, runtime, 'dependencies', 'node', 'bin', 'node.exe'))
      candidates.push(path.join(root, runtime, 'dependencies', 'node', 'node.exe'))
      candidates.push(path.join(root, runtime, 'node', 'bin', 'node.exe'))
      candidates.push(path.join(root, runtime, 'node', 'node.exe'))
    }
  } catch {
    /* 没有 dsh-runtimes 就跳过 */
  }
  if (isNodeExe(process.env.DSH_NODE_EXECUTABLE)) candidates.push(process.env.DSH_NODE_EXECUTABLE)
  if (isNodeExe(process.execPath)) candidates.push(process.execPath)
  for (const item of candidates) {
    try {
      if (item && existsSync(item)) return item
    } catch {
      /* 下一个 */
    }
  }
  return process.env.DSH_NODE_EXECUTABLE && existsSync(process.env.DSH_NODE_EXECUTABLE)
    ? process.env.DSH_NODE_EXECUTABLE
    : process.execPath
}

/**
 * 重启时要拉起的「应用」：
 *   - 桌面版：Electron 主程序，app 模式启动，不带任何参数
 *   - CLI 版：process.execPath 本身就是 node，要带原 argv
 */
export function launchTarget() {
  const execPath = process.execPath
  if (isNodeExe(execPath)) {
    return { cmd: execPath, args: process.argv.slice(1), mode: 'node' }
  }
  try {
    if (APP_EXE_FALLBACK && existsSync(APP_EXE_FALLBACK) && path.basename(execPath).toLowerCase() !== path.basename(APP_EXE_FALLBACK).toLowerCase()) {
      return { cmd: APP_EXE_FALLBACK, args: [], mode: 'app', cwd: path.dirname(APP_EXE_FALLBACK) }
    }
  } catch {
    /* 用 execPath 就行 */
  }
  return { cmd: execPath, args: [], mode: 'app', cwd: path.dirname(execPath) }
}

/** 桌面版里宿主进程的父进程就是 DeepSeek Harness.exe 主进程 */
export function parentAppPid() {
  const pid = Number(process.ppid)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/** 当前 GUI 地址：优先 DSH_WEB_URL */
export function currentOrigin() {
  const raw = process.env.DSH_WEB_URL
  if (typeof raw === 'string' && raw !== '') {
    try {
      return new URL(raw).origin
    } catch {
      /* 继续 */
    }
  }
  return null
}

/** 把当前 GUI 地址落盘，桌面重启脚本靠它找到插件接口；explicit 一般是请求的 Host 头 */
export function rememberOrigin(qqDataDir, explicit) {
  try {
    const origin = typeof explicit === 'string' && /^https?:\/\//.test(explicit)
      ? explicit.replace(/\/$/, '')
      : currentOrigin()
    if (!origin || !qqDataDir) return
    mkdirSync(qqDataDir, { recursive: true })
    writeFileSync(path.join(qqDataDir, 'gui-url.txt'), origin + '\n')
  } catch {
    /* 写不进去不影响重启本身 */
  }
}
