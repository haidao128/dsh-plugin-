/**
 * 安全闸：有任务在跑时先不重启。
 *
 * 两个注册表（agents / jobs）都能从 ctx.reflect 里拿；
 * 拿不到就当「未知」，未知不拦人 —— 宁可让用户手动重启，也不要因为读不到状态永远挡着。
 */

/** 读两个注册表：拿不到就返回 checked:false */
export function collectActivity(ctx) {
  const result = { checked: false, active: false, agents: [], jobs: [], sources: [] }
  const pick = (name) => {
    try {
      if (ctx && typeof ctx.reflect?.get === 'function') return ctx.reflect.get(name, false)
    } catch {
      /* 继续 */
    }
    return ctx ? ctx[name] : undefined
  }
  const agents = pick('agents')
  if (agents && typeof agents.list === 'function') {
    try {
      const list = agents.list() || []
      result.checked = true
      result.sources.push('agents')
      for (const item of list) {
        if (item && item.status === 'running') result.agents.push({ id: item.id, title: item.title })
      }
    } catch {
      /* 注册表异常当未知 */
    }
  }
  const jobs = pick('jobs')
  if (jobs && typeof jobs.list === 'function') {
    try {
      const list = jobs.list() || []
      result.checked = true
      result.sources.push('jobs')
      for (const item of list) {
        const status = item && item.status
        if (status === 'running' || status === 'stopping') result.jobs.push({ id: item.id, label: item.label })
      }
    } catch {
      /* 同上 */
    }
  }
  result.active = result.agents.length > 0 || result.jobs.length > 0
  return result
}

/**
 * 等到空闲再放行（可选）。超时返回 ok:false，由调用方决定是否强制。
 * 注册表读不到时直接放行：guard.checked === false。
 */
export async function waitIdle(ctx, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 60000
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 3000
  const started = Date.now()
  let activity = collectActivity(ctx)
  while (activity.active && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs))
    activity = collectActivity(ctx)
  }
  return {
    ok: !activity.active,
    checked: activity.checked,
    waitedMs: Date.now() - started,
    activity,
  }
}
