// test-approval-sync.mjs — housekeeper 接管审批双端同步（原 guard approval-sync）
import assert from 'node:assert/strict'
import { installApprovalSync } from '../lib/approval-sync.js'

function mkGw() {
  const cancelled = []
  const gw = {
    pendingRemoteEvents: new Map(),
    starts: 0,
    cancels: cancelled,
    startRemoteEvent(source) {
      this.starts += 1
      this.pendingRemoteEvents.set('p' + this.starts, { source })
      return 'started'
    },
    cancelRemoteEvent(p, err) { cancelled.push({ p, err }) },
  }
  return gw
}
function mkApproval(result, onRequest) {
  return { request: async (req) => { if (onRequest) onRequest(req); return result } }
}
function mkCtx(gw, approval) {
  const services = { typertGateway: gw, approval }
  return { get: (name) => services[name] }
}

// 1. 缺服务 / 缺方法 → false，不抛
assert.equal(installApprovalSync({ get: () => undefined }, () => {}), false)
assert.equal(installApprovalSync({ get: () => { throw new Error('no ctx') } }, () => {}), false)
assert.equal(installApprovalSync({ get: (n) => n === 'typertGateway' ? { startRemoteEvent() {} } : {} }, () => {}), false)

// 2. 正常安装 + QQ 先答/结算后取消桌面端 pending，marker 换管家且防重复包装
{
  const gw = mkGw()
  const approval = mkApproval('allowed-once')
  const ctx = mkCtx(gw, approval)
  const logs = []
  assert.equal(installApprovalSync(ctx, (m) => logs.push(m)), true)
  assert.equal(gw.__dshHousekeeperApprovalSync, true)
  assert.equal(installApprovalSync(ctx, (m) => logs.push(m)), true, '重复安装应幂等返回 true')
  assert.equal(gw.starts, 0, '重复安装不应再包装')

  const req = { toolName: 'restart_dsh', reason: 'x' }
  gw.startRemoteEvent({ request: req, source: 'test' })
  assert.equal(gw.pendingRemoteEvents.get('p1').__housekeeperRequest, req, '应记录 source.request 关联')
  const out = await approval.request(req)
  assert.equal(out, 'allowed-once')
  assert.equal(gw.cancels.length, 1, '结算后应取消对应 pending（桌面卡关闭）')
  assert.match(String(gw.cancels[0].err.message), /dsh-housekeeper: approval settled by another answerer/)
  assert.equal(gw.cancels[0].p.__housekeeperRequest, req)

  // 另一个 request 的 pending 不受影响
  const req2 = { toolName: 'other' }
  gw.startRemoteEvent({ request: req2, source: 'test' })
  const out2 = await approval.request(req2)
  assert.equal(out2, 'allowed-once')
  assert.equal(gw.cancels.length, 2)
  // 无关 source 的 pending 不被标记
  gw.pendingRemoteEvents.set('unrelated', { source: { request: {} } })
  gw.startRemoteEvent({ source: 'other-source' })
  assert.equal(gw.pendingRemoteEvents.get('unrelated').__housekeeperRequest, undefined)
}

// 3. 已由 guard 旧实例打标（或旧包装遗留）时不重复包装
{
  const gw = mkGw()
  gw.__dshGuardApprovalSync = true
  const approval = mkApproval('rejected')
  const ctx = mkCtx(gw, approval)
  assert.equal(installApprovalSync(ctx, () => {}), true)
  assert.equal(gw.starts, 0, '不应重复包装旧 marker')
}

// 4. cancel 抛错只写日志，不影响审批返回
{
  const gw = mkGw()
  gw.cancelRemoteEvent = () => { throw new Error('cancel boom') }
  const approval = mkApproval('rejected')
  const logs = []
  assert.equal(installApprovalSync(mkCtx(gw, approval), (m) => logs.push(m)), true)
  const req = { toolName: 'restart_dsh' }
  gw.startRemoteEvent({ request: req, source: 'test' })
  assert.equal(await approval.request(req), 'rejected')
  assert.ok(logs.some((l) => /approval-sync cancel failed: cancel boom/.test(l)))
}

console.log('OK: approval-sync tests passed')
