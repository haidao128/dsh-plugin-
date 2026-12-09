/**
 * 配置护栏：qqbot 的 proactiveDelivery.externalTurns。
 *
 * 这条不是源码补丁，是 qqbot 自己的 schema + profile 里的配置，插件升级不会覆盖。
 * 但反过来有三个静默复发的可能：
 *   1. qqbot 升级后把字段改名/删掉 —— 配置还在，但已经不生效；
 *   2. 有人把配置改回 c2c / all —— 桌面说话又开始往 QQ 推；
 *   3. 值没加引号被解析成布尔 false —— 文件里看着是 off，运行时回落默认 c2c。
 * 三种都不报错，只是「桌面回复又跑到 QQ 了」，很难当场发现。
 * 所以启动时查一眼：字段还在不在、配置还是不是字符串 "off"、YAML 解析出来还是不是 off。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const QQ_PLUGIN = '@tencent-connect/dsh-qqbot'

/** 从 profile 里拿 yaml 包（插件是 link 安装，自己 install 不到宿主依赖）。拿不到就返回 null。 */
function loadYaml(profileDir) {
  try {
    const require = createRequire(path.join(profileDir, 'package.json'))
    const YAML = require('yaml')
    if (YAML && typeof YAML.parse === 'function') return YAML
  } catch { /* 没有就降级 */ }
  return null
}

function findImQqbotSection(parsed) {
  if (!Array.isArray(parsed)) return null
  return parsed.find((item) => item && (item.id === 'im-qqbot' || item.name === QQ_PLUGIN)) || null
}

/**
 * @param {{ profileDir: string, log: (line: string) => void, notify?: (text: string) => void }} options
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function checkProactiveDelivery(options) {
  const { profileDir, log, notify } = options
  const problems = []

  // 1) qqbot 的 schema 还在不在。没装 qqbot 的用户直接跳过——这条护栏只对 QQ 场景有意义
  const pluginDir = path.join(profileDir, 'node_modules', ...QQ_PLUGIN.split('/'))
  try {
    if (!existsSync(pluginDir)) {
      log('配置护栏：没装 ' + QQ_PLUGIN + '，跳过')
      return { ok: true, problems }
    }
    const configFile = path.join(pluginDir, 'lib', 'config.js')
    if (!existsSync(configFile)) {
      problems.push('找不到 qqbot 的 config.js（' + configFile + '），无法确认 externalTurns 字段还在不在')
    } else {
      const source = readFileSync(configFile, 'utf8')
      if (!source.includes('proactiveDelivery') || !source.includes('externalTurns')) {
        problems.push('qqbot 的 config.js 里已经没有 proactiveDelivery.externalTurns 字段，这条配置会失效，需要在升级后重新确认推送策略')
      }
    }
  } catch (error) {
    problems.push('读 qqbot 配置源码失败：' + (error instanceof Error ? error.message : String(error)))
  }

  // 2) 配置文件里的值：必须是带引号的字符串 "off"
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  let patchText = null
  try {
    if (!existsSync(patchFile)) {
      problems.push('找不到 profile 的 cordis.patch.yml，externalTurns 配置可能丢了')
    } else {
      patchText = readFileSync(patchFile, 'utf8')
      const raw = /externalTurns\s*:\s*([^\s#]+)/.exec(patchText)
      if (raw === null) {
        // 别人可能就想用 qqbot 默认值（c2c），不算故障，只记一行
        log('配置护栏：未配置 externalTurns，按 qqbot 默认值')
      } else {
        const token = raw[1]
        const quoted = /^(['"])(.*)\1$/.exec(token)
        const value = quoted ? quoted[2] : token
        if (value !== 'off') {
          problems.push('externalTurns=' + JSON.stringify(value) + '（不是 off，桌面说话会重新推到 QQ）')
        } else if (quoted === null) {
          problems.push('externalTurns 的值没加引号（' + token + '），某些解析路径会把它当布尔 false 吃掉，请写成 "off"')
        }
      }
    }
  } catch (error) {
    problems.push('读 cordis.patch.yml 失败：' + (error instanceof Error ? error.message : String(error)))
  }

  // 3) 真解析一遍：YAML 解析后的值也必须是字符串 "off"
  const YAML = patchText === null ? null : loadYaml(profileDir)
  if (patchText !== null) {
    if (YAML === null) {
      log('配置护栏：profile 里没有 yaml 包，只做了文本检查')
    } else {
      try {
        const parsed = YAML.parse(patchText)
        const section = findImQqbotSection(parsed)
        if (section === null) {
          problems.push('cordis.patch.yml 里找不到 im-qqbot 配置段，externalTurns 配置可能丢了')
        } else {
          const config = section.config || {}
          const delivery = config.proactiveDelivery
          const value = delivery && typeof delivery === 'object' ? delivery.externalTurns : undefined
          if (value === undefined) {
            log('配置护栏：解析后未配置 externalTurns，按 qqbot 默认值')
          } else if (value !== 'off') {
            problems.push('externalTurns 解析后是 ' + JSON.stringify(value) + '（' + typeof value + '），不是字符串 "off"')
          }
        }
      } catch (error) {
        problems.push('解析 cordis.patch.yml 失败：' + (error instanceof Error ? error.message : String(error)))
      }
    }
  }

  if (problems.length === 0) {
    log('配置护栏：externalTurns="off" 正常（文本 + 解析双重检查）')
    return { ok: true, problems }
  }

  for (const problem of problems) log('配置护栏告警：' + problem)
  if (typeof notify === 'function') {
    try {
      void Promise.resolve(notify('⚠️ 配置护栏：' + problems.join('；') + '。桌面回复可能会重新推到 QQ，鱼鱼回头查。')).catch(() => {})
    } catch { /* 通知失败不影响启动 */ }
  }
  return { ok: false, problems }
}
