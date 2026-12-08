/**
 * 设置区的路由：让用户在界面里填「主人私聊 openid」，不用手改 json。
 *
 * 为什么要它：notifyOwnerOpenid 是唯一必须手填的配置，但 openid 是腾讯下发的
 * 黑盒 ID，插件没法安全地自动推断（多人私聊时会把别人认成主人）。所以提供
 * 「输入框 + 从最近私聊识别」两条路，由用户点一下才算数。
 *
 * 安全：
 *   - 读取只返回打码后的值（前 4 + … + 后 4），不把完整 openid 摊给任何本机进程
 *   - 写入要求同源（Origin/Referer 是 127.0.0.1/localhost），别的进程不能改
 *   - 候选列表用 POST，天然带 Origin，避免 GET 不带 Referer 时拿不到凭据
 *
 * 只 import node: 内置模块（link: 安装时裸包名解析不到）。
 */

import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const SETTINGS_ROUTES = ['/config', '/config/candidates']

/** 32 位十六进制是 qqbot openid 的常见形态，放宽到 8~128 位字母数字下划线横线 */
const OPENID_RE = /^[0-9A-Za-z_-]{8,128}$/

export function maskOpenid(value) {
  const text = String(value == null ? '' : value).trim()
  if (text === '') return ''
  if (text.length <= 8) return text.slice(0, 2) + '…'
  return text.slice(0, 4) + '…' + text.slice(-4)
}

export function isValidOpenid(value) {
  return OPENID_RE.test(String(value == null ? '' : value).trim())
}

/** 从 model-prefs.json 里找所有 c2c 会话（主人候选） */
export function readC2cCandidates(modelPrefsPath, sessionsDir) {
  let prefs = {}
  try {
    prefs = JSON.parse(readFileSync(modelPrefsPath, 'utf8'))
  } catch {
    return []
  }
  const sessionIds = prefs && typeof prefs.sessionIds === 'object' && prefs.sessionIds !== null ? prefs.sessionIds : {}
  const out = []
  for (const [key, sessionId] of Object.entries(sessionIds)) {
    const match = /^qqbot:[^:]+:c2c:([0-9A-Za-z_-]+)$/.exec(key)
    if (!match) continue
    if (typeof sessionId !== 'string' || sessionId === '') continue
    out.push({
      openid: match[1],
      masked: maskOpenid(match[1]),
      sessionId,
      activityAt: sessionActivityAt(sessionsDir, sessionId),
    })
  }
  out.sort((a, b) => (b.activityAt || 0) - (a.activityAt || 0))
  return out
}

/** 会话文件最后写入时间；找不到就是 0，仅用于排序，不参与判断 */
export function sessionActivityAt(sessionsDir, sessionId) {
  try {
    const entries = readdirSync(sessionsDir)
    for (const entry of entries) {
      const file = path.join(sessionsDir, entry, sessionId, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      return statSync(file).mtimeMs
    }
  } catch { /* 目录不存在当 0 */ }
  return 0
}

function publicConfig(config) {
  const owner = config && typeof config.notifyOwnerOpenid === 'string' ? config.notifyOwnerOpenid.trim() : ''
  return {
    notifyConfigured: owner !== '',
    notifyOwnerOpenidMasked: maskOpenid(owner),
    notifyEnabled: !(config && config.notifyEnabled === false),
  }
}

export function createSettingsApi({ configPath, config, modelPrefsPath, sessionsDir, readJsonBody, sendJson, log = () => {} }) {
  function state() {
    return { ok: true, config: publicConfig(config), configPath }
  }

  /** 原子写：先写 .tmp 再 rename，中途断电不会留半截 json */
  function writeConfigPatch(patch) {
    let current = {}
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) current = raw
    } catch { /* 没有就当空对象 */ }
    const next = { ...current, ...patch }
    const tmp = configPath + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
    renameSync(tmp, configPath)
    return next
  }

  return async function handle(route, req, res) {
    if (route === '/config' && req.method === 'GET') {
      sendJson(res, 200, state())
      return true
    }

    if (route === '/config' && req.method === 'POST') {
      let payload = null
      try {
        payload = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { ok: false, error: { code: 'invalid-json', message: '请求体不是合法 JSON' } })
        return true
      }
      const value = payload && typeof payload.notifyOwnerOpenid === 'string' ? payload.notifyOwnerOpenid.trim() : null
      if (value === null) {
        sendJson(res, 400, { ok: false, error: { code: 'missing-field', message: '要填 notifyOwnerOpenid（填空字符串表示清除）' } })
        return true
      }
      if (value !== '' && !isValidOpenid(value)) {
        sendJson(res, 400, { ok: false, error: { code: 'invalid-openid', message: 'openid 应该是 8~128 位字母、数字、下划线或横线' } })
        return true
      }
      try {
        writeConfigPatch({ notifyOwnerOpenid: value })
        // 原地改同一对象：通知模块与重启工具都持有这个引用，立刻生效，不用重启
        if (config && typeof config === 'object') config.notifyOwnerOpenid = value
        log('设置已保存：notifyOwnerOpenid ' + (value === '' ? '已清除' : '已配置(' + maskOpenid(value) + ')'))
        sendJson(res, 200, state())
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          error: { code: 'write-failed', message: '写配置失败：' + (error instanceof Error ? error.message : String(error)) },
        })
      }
      return true
    }

    if (route === '/config/candidates' && req.method === 'POST') {
      try {
        const list = readC2cCandidates(modelPrefsPath, sessionsDir).map((item) => ({
          openid: item.openid,
          masked: item.masked,
          sessionId: item.sessionId,
          activityAt: item.activityAt ? new Date(item.activityAt).toISOString() : null,
        }))
        sendJson(res, 200, { ok: true, candidates: list })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'scan-failed', message: String(error && error.message ? error.message : error) } })
      }
      return true
    }

    return false
  }
}
