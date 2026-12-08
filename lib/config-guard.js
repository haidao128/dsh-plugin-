/**
 * 配置护栏：qqbot 的 proactiveDelivery.externalTurns。
 *
 * 这条不是源码补丁，是 qqbot 自己的 schema + profile 里的配置，插件升级不会覆盖。
 * 但反过来有两个静默复发的可能：
 *   1. qqbot 升级后把字段改名/删掉 —— 配置还在，但已经不生效；
 *   2. 有人把配置改回 c2c / all —— 桌面说话又开始往 QQ 推。
 * 两种情况都不报错，只是「桌面回复又跑到 QQ 了」，很难当场发现。
 * 所以启动时查一眼：字段还在不在、我们的配置还是不是 off。坏了就说一声。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const QQ_PLUGIN = '@tencent-connect/dsh-qqbot'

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

  // 2) 我们的配置还是不是 off
  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  try {
    if (!existsSync(patchFile)) {
      problems.push('找不到 profile 的 cordis.patch.yml，externalTurns 配置可能丢了')
    } else {
      const text = readFileSync(patchFile, 'utf8')
      const matched = /externalTurns\s*:\s*['"]?([A-Za-z]+)/.exec(text)
      if (matched === null) {
        // 别人可能就想用 qqbot 默认值（c2c），不算故障，只记一行
        log('配置护栏：未配置 externalTurns，按 qqbot 默认值')
      } else if (matched[1] !== 'off') {
        problems.push('externalTurns=' + matched[1] + '（不是 off，桌面说话会重新推到 QQ）')
      }
    }
  } catch (error) {
    problems.push('读 cordis.patch.yml 失败：' + (error instanceof Error ? error.message : String(error)))
  }

  if (problems.length === 0) {
    log('配置护栏：externalTurns=off 正常')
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
