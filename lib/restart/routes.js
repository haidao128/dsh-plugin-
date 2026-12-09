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

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1']

/** 一次请求的来源指纹，只用于日志（不含 cookie / 凭据） */
function originFingerprint(req) {
  const h = (req && req.headers) || {}
  const pick = (name) => {
    const value = h[name]
    return typeof value === 'string' && value !== '' ? value : '-'
  }
  return (
    'origin=' + pick('origin') +
    ' referer=' + pick('referer') +
    ' sec-fetch-site=' + pick('sec-fetch-site') +
    ' sec-fetch-mode=' + pick('sec-fetch-mode') +
    ' sec-fetch-dest=' + pick('sec-fetch-dest')
  )
}

/**
 * 浏览器同源检查：界面按钮取票用，别让别的进程随便拿。
 *
 * 现实情况（0.5.9 起）：Electron 渲染进程发同源 POST 时，Chromium 常常
 * 既不带 Origin（同源请求按规范可以省略）也不带 Referer（页面设了
 * no-referrer）。所以「必须有 Origin」会误杀真正的界面按钮。现在的判定：
 *   1) 有 Origin/Referer 且指向本机 → 通过（除非 Sec-Fetch-Site 明确跨站）；
 *   2) Origin 是 'null'（自定义协议 / file 页面）→ 只要有 Sec-Fetch-Mode 就通过；
 *   3) 两者都没有 → 只认浏览器自带的 Sec-Fetch-Site: same-origin / same-site。
 * Node 里的 fetch / curl 不带任何 Sec-Fetch-*，因此仍然拿不到票。
 */
function isSameOriginBrowser(req) {
  const h = (req && req.headers) || {}
  const raw = String(h.origin || h.referer || '')
  const site = typeof h['sec-fetch-site'] === 'string' ? h['sec-fetch-site'] : ''
  const mode = typeof h['sec-fetch-mode'] === 'string' ? h['sec-fetch-mode'] : ''
  if (site === 'cross-site') return false
  if (raw !== '' && raw !== 'null') {
    try {
      const hostname = new URL(raw).hostname
      return LOCAL_HOSTS.includes(hostname)
    } catch {
      return false
    }
  }
  if (raw === 'null') return mode !== ''
  if (site === 'same-origin' || site === 'same-site') return mode !== ''
  // 4) DSH 桌面端在中间层会把 Origin / Referer / Sec-Fetch-Site 全剥掉，
  //    只剩 Sec-Fetch-Mode（实测日志：origin=- referer=- sec-fetch-site=- sec-fetch-mode=cors）。
  //    浏览器的 fetch 一定带这个头，Node 的 fetch / curl 一定不带，
  //    所以把它当作「请求来自页面 JS」的最低门槛。
  return mode !== ''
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
        log('取票被拒（来源不像界面）：' + originFingerprint(req))
        sendJson(res, 403, {
          ok: false,
          error: { code: 'not-browser', message: '只有界面里的按钮能取票' },
        })
        return true
      }
      log('界面取票：' + originFingerprint(req))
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
