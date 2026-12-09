/**
 * 定时重启：每天 / 每周的固定时刻。
 *
 * 配置存 <stateDir>/restart-schedule.json，进程启动时 arm 一次，
 * 触发后调 restart（走同一条重启链路），进程被杀即完成。
 * timer 都 unref，不拖住宿主退出。
 */

import { SCHEDULE_FILE, readJson, writeJson } from './plan.js'
import { issueTicket } from './ticket.js'

export const SCHEDULE_DEFAULTS = {
  enabled: false,
  mode: 'daily',
  at: '04:00',
  weekday: 1,
  updatedAt: '',
  lastFiredAt: '',
}

const WEEKDAY_TEXT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function normalize(raw) {
  const merged = { ...SCHEDULE_DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  merged.enabled = merged.enabled === true
  merged.mode = merged.mode === 'weekly' ? 'weekly' : 'daily'
  if (typeof merged.at !== 'string' || !/^\d{1,2}:\d{2}$/.test(merged.at)) merged.at = SCHEDULE_DEFAULTS.at
  merged.weekday = Number.isInteger(merged.weekday) ? ((merged.weekday % 7) + 7) % 7 : 1
  return merged
}

export function loadSchedule() {
  return normalize(readJson(SCHEDULE_FILE))
}

/** 合并写入（body 里只给一个字段也安全）；返回写入后的配置 */
export function saveSchedule(patch) {
  const next = normalize({ ...loadSchedule(), ...(patch && typeof patch === 'object' ? patch : {}) })
  next.updatedAt = new Date().toISOString()
  if (next.enabled !== true) next.lastFiredAt = next.lastFiredAt || ''
  writeJson(SCHEDULE_FILE, next)
  return next
}

function parseAt(at) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(at || ''))
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h < 0 || h > 23 || min < 0 || min > 59) return null
  return { h, m: min }
}

/** 下一次触发时间（Date）；未启用或配置非法返回 null */
export function nextOccurrence(conf, now = new Date()) {
  if (!conf || conf.enabled !== true) return null
  const hm = parseAt(conf.at)
  if (!hm) return null
  if (conf.mode === 'weekly') {
    const target = Number.isInteger(conf.weekday) ? ((conf.weekday % 7) + 7) % 7 : 1
    for (let i = 0; i < 8; i++) {
      const d = new Date(now)
      d.setDate(d.getDate() + i)
      d.setHours(hm.h, hm.m, 0, 0)
      if (d.getDay() === target && d.getTime() > now.getTime()) return d
    }
    return null
  }
  for (let i = 0; i < 2; i++) {
    const d = new Date(now)
    d.setDate(d.getDate() + i)
    d.setHours(hm.h, hm.m, 0, 0)
    if (d.getTime() > now.getTime()) return d
  }
  return null
}

/** 给人看的排程说明 */
export function describeSchedule(conf) {
  if (!conf || conf.enabled !== true) return '未开启'
  return (conf.mode === 'weekly' ? '每' + WEEKDAY_TEXT[conf.weekday] : '每天') + ' ' + conf.at
}

/**
 * 启动定时器。返回 { arm, clear, fire, next }。
 * service 需要有 restart({ force, reason })。
 */
export function startScheduler({ service, log = () => {} } = {}) {
  let timer = null
  // 记下这次 arm 的目标时刻：到点那一秒 nextOccurrence 会跳到「下一次」，不能拿它判断是否提前醒
  let armedFor = null
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    armedFor = null
  }

  const arm = () => {
    clear()
    const conf = loadSchedule()
    if (conf.enabled !== true) return null
    const next = nextOccurrence(conf)
    if (!next) return null
    armedFor = next.getTime()
    const delay = Math.max(1000, next.getTime() - Date.now())
    // setTimeout 的上限是 2^31-1 ms，超过就分段醒
    timer = setTimeout(() => {
      void fire()
    }, Math.min(delay, 2147480000))
    if (timer.unref) timer.unref()
    return next
  }

  const fire = async () => {
    const conf = loadSchedule()
    if (conf.enabled !== true) {
      armedFor = null
      return
    }
    // 分段定时器提前醒了（还差一分钟以上）：重新 arm，别提前重启
    if (armedFor && armedFor - Date.now() > 60000) {
      arm()
      return
    }
    armedFor = null
    try {
      log('定时重启触发：' + describeSchedule(conf))
      // 定时重启是设计里允许的三处签票方之一：到点自己签一张，交给 restart 接口消费。
      // 之前这里漏了签票，接口一律回 needs-ticket，导致定时重启从来没成功过（2026-12-09 修复）。
      const ticket = issueTicket('schedule')
      const result = await service.restart({ force: true, reason: 'schedule', ticket })
      if (result && result.ok) {
        writeJson(SCHEDULE_FILE, { ...conf, lastFiredAt: new Date().toISOString() })
        // 进程马上会被助手结束，不必再 arm
        return
      }
      log('定时重启未受理：' + JSON.stringify(result && result.error ? result.error : result))
    } catch (error) {
      log('定时重启异常：' + (error instanceof Error ? error.message : String(error)))
    }
    arm()
  }

  return {
    arm,
    clear,
    fire,
    next: () => nextOccurrence(loadSchedule()),
    describe: () => describeSchedule(loadSchedule()),
  }
}
