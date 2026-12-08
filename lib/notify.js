/**
 * 主动通知模块（dsh-housekeeper 内置）
 *
 * 目的：定时任务（schedule）触发的那一轮，结果自动发到老大 QQ 私聊，不用人肉补发。
 * 边界：只转发「调度轮」，普通聊天不转发——否则会刷屏。
 *
 * 做法：监听宿主的 session/event（回调签名 (session, raw)）：
 *   - agent/inbox/spliced 里出现 [SCHEDULE REMINDER BATCH] → 标记该会话进入调度轮
 *   - assistant/message → 收集助手文本
 *   - turn/end → 若标记为调度轮，取最后一条助手消息发 QQ，然后清标记
 *
 * 静默约定：模型输出包含 [SILENT] 或【静默】时不发（例如余额充足时的巡检）。
 * 失败只记日志，绝不影响归档主流程。
 *
 * 只 import node: 内置模块（link: 安装时裸包名解析不到）。
 */

const SCHEDULE_MARK = '[SCHEDULE REMINDER BATCH]'
const SILENT_MARKS = ['[SILENT]', '【静默】']
export const DEFAULT_OWNER_OPENID = ''

/** 从 inbox spliced 的 inserted[].content 里取所有文本 */
function insertedTexts(data) {
  const out = []
  const list = Array.isArray(data && data.inserted) ? data.inserted : []
  for (const item of list) {
    const content = Array.isArray(item && item.content) ? item.content : []
    for (const part of content) {
      if (part && part.type === 'text' && typeof part.text === 'string' && part.text !== '') out.push(part.text)
    }
  }
  return out
}

/** 从 assistant/message 的 message.content 里取文本（只认 text part） */
function messageText(message) {
  const content = Array.isArray(message && message.content) ? message.content : []
  const parts = []
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') parts.push(part.text)
  }
  return parts.join('\n').trim()
}

function normalizeForSilent(text) {
  // 去掉空白（含全角空格）与 markdown 装饰，再统一大写，
  // 避免模型输出「 **[SILENT]** 」「【静默】 」这类变体漏判。
  return String(text == null ? '' : text)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[`*_#>~]/g, '')
    .toUpperCase()
}

function isSilent(text) {
  const normalized = normalizeForSilent(text)
  if (normalized === '') return false
  if (normalized.includes('SILENT')) return true
  return SILENT_MARKS.some((mark) => normalized.includes(normalizeForSilent(mark)))
}

function turnErrorReason(reason) {
  if (!reason || reason.kind !== 'error') return ''
  const detail = reason.error || reason.failure || {}
  const code = detail.code || reason.code || 'UNKNOWN'
  const message = detail.message || reason.message || 'unknown error'
  return String(code) + ': ' + String(message)
}

export function createNotifier(options) {
  const config = options && options.config ? options.config : {}
  const report = typeof options.report === 'function' ? options.report : () => {}
  const deps = (options && options.deps) || {}
  const readQqCredentials = deps.readQqCredentials
  const getAccessToken = deps.getAccessToken

  /** sessionId -> { parts: string[], at: number } */
  const pending = new Map()

  function enabled() {
    return config.notifyEnabled !== false
  }

  function ownerOpenid() {
    const value = typeof config.notifyOwnerOpenid === 'string' ? config.notifyOwnerOpenid.trim() : ''
    return value !== '' ? value : DEFAULT_OWNER_OPENID
  }

  function ownerConfigured() {
    return ownerOpenid() !== ''
  }

  function maxChars() {
    const n = Number(config.notifyMaxChars)
    return Number.isFinite(n) && n > 0 ? Math.min(1800, Math.floor(n)) : 1500
  }

  /** 直接发 QQ 主动消息给老大；返回 { ok, message?, id? }，不抛异常 */
  async function sendOwner(text) {
    try {
      const content = String(text == null ? '' : text).trim()
      if (content === '') return { ok: false, message: 'empty text' }
      if (typeof readQqCredentials !== 'function' || typeof getAccessToken !== 'function') {
        return { ok: false, message: 'credentials helpers unavailable' }
      }
      if (!ownerConfigured()) return { ok: false, message: 'notifyOwnerOpenid not configured' }
      const creds = readQqCredentials()
      if (creds === null || creds === undefined) return { ok: false, message: 'no qq credentials' }
      const tokenInfo = await getAccessToken(creds)
      if (!tokenInfo || tokenInfo.ok !== true) return { ok: false, message: 'token: ' + String((tokenInfo && tokenInfo.message) || 'failed') }
      const body = {
        content: content.slice(0, maxChars()),
        msg_type: 0,
        msg_seq: Date.now() % 1000000,
      }
      const res = await fetch('https://api.sgroup.qq.com/v2/users/' + ownerOpenid() + '/messages', {
        method: 'POST',
        headers: { Authorization: 'QQBot ' + tokenInfo.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      let payload = null
      try { payload = await res.json() } catch { /* 非 JSON */ }
      if (res.status >= 200 && res.status < 300) {
        return { ok: true, id: (payload && payload.id) || '' }
      }
      const message = (payload && (payload.message || payload.code)) || ('HTTP ' + res.status)
      return { ok: false, message: String(message) }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * session/event 监听器。签名对齐 dsh-qqbot 的 outbound：ctx.on('session/event', (session, raw) => ...)
   * 同步执行、全部 try/catch，不阻塞宿主事件派发。
   */
  function onSessionEvent(session, raw) {
    try {
      if (!enabled()) return
      const sid = session && session.header && session.header.id
      if (typeof sid !== 'string' || sid === '') return
      const type = raw && raw.type

      if (type === 'agent/inbox/spliced') {
        if (insertedTexts(raw.data).some((text) => text.includes(SCHEDULE_MARK))) {
          pending.set(sid, { parts: [], at: Date.now() })
        }
        return
      }

      const state = pending.get(sid)
      if (state === undefined) return

      if (type === 'assistant/message') {
        const text = messageText(raw.data && raw.data.message)
        if (text !== '') state.parts.push(text)
        return
      }

      if (type !== 'turn/end') return

      pending.delete(sid)
      // 只发最后一条（前面的多是「我先查一下」这类过程话）；
      // 最后一条过短时补上倒数第二条，避免只发出一句「好了。」
      const parts = state.parts.map((part) => part.trim()).filter((part) => part !== '')
      let joined = parts.length === 0 ? '' : parts[parts.length - 1]
      if (joined.length < 8 && parts.length >= 2) {
        joined = parts[parts.length - 2] + '\n\n' + joined
      }
      joined = joined.trim()
      const reason = raw.data && raw.data.reason
      const failure = turnErrorReason(reason)
      if (joined === '') {
        // 调度轮没有任何输出：出错才提示，正常空输出就静默
        if (failure !== '') {
          void sendOwner('定时任务执行出错：' + failure).then((result) => {
            if (!result.ok) report('notify 失败（' + failure + '）：' + result.message)
          })
        }
        return
      }
      if (isSilent(joined)) {
        report('notify 静默跳过（调度轮输出为静默标记，' + joined.length + ' 字）')
        return
      }
      void sendOwner(joined).then((result) => {
        if (result.ok) {
          report('notify 已发送调度轮结果（' + joined.length + ' 字，id=' + (result.id || '-') + '）')
        } else {
          report('notify 失败：' + result.message)
        }
      })
    } catch (error) {
      report('notify 处理异常：' + (error instanceof Error ? error.message : String(error)))
    }
  }

  return { onSessionEvent, sendOwner, pendingCount: () => pending.size }
}
