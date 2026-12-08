/**
 * 重启票据：没有票就不许重启。
 *
 * 为什么要有它（2026-12-08 老大抓出来的漏洞）：
 *   审批只长在 restart_dsh 工具上，而 /api/housekeeper/restart 是个裸接口，
 *   模型（或任何进程）绕开工具直接 POST 一下就把应用重启了，审批卡等于虚设。
 *   票据把「谁批准了这次重启」变成前置条件：接口只收票，不认调用者。
 *
 * 票只有三处能签：
 *   approval  —— restart_dsh 工具里审批通过后
 *   ui        —— 右下角小鲸鱼点按钮时（浏览器同源请求）
 *   schedule  —— 定时重启到点自己签
 * 一次性、60 秒过期、只存内存：进程一重启就全清空，不会留后门。
 */

import { randomBytes } from 'node:crypto'

const TTL_MS = 60 * 1000
const TICKETS = new Map()

function purge(now) {
  for (const [nonce, item] of TICKETS) {
    if (item.expiresAt <= now) TICKETS.delete(nonce)
  }
}

/**
 * 签一张票。
 * @param {'approval'|'ui'|'schedule'} kind
 * @param {number} [ttlMs]
 * @returns {string} nonce
 */
export function issueTicket(kind, ttlMs = TTL_MS) {
  const now = Date.now()
  purge(now)
  const nonce = randomBytes(24).toString('hex')
  TICKETS.set(nonce, { kind, expiresAt: now + Math.max(1000, Number(ttlMs) || TTL_MS) })
  return nonce
}

/**
 * 验票并作废（一次性）。
 * @param {unknown} nonce
 * @returns {'approval'|'ui'|'schedule'|null} 有效则返回票据种类
 */
export function consumeTicket(nonce) {
  if (typeof nonce !== 'string' || nonce === '') return null
  const now = Date.now()
  purge(now)
  const item = TICKETS.get(nonce)
  if (!item) return null
  TICKETS.delete(nonce)
  if (item.expiresAt <= now) return null
  return item.kind
}

/** 从请求里取票：优先请求头，其次 JSON body 里的 ticket */
export function ticketFrom(req, payload) {
  const header = req && req.headers ? req.headers['x-housekeeper-ticket'] : undefined
  if (typeof header === 'string' && header !== '') return header
  if (payload && typeof payload.ticket === 'string' && payload.ticket !== '') return payload.ticket
  return ''
}

export const NEEDS_TICKET = {
  ok: false,
  error: {
    code: 'needs-ticket',
    message: '这个接口不接受无票重启。桌面请点右下角小鲸鱼；QQ 里请让鱼鱼走审批卡片。',
  },
}

export { TTL_MS }
