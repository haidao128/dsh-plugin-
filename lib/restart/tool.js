/**
 * restart_dsh —— 由模型在回合内调用的重启工具
 *
 * 为什么要做成工具：DSH 的审批服务只在「打开的回合」里接受请求
 * （approval.request() 在 turn 外直接抛错），所以只能由工具在执行时发起。
 * 请求一到，QQ 插件自带的 ApprovalChannel 就会把这它渲染成
 * 「🔐 执行审批」卡片 + 两个按钮；点「✅ 允许一次」才真正重启。
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { issueTicket } from './ticket.js'

const TOOL_NAME = 'restart_dsh'

/**
 * 主人 openid 的来源：环境变量 HOUSEKEEPER_OWNER_OPENID 优先，
 * 其次插件配置 notifyOwnerOpenid（就是接收通知的那个私聊 openid）。
 * 都没配 → 重启工具直接禁用，不猜、不写死任何人的 openid。
 */
function normalizeOwner(value) {
  return typeof value === 'string' ? value.trim().toUpperCase() : ''
}
const DEFAULT_REASON = '重启 DSH 会中断正在跑的任务；只有你点「允许一次」才会执行'
const RESTART_DELAY_MS = 5000

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reason: {
      type: 'string',
      description: '为什么要重启，会原样显示在审批卡片上（可选）',
    },
  },
  required: [],
}

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['ok', 'message'],
    properties: {
      ok: { type: 'boolean' },
      message: { type: 'string' },
      decision: { type: 'string' },
    },
  },
  render: (_args, value) => [{ type: 'text', text: value && value.message ? value.message : '没有结果' }],
}

function sessionIdOf(agent) {
  const session = agent && agent.session
  return (session && session.header && session.header.id) || (session && session.id) || ''
}

/**
 * 这次调用是不是发生在「主人私聊」的会话里。
 * DSH 本身不记录每条输入来自哪个通道（已查过，没有 origin 字段），
 * 所以只能退一步看会话归属：model-prefs.json 里这个 sessionId 对应的是不是
 * qqbot:<appId>:c2c:<主人 openid> 这个键。群会话 / 桌面会话一律不是。
 */
export function isOwnerDirectSession(sessionId, qqDataDir, ownerOpenid) {
  const owner = normalizeOwner(ownerOpenid)
  if (!sessionId || !owner) return false
  const file = path.join(qqDataDir || path.join(os.homedir(), '.dsh-qqbot'), 'model-prefs.json')
  try {
    const prefs = JSON.parse(readFileSync(file, 'utf8'))
    const ids = (prefs && prefs.sessionIds) || {}
    for (const [key, value] of Object.entries(ids)) {
      if (value !== sessionId) continue
      const hit = /^qqbot:[^:]+:c2c:([A-Za-z0-9_-]+)$/.exec(key)
      if (!hit) continue
      return hit[1].toUpperCase() === owner
    }
  } catch {
    return false
  }
  return false
}

function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 注册 restart_dsh。任何一步不可用都只记日志、不抛错——插件加载失败会让 DSH 起不来。
 * @returns {() => void} 注销函数（可能为空函数）
 */
/**
 * ownerOpenid 可以是字符串，也可以是函数——设置区保存后要立刻生效，
 * 传函数就能每次执行时读到最新值，不用重启应用。
 */
