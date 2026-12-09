import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { issueTicket, consumeTicket } from '../lib/restart/ticket.js'
import { createRestartApi } from '../lib/restart/routes.js'
import { isOwnerDirectSession } from '../lib/restart/tool.js'

const results = []
function check(name, cond) { results.push((cond ? 'PASS ' : 'FAIL ') + name) }

// 1. ticket 基本行为
const t1 = issueTicket('ui')
check('票据能消费一次', consumeTicket(t1) === 'ui')
check('票据不能重放', consumeTicket(t1) === null)
check('空票无效', consumeTicket('') === null)

// 2. routes：无票 403，有票 202，重放 403
const calls = []
const service = {
  status: () => ({ ok: true }),
  restart: async (options) => {
    calls.push(options)
    const kind = consumeTicket(options.ticket)
    if (!kind) return { ok: false, error: { code: 'needs-ticket' } }
    return { ok: true, task: 'x' }
  },
  shutdown: async (options) => { calls.push(options); return { ok: true } },
}
const scheduler = { arm: () => null }
const api = createRestartApi({
  service, scheduler,
  readJsonBody: async (req) => req.body || null,
  sendJson: (res, code, body) => { res.status = code; res.body = body },
  log: () => {},
})
function makeReq(method, headers, body) { return { method, headers: headers || {}, body: body || null, url: '/' } }
function makeRes() { return {} }

let req = makeReq('POST', {}, { force: true })
let res = makeRes()
await api('/restart', req, res)
check('无票重启被拒 403', res.status === 403 && calls.length === 0 && res.body.error.code === 'needs-ticket')

const bodyTicket = issueTicket('ui')
req = makeReq('POST', {}, { force: true, ticket: bodyTicket })
res = makeRes()
await api('/restart', req, res)
check('带票重启 202 且传下票据', res.status === 202 && calls.length === 1 && typeof calls[0].ticket === 'string')

const replay = issueTicket('ui')
req = makeReq('POST', {}, { force: true, ticket: replay })
res = makeRes()
await api('/restart', req, res)
const replay2 = makeReq('POST', {}, { force: true, ticket: replay })
res = makeRes()
await api('/restart', replay2, res)
check('同一张票不能重放', res.status === 403 && calls.length === 3)

// 3. ui-ticket 取值
req = makeReq('POST', { origin: 'http://127.0.0.1:64642' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('同源可领票', res.status === 200 && typeof res.body.ticket === 'string')
const uiTicket = res.body.ticket
req = makeReq('POST', {}, { force: true, ticket: uiTicket })
res = makeRes()
await api('/restart', req, res)
check('领到的 UI 票可用', res.status === 202)

req = makeReq('POST', {})
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('没有 Origin 不给票', res.status === 403)
req = makeReq('POST', { origin: 'http://evil.example.com' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('外站 Origin 不给票', res.status === 403)
req = makeReq('POST', { origin: 'http://127.0.0.1:1', 'sec-fetch-site': 'cross-site' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('跨站 fetch 不给票', res.status === 403)
req = makeReq('POST', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('Electron 场景：无 Origin 但 Sec-Fetch 同源，给票', res.status === 200)
req = makeReq('POST', { origin: 'null', 'sec-fetch-mode': 'cors' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('Origin=null 的自定义协议页面给票', res.status === 200)
req = makeReq('POST', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('无 Origin 但 Sec-Fetch 跨站，不给票', res.status === 403)
req = makeReq('POST', { 'sec-fetch-mode': 'cors' })
res = makeRes()
await api('/restart/ui-ticket', req, res)
check('只剩 Sec-Fetch-Mode（DSH 中间层实测形态）也给票', res.status === 200)

// 4. 会话来源闸
const dir = mkdtempSync(path.join(os.tmpdir(), 'hk-prefs-'))
writeFileSync(path.join(dir, 'model-prefs.json'), JSON.stringify({
  sessionIds: {
    'qqbot:1906608501:c2c:OWNEROPENID': 'session-owner',
    'qqbot:1906608501:group:563DBFFD01AA7421119CDB23275C25FE': 'session-group',
    'qqbot:1906608501:c2c:9CC0DB267D28E27B01FC197E59A4D8BC': 'session-other',
  },
}))
const OWNER = 'OWNEROPENID'
check('主人私聊放行', isOwnerDirectSession('session-owner', dir, OWNER) === true)
check('群会话拒绝', isOwnerDirectSession('session-group', dir, OWNER) === false)
check('别人私聊拒绝', isOwnerDirectSession('session-other', dir, OWNER) === false)
check('桌面会话（查不到键）拒绝', isOwnerDirectSession('session-desktop', dir, OWNER) === false)
check('目录不存在拒绝', isOwnerDirectSession('session-owner', path.join(dir, 'nope'), OWNER) === false)
check('没配 owner 一律拒绝', isOwnerDirectSession('session-owner', dir, '') === false)
rmSync(dir, { recursive: true, force: true })

console.log(results.join('\n'))
const failed = results.filter((r) => r.startsWith('FAIL'))
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed')
process.exit(failed.length === 0 ? 0 : 1)
