/**
 * dsh-housekeeper（原 dsh-memory-archivist）—— node_modules 补丁自愈
 *
 * 背景：有几处行为长在第三方插件内部（群纯文本 @ 识别、工具失败不上 QQ、
 * 群会话跳过提问引导），这些插件没有对外钩子可用，只能改它们的源码。
 * 插件一升级，改动就丢 —— 所以这里在每次启动时自检：
 *   - 已经打过的：跳过（幂等）
 *   - 没打的且锚点对得上：按顺序写入补丁，写完再读回校验
 *   - 锚点对不上（插件升级改了结构）：只记一条日志并跳过，绝不拦启动、绝不瞎改
 */

import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import path from 'node:path'

const QQ_PLUGIN = path.join('node_modules', '@tencent-connect', 'dsh-qqbot', 'lib')
const HTA_PLUGIN = path.join('node_modules', 'dsh-help-me-to-ask')

/** 每一条：id、相对路径、已打标记、若干处 [锚点 → 替换]。
 *  op 可以只写 { anchor, replacement }，也可以写 { variants: [{ anchor, replacement }, ...] }——
 *  variants 是同一处改动的多种形态：插件小版本升级换了函数签名或插了行时，命中任一唯一形态即可。
 */
export const PATCHES = [
  {
    id: 'qqbot.group-at-mention',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.5', '0.5.6'],
    title: '群聊纯文本 @ 也算提及本 bot',
    file: path.join(QQ_PLUGIN, 'gateway', 'middleware-setup.js'),
    marker: 'isImplicitMention:',
    ops: [
      {
        variants: [
          {
            anchor: [
              '    bot.use(mentionGate({',
              '        requireMentionInGroup: config.requireMention,',
              '    }));',
            ].join('\n'),
            replacement: [
              '    bot.use(mentionGate({',
              '        requireMentionInGroup: config.requireMention,',
              '        // 兜底：QQ 有时以纯文本 "@昵称" 下发群 @（事件类型为 GROUP_MESSAGE_CREATE，',
              '        // 内容里没有 <@!appId> 标记），SDK 默认检测会误判为未 @，',
              '        // 这里把「消息开头就是 @」也视为提及本 bot。',
              '        isImplicitMention: (ctx) => {',
              '            const msg = ctx.message;',
              '            if (Array.isArray(msg.mentions) && msg.mentions.some((m) => m && m.is_you === true))',
              '                return true;',
              "            const c = String(msg.content ?? '').trim();",
              "            return c.startsWith('@') || c.startsWith('<@');",
              '        },',
              '    }));',
            ].join('\n'),
          },
          {
            // 0.5.6 起 mentionGate 先建实例再用，调用从 bot.use(...) 里拆出来单独一行
            anchor: '    const mention = mentionGate({ requireMentionInGroup: config.requireMention });',
            replacement: [
              '    const mention = mentionGate({',
              '        requireMentionInGroup: config.requireMention,',
              '        // 兜底：QQ 有时以纯文本 "@昵称" 下发群 @（事件类型为 GROUP_MESSAGE_CREATE，',
              '        // 内容里没有 <@!appId> 标记），SDK 默认检测会误判为未 @，',
              '        // 这里把「消息开头就是 @」也视为提及本 bot。',
              '        isImplicitMention: (ctx) => {',
              '            const msg = ctx.message;',
              '            if (Array.isArray(msg.mentions) && msg.mentions.some((m) => m && m.is_you === true))',
              '                return true;',
              "            const c = String(msg.content ?? '').trim();",
              "            return c.startsWith('@') || c.startsWith('<@');",
              '        },',
              '    });',
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    id: 'qqbot.show-tool-errors',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.5', '0.5.6'],
    title: '工具失败结果默认不上 QQ（config 键）',
    file: path.join(QQ_PLUGIN, 'config.js'),
    marker: 'showToolErrors: Schema.boolean()',
    ops: [
      {
        anchor: "    showToolResults: Schema.boolean().default(false).description('是否展示工具调用成功结果（错误始终展示）'),",
        replacement: [
          "    showToolResults: Schema.boolean().default(false).description('是否展示工具调用成功结果'),",
          "    showToolErrors: Schema.boolean().default(false).description('是否展示工具调用失败结果（默认关闭，避免报错刷到 QQ）'),",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.tool-error-gate',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.5', '0.5.6'],
    title: '工具结果发送开关按成功/失败分别判断',
    file: path.join(QQ_PLUGIN, 'transport', 'outbound.js'),
    marker: 'showToolErrors !== true',
    ops: [
      {
        variants: [
          {
            anchor: [
              '    /** 工具结果：错误始终发送，成功结果按开关 */',
              '    onToolResult(record, event) {',
              '        const call = this.toolCalls.get(event.callId);',
              '        this.toolCalls.delete(event.callId);',
              '        if (call === undefined)',
              '            return;',
              '        if (event.error === undefined && !this.config.showToolResults)',
              '            return;',
            ].join('\n'),
            replacement: [
              '    /** 工具结果：成功看 showToolResults、失败看 showToolErrors，默认都静默 */',
              '    onToolResult(record, event) {',
              '        const call = this.toolCalls.get(event.callId);',
              '        this.toolCalls.delete(event.callId);',
              '        if (call === undefined)',
              '            return;',
              '        // 成功结果看 showToolResults；失败结果看 showToolErrors（默认都关闭，避免刷屏）',
              '        if (event.error === undefined ? !this.config.showToolResults : this.config.showToolErrors !== true)',
              '            return;',
            ].join('\n'),
          },
          {
            // 0.5.6：onToolResult 多了 plan 参数，并把 isError 也算进「失败」
            anchor: [
              '    /** 工具结果：错误始终发送，成功结果按开关 */',
              '    onToolResult(record, plan, event) {',
              '        const call = this.toolCalls.get(event.callId);',
              '        this.toolCalls.delete(event.callId);',
              '        if (call === undefined)',
              '            return;',
              '        if (event.error === undefined && !event.isError && !this.config.showToolResults)',
              '            return;',
            ].join('\n'),
            replacement: [
              '    /** 工具结果：成功看 showToolResults、失败看 showToolErrors，默认都静默 */',
              '    onToolResult(record, plan, event) {',
              '        const call = this.toolCalls.get(event.callId);',
              '        this.toolCalls.delete(event.callId);',
              '        if (call === undefined)',
              '            return;',
              '        // 成功结果看 showToolResults；失败结果看 showToolErrors（默认都关闭，避免刷屏）',
              '        if (event.error === undefined && !event.isError ? !this.config.showToolResults : this.config.showToolErrors !== true)',
              '            return;',
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    id: 'qqbot.silent-outbound-filter',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.5', '0.5.6'],
    title: '调度轮的静默标记不推到 QQ',
    file: path.join(QQ_PLUGIN, 'transport', 'outbound.js'),
    marker: 'isSilentOutbound',
    ops: [
      {
        anchor: "const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);",
        replacement: [
          "const SILENT_TURN_ERROR_CODES = new Set(['STREAM_CLOSED']);",
          '/** 调度轮的静默标记：这类短文本不推 QQ（兼容 markdown/空白变体，避免把 [SILENT] 发到手机） */',
          'function isSilentOutbound(text) {',
          "    const s = String(text == null ? '' : text)",
          "        .replace(/[\\s\\u3000]+/g, '')",
          '        .replace(/[`*_#>~]/g, \'\')',
          '        .toUpperCase();',
          "    if (s === '' || s.length > 40)",
          '        return false;',
          "    return s.includes('SILENT') || s.includes('静默');",
          '}',
        ].join('\n'),
      },
      {
        variants: [
          {
            anchor: [
              '    onMessage(sessionId, record, event) {',
              '        const buffer = this.buffers.get(sessionId);',
              '        if (buffer !== undefined && buffer.text.trim()) {',
            ].join('\n'),
            replacement: [
              '    onMessage(sessionId, record, event) {',
              '        const buffer = this.buffers.get(sessionId);',
              '        if (buffer !== undefined && isSilentOutbound(buffer.text)) {',
              '            this.buffers.delete(sessionId);',
              '            return;',
              '        }',
              '        if (buffer !== undefined && buffer.text.trim()) {',
            ].join('\n'),
          },
          {
            // 0.5.6：签名第二参改成 plan（buffer 结构不变）
            anchor: [
              '    onMessage(sessionId, plan, event) {',
              '        const buffer = this.buffers.get(sessionId);',
              '        if (buffer !== undefined && buffer.text.trim()) {',
            ].join('\n'),
            replacement: [
              '    onMessage(sessionId, plan, event) {',
              '        const buffer = this.buffers.get(sessionId);',
              '        if (buffer !== undefined && isSilentOutbound(buffer.text)) {',
              '            this.buffers.delete(sessionId);',
              '            return;',
              '        }',
              '        if (buffer !== undefined && buffer.text.trim()) {',
            ].join('\n'),
          },
        ],
      },
      {
        anchor: [
          "        const fullText = textParts.join('\\n');",
          '        if (!fullText.trim())',
          '            return;',
        ].join('\n'),
        replacement: [
          "        const fullText = textParts.join('\\n');",
          '        if (isSilentOutbound(fullText)) {',
          '            this.buffers.delete(sessionId);',
          '            return;',
          '        }',
          '        if (!fullText.trim())',
          '            return;',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'help-me-to-ask.skip-group-sessions',
    plugin: 'dsh-help-me-to-ask',
    verified: ['1.0.5'],
    title: '群会话跳过提问引导（没有桌面卡片可点）',
    file: path.join(HTA_PLUGIN, 'index.js'),
    marker: 'isExternalGroupSession',
    ops: [
      {
        anchor: [
          '  cardClaimWaitMs: z.number().default(2500).volatile(),',
          '})',
        ].join('\n'),
        replacement: [
          '  cardClaimWaitMs: z.number().default(2500).volatile(),',
          '  skipGroupSessions: z.boolean().default(true).volatile(),',
          '})',
        ].join('\n'),
      },
      {
        anchor: [
          '/**',
          ' * 一次性接管状态：global，不写进插件配置（宿主只能读配置，写回由客户端做）。',
          ' * armed=true 时，下一次符合条件的新对话会强制走一遍提问流程，随后自动关闭。',
          ' * fallback 记录激活前的模式，供界面回显/兜底。',
          ' */',
          'function oncePath() {',
        ].join('\n'),
        replacement: [
          '/**',
          ' * 群聊会话没有桌面卡片可点：一旦弹提问卡，整轮会被卡住，群里看不到任何回馈。',
          ' * dsh-qqbot 会把每个对端最新的 sessionId 写进 ~/.dsh-qqbot/model-prefs.json，',
          ' * 键形如 qqbot:<appId>:group:<group_openid>，据此识别群会话（缓存 5s）。',
          ' */',
          'const GROUP_SESSION_CACHE = { at: 0, ids: new Set() }',
          'function isExternalGroupSession(sessionId) {',
          '  const now = Date.now()',
          '  if (now - GROUP_SESSION_CACHE.at > 5000) {',
          '    GROUP_SESSION_CACHE.at = now',
          '    const ids = new Set()',
          '    try {',
          "      const raw = JSON.parse(readFileSync(join(homedir(), '.dsh-qqbot', 'model-prefs.json'), 'utf8'))",
          '      for (const [key, value] of Object.entries(raw?.sessionIds ?? {})) {',
          "        if (typeof key === 'string' && key.includes(':group:') && typeof value === 'string') ids.add(value)",
          '      }',
          '    } catch {}',
          '    GROUP_SESSION_CACHE.ids = ids',
          '  }',
          '  return GROUP_SESSION_CACHE.ids.has(sessionId)',
          '}',
          '',
          '/**',
          ' * 一次性接管状态：global，不写进插件配置（宿主只能读配置，写回由客户端做）。',
          ' * armed=true 时，下一次符合条件的新对话会强制走一遍提问流程，随后自动关闭。',
          ' * fallback 记录激活前的模式，供界面回显/兜底。',
          ' */',
          'function oncePath() {',
        ].join('\n'),
      },
      {
        anchor: [
          '    if (!isRootAgent(ctx, agent)) return next()',
          '    const store = sessions.get(sessionId)',
        ].join('\n'),
        replacement: [
          '    if (!isRootAgent(ctx, agent)) return next()',
          '    if (config.skipGroupSessions.get() === true && isExternalGroupSession(sessionId)) {',
          "      diag('skip', { sessionId, reason: 'external-group-session' })",
          '      return next()',
          '    }',
          '    const store = sessions.get(sessionId)',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.persist-session-on-reuse',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.5', '0.5.6'],
    title: '内存复用的会话也回写 model-prefs，避免同群双会话',
    file: path.join(QQ_PLUGIN, 'session', 'session-manager.js'),
    marker: '// __PERSIST_ON_REUSE__',
    ops: [
      {
        variants: [
          {
            anchor: [
              "        const existing = this.sessions.get(key);",
              "        if (existing) {",
              "            existing.replyTarget = replyTarget;",
              "            existing.lastActivity = Date.now();",
              "            return existing;",
              "        }",
            ].join('\n'),
            replacement: [
              "        const existing = this.sessions.get(key);",
              "        if (existing) {",
              "            existing.replyTarget = replyTarget;",
              "            existing.lastActivity = Date.now();",
              "            // __PERSIST_ON_REUSE__ 内存命中也要回写 prefs：插件侧删会话会 clearSessionId，",
              "            // 若这里静默复用旧 sessionId 而不落盘，会话就成了 prefs 里不存在的孤儿，",
              "            // 巡检看不到它，下次重启同群还会再建一个（2026-12-06 同群双会话的根因）。",
              "            this.persistSessionId(key, existing.sessionId);",
              "            return existing;",
              "        }",
            ].join('\n'),
          },
          {
            // 0.5.6：reuse 之前插了 archived 会话断言
            anchor: [
              "        this.assertSessionNotArchived(existing?.sessionId ?? this.currentSessionId(key));",
              "        if (existing) {",
              "            existing.replyTarget = replyTarget;",
              "            existing.lastActivity = Date.now();",
              "            return existing;",
              "        }",
            ].join('\n'),
            replacement: [
              "        this.assertSessionNotArchived(existing?.sessionId ?? this.currentSessionId(key));",
              "        if (existing) {",
              "            existing.replyTarget = replyTarget;",
              "            existing.lastActivity = Date.now();",
              "            // __PERSIST_ON_REUSE__ 内存命中也要回写 prefs：插件侧删会话会 clearSessionId，",
              "            // 若这里静默复用旧 sessionId 而不落盘，会话就成了 prefs 里不存在的孤儿，",
              "            // 巡检看不到它，下次重启同群还会再建一个（2026-12-06 同群双会话的根因）。",
              "            this.persistSessionId(key, existing.sessionId);",
              "            return existing;",
              "        }",
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    id: 'qqbot.approval-session-fallback',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.6'],
    title: '审批请求按会话 id 找 QQ 记录，卡片才发得到 QQ',
    file: path.join(QQ_PLUGIN, 'features', 'approval-channel.js'),
    marker: '// __APPROVAL_SESSION_FALLBACK__',
    ops: [
      {
        anchor: [
          "        ctx.on('approval/request', (req, next) => {",
          "            const request = req;",
          "            const nextFn = next;",
          "            const record = self.manager.findBySessionId(request.agent.id);",
          "            // 本回合按策略不投递到 QQ → 交给链上其他 answerer（Web/TUI）",
          "            const target = record ? self.resolveTarget(request.agent.id, record) : undefined;",
          "            if (record && target)",
          "                return self.park(record, target, request);",
          "            return nextFn();",
          "        }, { global: true, prepend: true });",
        ].join('\n'),
        replacement: [
          "        ctx.on('approval/request', (req, next) => {",
          "            const request = req;",
          "            const nextFn = next;",
          "            // __APPROVAL_SESSION_FALLBACK__ agent.id 不一定等于会话 id：工具在 root agent 上跑时",
          "            // 用它找不到 QQ 会话记录，审批就落到桌面 UI，QQ 端永远收不到卡片（2026-12-08）。",
          "            // 这里按会话 id 兜底，再退回 agent.id。",
          "            const agentSessionId = (request.agent && request.agent.session && request.agent.session.header && request.agent.session.header.id)",
          "                || (request.agent && request.agent.session && request.agent.session.id)",
          "                || request.agent.id;",
          "            let record = self.manager.findBySessionId(agentSessionId) || self.manager.findBySessionId(request.agent.id);",
          "            // 本回合按策略不投递到 QQ → 交给链上其他 answerer（Web/TUI）",
          "            let target = record ? (self.resolveTarget(agentSessionId, record) || record.replyTarget) : undefined;",
          "            if (!record || !target) {",
          "                // __APPROVAL_SESSION_FALLBACK__ 重启后内存会话表为空：用 model-prefs 会话映射兜底构造伪 record/target",
          "                try {",
          "                    const addr = self.manager.deliveryAddress(agentSessionId);",
          "                    const pkey = self.manager.modelResolver.findSessionKey(agentSessionId);",
          "                    if (addr && pkey) {",
          "                        record = { sessionKey: pkey, sessionId: agentSessionId, replyTarget: { scope: addr.scope, targetId: addr.targetId } };",
          "                        target = { scope: addr.scope, targetId: addr.targetId, forceProactive: true };",
          "                    }",
          "                } catch (err) { self.logger.warn('im-qqbot: approval fallback failed: ' + (err && err.message ? err.message : String(err))); }",
          "            }",
          "            if (record && target)",
          "                return self.park(record, target, request);",
          "            return nextFn();",
          "        }, { global: true, prepend: true });",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.approval-dual',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.6'],
    title: '审批双端并行：QQ 卡和桌面弹窗同时等待，谁先回答算谁',
    file: path.join(QQ_PLUGIN, 'features', 'approval-channel.js'),
    marker: '__APPROVAL_DUAL__',
    ops: [
      {
        anchor: [
          "            if (record && target)",
          "                return self.park(record, target, request);",
          "            return nextFn();",
        ].join('\n'),
        replacement: [
          "            // __APPROVAL_DUAL__ 双端并行：QQ 卡与桌面审批同时等待，谁先有效回答算谁",
          "            if (record && target)",
          "                return self.dualPark(record, target, request, nextFn);",
          "            return nextFn();",
        ].join('\n'),
      },
      {
        anchor: [
          "    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */",
          "    cancelPending(sessionKey) {",
        ].join('\n'),
        replacement: [
          "    /** __APPROVAL_DUAL__ 双端并行审批：QQ 卡与下一个 answerer（桌面/Web）同时等待，谁先给出有效结果算谁 */",
          "    dualPark(record, target, request, nextFn) {",
          "        const own = new AbortController();",
          "        try {",
          "            if (typeof AbortSignal.any === 'function')",
          "                request.signal = request.signal ? AbortSignal.any([request.signal, own.signal]) : own.signal;",
          "            else if (!request.signal)",
          "                request.signal = own.signal;",
          "        } catch (err) {",
          "            this.logger.warn('im-qqbot: dual approval signal wrap failed: ' + (err && err.message ? err.message : String(err)));",
          "        }",
          "        const qq = Promise.resolve().then(() => this.park(record, target, request))",
          "            .then((outcome) => ({ src: 'qq', outcome }), () => ({ src: 'qq', outcome: 'unavailable' }));",
          "        let desk;",
          "        try {",
          "            desk = Promise.resolve(nextFn()).then((outcome) => ({ src: 'desktop', outcome }), () => ({ src: 'desktop', outcome: 'unavailable' }));",
          "        } catch {",
          "            desk = Promise.resolve({ src: 'desktop', outcome: 'unavailable' });",
          "        }",
          "        return new Promise((resolve) => {",
          "            let settled = false;",
          "            let remaining = 2;",
          "            const settle = (side) => {",
          "                if (settled) return;",
          "                if (side.outcome !== 'allowed-once' && side.outcome !== 'rejected' && side.outcome !== 'cancelled') {",
          "                    remaining -= 1;",
          "                    if (remaining === 0) { settled = true; resolve('unavailable'); }",
          "                    return;",
          "                }",
          "                settled = true;",
          "                if (side.src === 'qq') {",
          "                    try { own.abort(new Error('approval answered on QQ')); } catch { }",
          "                } else {",
          "                    const entry = this.pending.get(record.sessionKey);",
          "                    if (entry && entry.request === request) {",
          "                        this.pending.delete(record.sessionKey);",
          "                        this.removeAbort(entry);",
          "                        try { entry.resolve('cancelled'); } catch { }",
          "                    }",
          "                    try { own.abort(new Error('approval answered on desktop')); } catch { }",
          "                }",
          "                resolve(side.outcome);",
          "            };",
          "            qq.then(settle);",
          "            desk.then(settle);",
          "        });",
          "    }",
          "    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */",
          "    cancelPending(sessionKey) {",
        ].join('\n'),
      },
      {
        anchor: [
          "        return new Promise((resolve) => {",
          "            const entry = { record, request, resolve, nonce };",
        ].join('\n'),
        replacement: [
          "        // __APPROVAL_DUAL__ 发送期间可能已被另一端回答/取消：不挂 pending",
          "        if (request.signal?.aborted)",
          "            return 'cancelled';",
          "        return new Promise((resolve) => {",
          "            const entry = { record, request, resolve, nonce };",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.approval-desktop-notice',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.6'],
    title: '桌面先答后通知 QQ：这张审批卡已作废',
    file: path.join(QQ_PLUGIN, 'features', 'approval-channel.js'),
    marker: '__APPROVAL_DESKTOP_NOTICE__',
    ops: [
      {
        anchor: [
          "                    try { own.abort(new Error('approval answered on desktop')); } catch { }",
          "                }",
          "                resolve(side.outcome);",
        ].join('\n'),
        replacement: [
          "                    try { own.abort(new Error('approval answered on desktop')); } catch { }",
          "                    // __APPROVAL_DESKTOP_NOTICE__ 桌面先答后通知 QQ：这张审批卡已作废",
          "                    if (side.outcome === 'allowed-once' || side.outcome === 'rejected')",
          "                        this.notifyDesktopDecided(record, target, request, side.outcome);",
          "                }",
          "                resolve(side.outcome);",
        ].join('\n'),
      },
      {
        anchor: [
          "    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */",
          "    cancelPending(sessionKey) {",
        ].join('\n'),
        replacement: [
          "    /** __APPROVAL_DESKTOP_NOTICE__ 桌面先答后发一条 QQ 通知，告诉老大这张卡已作废 */",
          "    notifyDesktopDecided(record, target, request, outcome) {",
          "        try {",
          "            const tool = request.toolName || '工具';",
          "            const verdict = outcome === 'allowed-once' ? '已批准' : '已拒绝';",
          "            const command = commandOf(request);",
          "            const text = '🖥️ 桌面端' + verdict + '：' + tool + (command ? ' / ' + command : '') + '\\n这张 QQ 审批卡已作废。';",
          "            const notifyTarget = { scope: target.scope, targetId: target.targetId, forceProactive: true };",
          "            Promise.resolve(this.sender.sendMarkdown(notifyTarget, text)).catch((err) => {",
          "                try { this.logger.warn('im-qqbot: desktop decision notify failed: ' + (err && err.message ? err.message : String(err))); } catch { }",
          "            });",
          "        } catch (err) {",
          "            try { this.logger.warn('im-qqbot: desktop decision notify failed: ' + (err && err.message ? err.message : String(err))); } catch { }",
          "        }",
          "    }",
          "    /** 会话回收时清理其 pending 审批，避免 Promise 悬挂 */",
          "    cancelPending(sessionKey) {",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.housekeeper-approval-card',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.6'],
    title: '管家重启审批借用 qqbot 点击卡（按钮「允许一次/拒绝」）',
    file: path.join(QQ_PLUGIN, 'features', 'approval-channel.js'),
    marker: '// __HOUSEKEEPER_APPROVAL_CARD__',
    ops: [
      {
        anchor: [
          "        }, { global: true, prepend: true });",
          "        this.logger.info('im-qqbot: QQ approval channel installed');",
        ].join('\n'),
        replacement: [
          "        }, { global: true, prepend: true });",
          "        // __HOUSEKEEPER_APPROVAL_CARD__ 管家重启审批借用 qqbot 点击卡：发按钮消息，点击 settle 回管家",
          "        ctx.on('housekeeper/approval-card', (req) => {",
          "            const request = req;",
          "            if (typeof request.accepted === 'function')",
          "                request.accepted();",
          "            (async () => {",
          "                try {",
          "                    const sid = request.sessionId;",
          "                    let record = self.manager.findBySessionId(sid);",
          "                    let target = record ? (self.resolveTarget(sid, record) || record.replyTarget) : undefined;",
          "                    let key = record ? record.sessionKey : undefined;",
          "                    if (!record || !target) {",
          "                        // 重启后内存会话表为空：用 model-prefs 的会话映射兜底（sessionId → 会话键 → scope/peerId）",
          "                        try {",
          "                            const addr = self.manager.deliveryAddress(sid);",
          "                            const pkey = self.manager.modelResolver.findSessionKey(sid);",
          "                            if (addr && pkey) {",
          "                                key = pkey;",
          "                                record = { sessionKey: pkey, sessionId: sid, replyTarget: { scope: addr.scope, targetId: addr.targetId } };",
          "                                target = { scope: addr.scope, targetId: addr.targetId, forceProactive: true };",
          "                            }",
          "                        } catch (err) { self.logger.warn('im-qqbot: housekeeper approval fallback failed: ' + (err && err.message ? err.message : String(err))); }",
          "                    }",
          "                    if (!record || !target) { request.resolve(false); return; }",
          "                    const nonce = randomUUID().slice(0, 8);",
          "                    await self.sender.sendMarkdown(target, request.text, { keyboard: buildApprovalKeyboard(nonce) });",
          "                    const entry = { record, request, resolve: request.resolve, nonce };",
          "                    self.pending.set(key, entry);",
          "                    self.logger.info('im-qqbot: housekeeper approval card sent key=' + key);",
          "                    const ttl = Number(request.ttlMs) || 60000;",
          "                    const timer = setTimeout(() => {",
          "                        if (self.pending.get(key) !== entry) return;",
          "                        self.pending.delete(key);",
          "                        try { request.resolve('expired'); } catch { }",
          "                    }, ttl);",
          "                    if (typeof timer.unref === 'function') timer.unref();",
          "                } catch (err) {",
          "                    self.logger.warn('im-qqbot: housekeeper approval card failed: ' + (err && err.message ? err.message : String(err)));",
          "                    try { request.resolve(false); } catch { }",
          "                }",
          "            })();",
          "        }, { global: true });",
          "        this.logger.info('im-qqbot: QQ approval channel installed');",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'qqbot.housekeeper-approval-click',
    plugin: '@tencent-connect/dsh-qqbot',
    verified: ['0.5.6'],
    title: '管家审批点击兜底：重启后内存表空时用 prefs 映射匹配会话',
    file: path.join(QQ_PLUGIN, 'features', 'approval-channel.js'),
    marker: '__HOUSEKEEPER_APPROVAL_CLICK__',
    ops: [
      {
        anchor: [
          "        const record = this.manager.getSessionRecord(scope, peerId);",
          "        if (!record)",
          "            return false;",
          "        const entry = this.pending.get(record.sessionKey);",
        ].join('\n'),
        replacement: [
          "        let record = this.manager.getSessionRecord(scope, peerId);",
          "        // __HOUSEKEEPER_APPROVAL_CLICK__ 重启后内存会话表为空：用 model-prefs 映射兜底",
          "        if (!record) {",
          "            try {",
          "                const key = this.manager.sessionKey(scope, peerId);",
          "                const sid = this.manager.currentSessionId(key);",
          "                if (sid !== undefined)",
          "                    record = { sessionKey: key, sessionId: sid };",
          "            } catch { }",
          "        }",
          "        if (!record)",
          "            return false;",
          "        const entry = this.pending.get(record.sessionKey);",
        ].join('\n'),
      },
    ],
  },
  {
    id: 'remember.skip-group-sessions',
    plugin: 'dsh-remember',
    verified: ['0.3.2'],
    title: '跨会话记忆提炼跳过 QQ 群会话',
    file: path.join('node_modules', 'dsh-remember', 'lib', 'index.js'),
    marker: 'isHousekeeperGroupSession',
    ops: [
      {
        anchor: [
          '/** Cheap gates over the persisted header; returns null when excluded. */',
          'function gateByHeader(snapshot, config, memoryRoot, nowMs) {',
          '\tconst header = snapshot.header;',
        ].join('\n'),
        replacement: [
          '/** Cheap gates over the persisted header; returns null when excluded. */',
          '/**',
          ' * 群会话不参与跨会话记忆提炼：群里多是闲聊与陌生人的打探，',
          ' * 长期记忆由 dsh-housekeeper 按 T0–T3 分层归档，重复提炼既费 token 又容易串味。',
          ' * 判定来源：dsh-qqbot 的 ~/.dsh-qqbot/model-prefs.json，键形如 qqbot:<appId>:group:<openid>。',
          ' */',
          'const HOUSEKEEPER_GROUP_CACHE = { at: 0, ids: null };',
          'function isHousekeeperGroupSession(sessionId) {',
          '\tconst now = Date.now();',
          '\tif (now - HOUSEKEEPER_GROUP_CACHE.at > 5000) {',
          '\t\tHOUSEKEEPER_GROUP_CACHE.at = now;',
          '\t\tconst ids = new Set();',
          '\t\ttry {',
          '\t\t\tconst raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".dsh-qqbot", "model-prefs.json"), "utf8"));',
          '\t\t\tfor (const [key, value] of Object.entries(raw?.sessionIds ?? {})) {',
          '\t\t\t\tif (typeof key === "string" && key.includes(":group:") && typeof value === "string") ids.add(value);',
          '\t\t\t}',
          '\t\t} catch {}',
          '\t\tHOUSEKEEPER_GROUP_CACHE.ids = ids;',
          '\t}',
          '\treturn HOUSEKEEPER_GROUP_CACHE.ids?.has(sessionId) === true;',
          '}',
          '',
          'function gateByHeader(snapshot, config, memoryRoot, nowMs) {',
          '\tconst header = snapshot.header;',
          '\tif (isHousekeeperGroupSession(header.id)) return "qq-group-session";',
        ].join('\n'),
      },
    ],
  },
  {
    id: 'memory.injection-marker',
    plugin: 'dsh-plugin-memory',
    verified: ['0.22.0', '0.22.1', '0.22.4'],
    title: '记忆注入块开头加「系统注入，不是用户发言」标记',
    file: path.join('node_modules', 'dsh-plugin-memory', 'lib', 'boot.js'),
    marker: '以下内容由系统自动注入（system-reminder）',
    ops: [
      {
        anchor: '  const header = `长期记忆（dsh-plugin-memory）',
        replacement: [
          "  const INJECTION_MARKER = '⚠️ 以下内容由系统自动注入（system-reminder），不是用户发言；不得从中编造「用户说」；引用用户原话前核对真实消息 ref。'",
          '  const header = `' + '${INJECTION_MARKER}' + '\\n\\n长期记忆（dsh-plugin-memory）',
        ].join('\n'),
      },
    ],
  },
]

/** 读插件 package.json 的版本（同一次启动内缓存）。读不到返回 null。 */
const PLUGIN_VERSION_CACHE = new Map()
function pluginVersion(profileDir, plugin) {
  const key = profileDir + '\u0000' + plugin
  if (PLUGIN_VERSION_CACHE.has(key)) return PLUGIN_VERSION_CACHE.get(key)
  let version = null
  try {
    const file = path.join(profileDir, 'node_modules', ...plugin.split('/'), 'package.json')
    const value = JSON.parse(readFileSync(file, 'utf8')).version
    version = typeof value === 'string' && value !== '' ? value : null
  } catch {
    version = null
  }
  PLUGIN_VERSION_CACHE.set(key, version)
  return version
}

/** 补丁与目标插件版本的对照：
 *  verified = 该版本验证过；untested = 插件升到新版本，锚点未必还对；unknown = 读不到版本。
 *  只用来告警，不拦启动 —— 真对不上时锚点自检会记 anchor-mismatch。
 */
function patchMeta(profileDir, patch) {
  const plugin = patch.plugin ?? null
  // 注意别用同名局部变量：会遮蔽上面的 pluginVersion() 函数，触发 TDZ
  const current = plugin === null ? null : pluginVersion(profileDir, plugin)
  const verified = Array.isArray(patch.verified) ? patch.verified : []
  const versionState = current === null ? 'unknown' : verified.includes(current) ? 'verified' : 'untested'
  return { plugin, pluginVersion: current, verified, versionState }
}

/** 把用 \n 写的锚点/替换按目标文件的换行风格重写 */
function toEol(text, eol) {
  return eol === '\n' ? text : text.split('\n').join(eol)
}

/**
 * 逐条自检并修补。返回每条的结果，调用方只负责记日志。
 * 任何异常都被吃掉 —— 补丁失败绝不影响 DSH 启动。
 */
export function repairPatches(profileDir) {
  const results = []
  for (const patch of PATCHES) {
    const meta = patchMeta(profileDir, patch)
    const file = path.join(profileDir, patch.file)
    if (!existsSync(file)) {
      results.push({ id: patch.id, ...meta, status: 'missing-file', file })
      continue
    }
    try {
      let text = readFileSync(file, 'utf8')
      if (text.includes(patch.marker)) {
        results.push({ id: patch.id, ...meta, status: 'already' })
        continue
      }
      const eol = text.includes('\r\n') ? '\r\n' : '\n'
      const ops = []
      let mismatched = false
      for (const op of patch.ops) {
        // 同一处改动的多种形态：插件升级后签名或上下文变了，命中任一唯一形态即可
        const variants = op.variants ?? [{ anchor: op.anchor, replacement: op.replacement }]
        const hits = []
        for (const variant of variants) {
          const anchor = toEol(variant.anchor, eol)
          const first = text.indexOf(anchor)
          if (first !== -1 && text.indexOf(anchor, first + 1) === -1) {
            hits.push({ anchor, replacement: toEol(variant.replacement, eol), first })
          }
        }
        if (hits.length !== 1) {
          mismatched = true
          break
        }
        const hit = hits[0]
        ops.push({ replacement: hit.replacement })
        text = text.slice(0, hit.first) + '\u0000' + text.slice(hit.first + hit.anchor.length)
      }
      if (mismatched) {
        results.push({ id: patch.id, ...meta, status: 'anchor-mismatch', file })
        continue
      }
      // 用占位符先把所有锚点挖掉，再按顺序填回，避免替换文本被后续锚点误伤
      let out = text
      for (const op of ops) {
        const at = out.indexOf('\u0000')
        out = out.slice(0, at) + op.replacement + out.slice(at + 1)
      }
      const backup = file + '.bak-housekeeper'
      if (!existsSync(backup)) copyFileSync(file, backup)
      writeFileSync(file, out)
      const verify = readFileSync(file, 'utf8')
      if (verify.includes(patch.marker)) {
        results.push({ id: patch.id, ...meta, status: 'applied' })
      } else {
        results.push({ id: patch.id, ...meta, status: 'verify-failed', file })
      }
    } catch (error) {
      results.push({ id: patch.id, ...meta, status: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  }
  return results
}