export function installRestartTool({ ctx, service, qqDataDir, ownerOpenid = '', log = () => {} }) {
  const tools = serviceOf(ctx, 'tools')
  if (!tools || typeof tools.register !== 'function') {
    log('工具注册表不可用，restart_dsh 未注册')
    return () => {}
  }

  const definition = {
    name: TOOL_NAME,
    description:
      '重启 DSH 桌面应用（重启后当前对话会中断，重启完成会自动回一条 QQ 消息）。' +
      '只在「主人私聊」的会话里可用：群聊、别人的私聊、桌面本地会话一律拒绝。' +
      '调用前会弹审批卡片，只有主人点「允许一次」才执行；被拒绝就什么都不做。' +
      '用户明确要求重启时才用，不要自己找理由调用。',
    parameters: PARAMETERS,
    output: OUTPUT,
    async execute(args, exec) {
      const reason = (args && typeof args.reason === 'string' && args.reason.trim()) || DEFAULT_REASON
      const agent = exec && exec.agent
      if (!agent) return { ok: false, message: '没有可审批的会话，重启已取消。' }

      // 来源闸：先确认配了主人 openid，再看这条会话是不是主人私聊；不满足就连审批卡都不弹
      const configured = typeof ownerOpenid === 'function' ? ownerOpenid() : ownerOpenid
      const owner = normalizeOwner(process.env.HOUSEKEEPER_OWNER_OPENID || configured)
      if (!owner) {
        log('restart_dsh 未配置主人 openid，已禁用')
        return {
          ok: false,
          decision: 'not-configured',
          message: '重启工具还没配置主人 openid，这条通道先关着。要启用的话，在 profile 的 memory-archivist.json 里把 notifyOwnerOpenid 填成接收通知的那个私聊 openid。',
        }
      }
      if (!isOwnerDirectSession(sessionIdOf(agent), qqDataDir, owner)) {
        log('restart_dsh 被来源闸拒绝：session=' + sessionIdOf(agent))
        return {
          ok: false,
          decision: 'wrong-session',
          message: '重启只在老大私聊里生效。桌面想重启请点右下角小鲸鱼，群里就算了哈。',
        }
      }

      log('restart_dsh 请求审批：agent=' + (agent.id || '') + ' session=' + sessionIdOf(agent))
      const approval = serviceOf(ctx, 'approval')
      if (!approval || typeof approval.request !== 'function') {
        return { ok: false, message: '审批服务不可用，重启已取消。' }
      }

      // 双端审批：桌面弹窗 + qqbot 原生 QQ 点击卡并行，谁先批准算谁
      // （QQ 卡由 qqbot ApprovalChannel 渲染、点击走原生分发；不再自建卡——自建卡点击无效）
      const decision = await approval.request({ agent, toolName: TOOL_NAME, reason }).catch((error) => {
        const text = error instanceof Error ? error.message : String(error)
        log('restart_dsh 审批失败：' + text)
        return 'error:' + text
      })
      if (typeof decision === 'string' && decision.startsWith('error:')) {
        return { ok: false, message: '审批没发出去，重启已取消（' + decision.slice(6) + '）' }
      }

      if (decision !== 'allowed-once') {
        const word = decision === 'rejected' ? '已拒绝' : decision === 'cancelled' ? '已取消' : '没有批准'
        log('restart_dsh ' + word + '（' + decision + '）')
        return { ok: false, decision: String(decision || ''), message: '重启' + word + '，什么都没动。' }
      }

      const ticket = issueTicket('approval')
      const timer = setTimeout(() => {
        Promise.resolve()
          .then(() => service.restart({ force: true, reason: 'restart_dsh', ticket }))
          .catch((error) => log('restart_dsh 触发失败：' + (error instanceof Error ? error.message : String(error))))
      }, RESTART_DELAY_MS)
      if (typeof timer.unref === 'function') timer.unref()

      log('restart_dsh 已批准，' + RESTART_DELAY_MS + 'ms 后重启')
      return {
        ok: true,
        decision: 'allowed-once',
        message: '已批准，' + Math.round(RESTART_DELAY_MS / 1000) + ' 秒后重启。现在就别再发消息啦。',
      }
    },
  }

  try {
    const dispose = tools.register(definition)
    log('restart_dsh 工具已注册')
    return typeof dispose === 'function' ? dispose : () => {}
  } catch (error) {
    log('restart_dsh 注册失败：' + (error instanceof Error ? error.message : String(error)))
    return () => {}
  }
}
