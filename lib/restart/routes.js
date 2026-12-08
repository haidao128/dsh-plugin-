/**
 * 重启 / 定时重启的路由处理（/api/housekeeper 前缀下）。
 *
 * 做成纯 handler 而不是自己注册 webServer：宿主注册逻辑留在 index.js，
 * 这里只关心「这个 path 我认不认、怎么回」，方便单测，也方便两个前缀复用
 * （旧的 /api/memory-archivist/restart 继续兼容）。
 */

import { loadSchedule, nextOccurrence, saveSchedule, describeSchedule } from './schedule.js'
import { issueTicket, ticketFrom, NEEDS_TICKET, TTL_MS } from './ticket.js'

export const RESTART_API_ROUTES = ['/restart/status', '/restart', '/restart/ui-ticket', '/shutdown', '/schedule']

/** 浏览器同源检查：界面按钮取票用，别让别的进程随便拿 */
function isSameOriginBrowser(req) {
  const headers = (req && req.headers) || {}
  const raw = headers.origin || headers.referer || ''
  let hostname = ''
  try {
    hostname = new URL(String(raw)).hostname
  } catch {
    return false
  }
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) return false
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site !== '' && site !== 'same-origin') return false
  return true
}

export function createRestartApi({ service, scheduler, readJsonBody, sendJson, log = () => {} }) {
  async function bodyOr(req, fallback = null) {
    try {
      return await readJsonBody(req)
    } catch {
      return fallback
    }
  }

  function schedulePayload(conf) {
    const next = nextOccurrence(conf)
    return {
      schedule: conf,
      text: describeSchedule(conf),
      next: next ? next.toISOString() : null,
    }
  }

  /** 返回 true 表示已处理；false 交给下一个路由 */
  return async function handle(route, req, res) {
    if (route === '/restart/status' && req.method === 'GET') {
      sendJson(res, 200, service.status())
      return true
    }

    if (route === '/restart/ui-ticket' && req.method === 'POST') {
      if (!isSameOriginBrowser(req)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'not-browser', message: '只有界面里的按钮能取票' },
        })
        return true
      }
      sendJson(res, 200, { ok: true, ticket: issueTicket('ui'), expiresIn: Math.round(TTL_MS / 1000) })
      return true
    }

    if (route === '/restart' && req.method === 'POST') {
      const payload = await bodyOr(req)
      const ticket = ticketFrom(req, payload)
      if (ticket === '') {
        sendJson(res, 403, NEEDS_TICKET)
        return true
      }
      const waitIdle = payload && payload.waitIdle === true
      const result = await service.restart({
        force: payload && payload.force === true,
        waitIdle,
        reason: payload && typeof payload.reason === 'string' ? payload.reason : 'ui',
        ticket,
      })
      sendJson(res, result.ok ? 202 : (result.error && result.error.code === 'needs-ticket' ? 403 : 409), result)
      return true
    }

    if (route === '/shutdown' && req.method === 'POST') {
      const payload = await bodyOr(req)
      const ticket = ticketFrom(req, payload)
      if (ticket === '') {
        sendJson(res, 403, NEEDS_TICKET)
        return true
      }
      const result = await service.shutdown({ force: payload && payload.force === true, ticket })
      sendJson(res, result.ok ? 202 : (result.error && result.error.code === 'needs-ticket' ? 403 : 409), result)
      return true
    }

    if (route === '/schedule' && req.method === 'GET') {
      const conf = loadSchedule()
      sendJson(res, 200, { ok: true, ...schedulePayload(conf) })
      return true
    }

    if (route === '/schedule' && req.method === 'POST') {
      const payload = await bodyOr(req)
      if (payload === null || (payload && payload.enabled === false)) {
        const conf = saveSchedule({ enabled: false })
        scheduler.arm()
        sendJson(res, 200, { ok: true, ...schedulePayload(conf) })
        return true
      }
      const at = payload && typeof payload.at === 'string' ? payload.at.trim() : ''
      if (at !== '' && !/^\d{1,2}:\d{2}$/.test(at)) {
        sendJson(res, 400, { ok: false, error: 'at 要写成 HH:MM，例如 04:00' })
        return true
      }
      const conf = saveSchedule({
        enabled: true,
        mode: payload && payload.mode === 'weekly' ? 'weekly' : 'daily',
        at: at === '' ? loadSchedule().at : at,
        weekday: payload && Number.isInteger(payload.weekday) ? payload.weekday : loadSchedule().weekday,
      })
      const next = scheduler.arm()
      log('定时重启已设置：' + describeSchedule(conf) + (next ? '，下次 ' + next.toISOString() : ''))
      sendJson(res, 200, { ok: true, ...schedulePayload(conf), armed: next ? next.toISOString() : null })
      return true
    }

    return false
  }
}
