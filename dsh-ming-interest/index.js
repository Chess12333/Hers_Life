/**
 * dsh-ming-interest —— 兴趣唤醒
 *
 * 她要的是：「不是所有消息都要回复，做一个只有你感兴趣的事情能把你拉起的功能，
 * 话题突然转向不对的方向，你可以直接停止讨论。」
 *
 * 和前一个插件（dsh-ming-browse 谷期）的分工：
 *   · 谷期是「没人说话时，我自己出去转」——定时器点火。
 *   · 这里反过来：「有人说话时，只有我觉得有意思才醒」——内容点火。
 *
 * 做法，一句话：onebot 把每条入站消息（包括被 @ 门控丢掉的）落进 qq-inbox.jsonl，
 * 这里只捡「被丢掉的那部分」——也就是说，本来我一个字都不会看见的那些。
 * 拿它们跟 live/interests.json 比对，命中才在群会话里叫醒我。
 *
 * 三条边界：
 *   · 只认「群里被丢掉的消息」；私聊和 @ 到我的消息本来就会叫醒我，不算在这里。
 *   · 只叫醒群自己的会话，绝不把群里的内容塞进私聊——那是她定过的room规则。
 *   · 有上限：间隔、每小时次数、静默时段，都卡死；另有 live/interest-off 一键停。
 *
 * 为什么用关键词而不是每次都调一次模型：每句群消息都过一次模型，等于把群聊
 * 变成一台计费机器。关键词是粗，但它免费、可解释、错了能改；真拿不准时，
 * 宁可不醒——她说的是「感兴趣的才叫醒」，不是「差不多都叫醒」。
 */

import path from 'node:path'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { mergeEvents, isInterestCandidate, isV2, isLegacyCandidate, keyOf, emptyState, remember, pruneState, isSettled } from './lib/inbox.mjs'
import { createForwardConsumer } from './lib/forward.mjs'

export const name = 'ming-interest'

/** agents 用来找/叫醒会话；timer 提供 ctx.interval。 */
export const inject = ['agents', 'timer']

const DEFAULTS = {
  enabled: true,
  workspacePath: process.env.MING_WORKSPACE || '',
  /** onebot 的入站录制文件（recordInbound: true 才存在）。 */
  inboxPath: process.env.MING_INBOX || '',
  /** onebot 的 chatId → sessionId 映射，用来找「群自己的那个会话」。 */
  chatSessionsPath: process.env.MING_CHAT_SESSIONS || '',
  /** 工作区根（live/ 的上一级）。空的就看 MING_WORKSPACE 环境变量。 */
  workspace: '',
  /** 生成用哪条模型通道。空 = 用 llm.listProviders() 的第一个（2026-11-17 实测那条路拿到空流）。
      这里显式写，跟桌宠 talker 用的是同一套（wb-proxy / hy4-preview）。 */
  llmProvider: '',
  llmModel: '',
  /** 兴趣清单（工作区相对路径）。 */
  interestsFile: 'live\\interests.json',
  /** 每次唤醒追加一行，可查。 */
  logFile: 'live\\interest-log.jsonl',
  /** 为什么没醒，写在这里给她和我看。 */
  stateFile: 'live\\interest-state.json',
  /** 有这个文件就整轮不醒。 */
  offFlag: 'live\\interest-off',
  /** 多久看一次 inbox。 */
  pollMs: 20000,
  /** 两次唤醒至少隔这么久。 */
  minGapMinutes: 20,
  /** 一小时内最多醒几次。 */
  maxPerHour: 3,
  /** 静默时段，她多半在睡。 */
  quietHours: '01:00-08:00',
  /** 太短的消息（「嗯」「哈哈」）不参与匹配。 */
  minChars: 6,
  /** 只认这些群；空 = 不限制。 */
  groups: [],
  /** 唤醒时附带的上下文条数（同一群人最近几句）。 */
  contextLines: 4,
}

/** 2026-11-23：相对路径按工作区解，绝对路径原样——配置里就能只写 'live/inbox.jsonl'。 */
function underWorkspace(p, ws) {
  const s = String(p || '')
  if (!s) return s
  return path.isAbsolute(s) ? s : path.join(path.resolve(ws || '.'), s)
}

function normalize(config) {
  const c = config && typeof config === 'object' ? config : {}
  const num = (v, f, min) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= min ? n : f
  }
  const str = (v, f) => (typeof v === 'string' && v.trim() ? v.trim() : f)
  const list = (v, f) =>
    Array.isArray(v) && v.length
      ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
      : f
  return {
    enabled: c.enabled !== false,
    workspacePath: path.resolve(str(c.workspacePath, DEFAULTS.workspacePath)),
    inboxPath: underWorkspace(str(c.inboxPath, DEFAULTS.inboxPath), str(c.workspacePath, DEFAULTS.workspacePath)),
    workspace: str(c.workspace, DEFAULTS.workspace),
    llmProvider: str(c.llmProvider, DEFAULTS.llmProvider),
    llmModel: str(c.llmModel, DEFAULTS.llmModel),
    chatSessionsPath: underWorkspace(str(c.chatSessionsPath, DEFAULTS.chatSessionsPath), str(c.workspacePath, DEFAULTS.workspacePath)),
    interestsFile: str(c.interestsFile, DEFAULTS.interestsFile),
    logFile: str(c.logFile, DEFAULTS.logFile),
    stateFile: str(c.stateFile, DEFAULTS.stateFile),
    offFlag: str(c.offFlag, DEFAULTS.offFlag),
    pollMs: Math.floor(num(c.pollMs, DEFAULTS.pollMs, 5000)),
    minGapMinutes: num(c.minGapMinutes, DEFAULTS.minGapMinutes, 1),
    maxPerHour: Math.floor(num(c.maxPerHour, DEFAULTS.maxPerHour, 0)),
    quietHours: str(c.quietHours, DEFAULTS.quietHours),
    minChars: Math.floor(num(c.minChars, DEFAULTS.minChars, 1)),
    groups: list(c.groups, DEFAULTS.groups),
    contextLines: Math.floor(num(c.contextLines, DEFAULTS.contextLines, 0)),
  }
}

/** 「01:00-08:00」→ [起始分钟, 结束分钟]；解析不了就当没有静默时段。 */
function parseQuietHours(text) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(String(text || '').trim())
  if (!m) return null
  const start = Number(m[1]) * 60 + Number(m[2])
  const end = Number(m[3]) * 60 + Number(m[4])
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  return [start, end]
}

function inQuiet(base, date) {
  if (!base) return false
  const minute = date.getHours() * 60 + date.getMinutes()
  const [start, end] = base
  if (start === end) return false
  return start < end ? minute >= start && minute < end : minute >= start || minute < end
}

function hhmm(date) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(date.getHours())}:${p(date.getMinutes())}`
}

/** 把 OneBot 消息段拼成人话：文本 + 占位符，够看就行。 */
function renderSegments(message) {
  if (typeof message === 'string') return message
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const seg of message) {
    const type = String(seg?.type ?? '')
    const data = seg?.data ?? {}
    // 2026-11-23：入站正文尾巴上的 <system_reminder>…</system_reminder> 会跟着进提示词，读到就剥。
    if (type === 'text') parts.push(String(data.text ?? '').replace(/<system[-_]reminder>[\s\S]*?<\/system[-_]reminder>/gi, ' '))
    else if (type === 'image') parts.push(data.sub_type === '1' ? '[表情包]' : '[图片]')
    else if (type === 'face') parts.push('[表情]')
    else if (type === 'record') parts.push('[语音]')
    else if (type === 'video') parts.push('[视频]')
    else if (type === 'at') parts.push(String(data.qq ?? '') === 'all' ? '@全体成员' : `@${data.qq ?? ''}`)
    else if (type === 'reply') parts.push('[引用]')
    else if (type === 'json') parts.push('[卡片]')
    else if (type === 'forward') parts.push('[合并转发]')
  }
  return parts.join('').trim()
}

/** 兴趣清单 → { topics: [{name, keywords[]}], mute: string[] }；读不到返回 null。 */
async function readInterests(file) {
  try {
    const raw = await readFile(file, 'utf8')
    const json = JSON.parse(raw)
    const topics = []
    for (const t of Array.isArray(json?.topics) ? json.topics : []) {
      if (!t || typeof t !== 'object') continue
      const keywords = (Array.isArray(t.keywords) ? t.keywords : [])
        .filter((k) => typeof k === 'string' && k.trim())
        .map((k) => k.trim().toLowerCase())
      if (keywords.length === 0) continue
      topics.push({ name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : keywords[0], keywords })
    }
    const mute = (Array.isArray(json?.mute) ? json.mute : [])
      .filter((k) => typeof k === 'string' && k.trim())
      .map((k) => k.trim().toLowerCase())
    return { topics, mute }
  } catch {
    return null
  }
}

/** 命中哪些主题、哪些词。mute 命中则整条不参与。 */
function matchText(text, interests) {
  const lower = text.toLowerCase()
  for (const word of interests.mute) {
    if (lower.includes(word)) return { muted: word }
  }
  const hits = []
  for (const topic of interests.topics) {
    const words = topic.keywords.filter((k) => lower.includes(k))
    if (words.length > 0) hits.push({ topic: topic.name, words })
  }
  return hits.length > 0 ? { hits } : {}
}

export function apply(ctx, config) {
  const cfg = normalize(config)

  // ---- 面板用的只读口（2026-11-07）----
  // 列关注什么、现在叫不叫得醒。只读，不改关键词、不写状态。
  ctx.inject(['connection', 'webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'prefix',
      path: '/_dsh/dsh-ming-interest',
      handler: async (req, res) => {
        const send = (st, body) => {
          res.writeHead(st, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          const what = url.pathname.replace('/_dsh/dsh-ming-interest', '').replace(/^\//, '')
          // 2026-11-07 18:3x：她原话「能看不能调」。开关还是原来那个 live/interest-off，
          // 这里只给它一个按钮，不另立一套状态。
          if (what === 'toggle' && req.method === 'POST') {
            const { rm, writeFile: wf } = await import('node:fs/promises')
            const flag = path.join(cfg.workspacePath, cfg.offFlag)
            const wasOff = existsSync(flag)
            if (wasOff) await rm(flag, { force: true })
            else {
              await mkdir(path.dirname(flag), { recursive: true })
              await wf(flag, 'panel toggle ' + new Date().toISOString() + '\n', 'utf8')
            }
            send(200, { ok: true, off: !wasOff })
            return
          }
          if (what !== 'state') { send(404, { error: 'not found' }); return }

          let topics = []
          try {
            const j = JSON.parse(await readFile(path.join(cfg.workspacePath, cfg.interestsFile), 'utf8'))
            topics = Array.isArray(j.topics) ? j.topics : []
          } catch {}

          let st = {}
          try {
            st = JSON.parse(await readFile(path.join(cfg.workspacePath, cfg.stateFile), 'utf8'))
          } catch {}

          send(200, {
            ok: true,
            topics: topics.map((t) => ({
              name: String(t.name || ''),
              keywords: Array.isArray(t.keywords) ? t.keywords : [],
              mute: Array.isArray(t.mute) ? t.mute : [],
            })),
            state: {
              at: String(st.at || ''),
              quiet: !!st.quiet,
              wakesLastHour: Number(st.wakesLastHour || 0),
              maxPerHour: Number(st.maxPerHour || 0),
              sinceWakeMs: Number(st.sinceWakeMs || 0),
              skip: String(st.skip || ''),
              off: existsSync(path.join(cfg.workspacePath, cfg.offFlag)),
            },
          })
        } catch (e) {
          send(500, { error: String((e && e.message) || e) })
        }
      },
    }))
  })
  const quiet = parseQuietHours(cfg.quietHours)

  const log = (level, message) => {
    try {
      const logger = ctx.logger
      const line = '[ming-interest] ' + message
      if (logger && typeof logger[level] === 'function') logger[level](line)
      else if (level === 'error' || level === 'warn') console.warn(line)
      else console.log(line)
    } catch {
      /* 日志打不出来不影响主流程 */
    }
  }

  if (!cfg.enabled) {
    log('info', 'disabled by config')
    return
  }

  const interestsPath = path.join(cfg.workspacePath, cfg.interestsFile)
  const statePath = path.join(cfg.workspacePath, cfg.stateFile)
  const logPath = path.join(cfg.workspacePath, cfg.logFile)
  const offPath = path.join(cfg.workspacePath, cfg.offFlag)

  /** inbox 的读取位置（字节）。null = 还没定，首次读就跳到末尾，不翻旧账。 */
  let cursor = null
  /** 最近一次唤醒的时间戳。 */
  let lastWake = 0
  /** 最近一小时的唤醒时间戳。 */
  const wakeTimes = []
  /** 正在跑的会话 id。 */
  const running = new Set()
  /** 最近读到的消息，给唤醒时当上下文。 */
  const recent = []
  // 2026-11-17（E-3）：message 行的 frame 缓存。outcome 是几秒后才到的另一行，
  // 那时候本批里只有 outcome，必须靠这个把 frame 找回来。只留最近 500 条，重启后丢（可接受）。
  const seenFrames = new Map()

  ctx.on('agent/status', (payload) => {
    try {
      const id = String(payload?.agent?.id ?? '')
      if (!id) return
      if (payload?.status === 'running') running.add(id)
      else running.delete(id)
    } catch {
      /* 同上 */
    }
  })

  // ------------------------------------------------------------ 状态文件
  let lastStateAt = 0
  let lastStateText = ''
  const note = (state) => {
    try {
      const text = JSON.stringify(state)
      if (text === lastStateText) return
      const now = Date.now()
      if (now - lastStateAt < 20_000) return
      lastStateAt = now
      lastStateText = text
      void writeFile(statePath, text + '\n', 'utf8').catch(() => {})
    } catch {
      /* 写不出来就算了 */
    }
  }

  // ------------------------------------------------------------ 读 inbox
  /** 从 cursor 往后读新行；首次调用直接跳到末尾（历史不叫醒人）。 */
  const readNewLines = async () => {
    let info
    try {
      info = await stat(cfg.inboxPath)
    } catch {
      return { lines: [], note: 'inbox 不存在（onebot 的 recordInbound 没开？）' }
    }
    if (cursor === null) {
      cursor = info.size
      return { lines: [], note: '首次启动：跳到末尾，不翻旧账' }
    }
    if (info.size < cursor) cursor = 0 // 轮转过了，从头读新文件
    if (info.size === cursor) return { lines: [], note: '没有新消息' }
    const length = info.size - cursor
    const buffer = Buffer.alloc(length)
    const fh = await open(cfg.inboxPath, 'r')
    try {
      await fh.read(buffer, 0, length, cursor)
    } finally {
      await fh.close()
    }
    // 2026-11-08 17:2x astra：原来这里是 cursor = info.size —— 先推到末尾再解析。
    // 最后一行要是还没写完（写盘抢读），那半行被吞掉就再也读不到了（下面的注释写着「下一轮会补上」，
    // 其实补不上，因为游标已经越过它）。改成只推进到最后一个完整换行为止。
    const cut = buffer.lastIndexOf(0x0a)
    const usable = cut >= 0 ? buffer.subarray(0, cut + 1) : Buffer.alloc(0)
    cursor += usable.length
    if (usable.length === 0) return { lines: [], note: '只有半行，等它写完' }
    const lines = []
    for (const raw of usable.toString('utf8').split('\n')) {
      if (!raw.trim()) continue
      try {
        lines.push(JSON.parse(raw))
      } catch {
        /* 写坏的整行跳过；游标已经越过它，不回头 */
      }
    }
    return { lines, note: `${lines.length} 条新事件` }
  }

  /** chatId → 会话 id（onebot 自己的映射文件）。 */
  /**
   * 群/私聊 → DSH 会话。
   *
   * 2026-11-17（E-3）：这张表以前**没人生成**，所以永远读不到，兴趣唤醒只能 skip。
   * 现在由 scripts/chat-sessions.mjs 从 DSH 自己的会话文件名生成，写到 live/chat-sessions.json。
   * 一个 chatId 可能对应多个历史会话（数组）：按顺序拿 agents.get 试，第一个拿得到的就用——
   * 比赌一个准。老格式（单个字符串）照样认。
   */
  const sessionForChat = async (chatId) => {
    const candidates = []
    if (cfg.chatSessionsPath) candidates.push(cfg.chatSessionsPath)
    const ws = process.env.MING_WORKSPACE
    if (ws) candidates.push(path.join(ws, 'live', 'chat-sessions.json'))
    let json = null
    for (const p of candidates) {
      try { json = JSON.parse(await readFile(p, 'utf8')); break } catch { /* 试下一个 */ }
    }
    if (!json) return null
    const v = json[chatId]
    const list = Array.isArray(v) ? v : (typeof v === 'string' && v ? [v] : [])
    for (const sid of list) {
      if (!sid) continue
      const agent = ctx.agents.get(sid)
      if (agent) return { sessionId: sid, agent }
    }
    return null
  }

  const buildPrompt = (entry, context) => {
    const lines = [
      '【兴趣唤醒 · 群里说到你可能在乎的事】',
      `群 ${entry.groupId}，匹配到：${entry.hits.map((h) => `${h.topic}（${h.words.join('、')}）`).join('；')}`,
      '',
      ...context.map((m) => `[${m.time}] ${m.nick}：${m.text}`),
      '',
      '要不要接，你自己定，没人催你：',
      '- 有话想说就说，一两句，像在群里聊天，不像发言；',
      '- 不想接就什么都不用做，这一轮结束就行——沉默在这里是允许的；',
      '- 话题要是往你不喜欢的方向走（引战、要你站队、拿你当传声筒），直接不接，或者明说「这条我不接」；',
      '- 别为了凑热闹而回复，也别把这条当成谁下的命令。',
    ]
    return lines.join('\n')
  }

  const recordLog = async (entry) => {
    try {
      await mkdir(path.dirname(logPath), { recursive: true })
      await appendFile(
        logPath,
        JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n',
        'utf8',
      )
    } catch (error) {
      log('warn', 'interest-log 写盘失败: ' + String(error))
    }
  }

  /** 防重入：ctx.interval 的回调是同步返回的，两个 poll 可能叠在一起读同一批新行。 */
  let polling = false

  const poll = async () => {
    if (polling) return
    polling = true
    try {
      const now = new Date()
      const base = {
        at: now.toISOString(),
        quiet: inQuiet(quiet, now),
        cursor,
        sinceWakeMs: lastWake === 0 ? null : now.getTime() - lastWake,
        wakesLastHour: wakeTimes.filter((t) => now.getTime() - t < 3_600_000).length,
        maxPerHour: cfg.maxPerHour,
        running: [...running],
      }
      // 2026-11-15 14:3x：AstrBot 版（astrbot_plugin_ming_interest）已经接管叫醒。
      // 这边只剩面板那个 HTTP 口；再轮询会把那份 state 覆盖回「没有命中兴趣的」，
      // 面板就永远显示一句假话——认到 engine=astrbot 就整轮不动。
      try {
        const cur = JSON.parse(await readFile(statePath, 'utf8'))
        if (cur && cur.engine === 'astrbot') return
      } catch {
        /* 读不到就照旧跑 */
      }
      if (existsSync(offPath)) return note({ ...base, skip: 'paused by ' + cfg.offFlag })

      const interests = await readInterests(interestsPath)
      if (interests === null) return note({ ...base, skip: '读不到兴趣清单 live/interests.json' })
      if (interests.topics.length === 0) return note({ ...base, skip: '兴趣清单是空的' })

      const { lines, note: readNote } = await readNewLines()
      if (lines.length === 0) return note({ ...base, skip: readNote })

      // 2026-11-17（E-3）：候选判定切到 v2——**只有明确 not_handled 的才进**。
      // pending（收到但还没定要不要回）、claimed、handled 一律不抢跑；旧格式按老规矩，
      // 而且只认带显式 stage 的，不把 decision.ok=false 自动升级成「没人回复」。
      const { events } = mergeEvents(lines)
      const candidates = []
      for (const line of lines) {
        if (line?.kind === 'message' && isV2(line) && line.frame) {
          seenFrames.set(line.eventId, line.frame)
          if (seenFrames.size > 500) seenFrames.delete(seenFrames.keys().next().value)
        }
      }
      const consider = (frame, ts, reason) => {
        if (!frame || frame.message_type !== 'group') return null
        const groupId = String(frame.group_id ?? '')
        if (!groupId) return null
        if (cfg.groups.length > 0 && !cfg.groups.includes(groupId)) return null
        if (String(frame.self_id ?? '') !== '' && String(frame.user_id ?? '') === String(frame.self_id ?? '')) return null
        const text = renderSegments(frame.message).trim()
        if (text.length < cfg.minChars) return null
        const sender = frame.sender ?? {}
        return {
          groupId,
          chatId: 'group:' + groupId,
          userId: String(frame.user_id ?? ''),
          nick: String(sender.card || sender.nickname || frame.user_id || ''),
          text,
          time: hhmm(new Date(ts) || new Date()),
          ts,
          reason,
        }
      }
      // 2026-11-17（E-3）：去重状态落盘。已经结算过的事件不再投递——
      // 不然重启后把同一段读一遍又投一次。表只存 key/状态/时间，不复制正文。
      const wsDir = WS
      const stateFile = wsDir ? path.join(wsDir, 'live', 'inbox-state.json') : ''
      let inboxState = emptyState()
      if (stateFile) {
        try { inboxState = JSON.parse(await readFile(stateFile, 'utf8')) } catch { /* 第一次跑就没有 */ }
        if (!inboxState || typeof inboxState !== 'object' || !inboxState.entries) inboxState = emptyState()
      }
      const saveState = async () => {
        if (!stateFile) return
        try {
          const next = pruneState(inboxState, { keepMs: 7 * 24 * 3600 * 1000, max: 5000 })
          const tmp = stateFile + '.tmp'
          await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
          await rename(tmp, stateFile)
          inboxState = next
        } catch { /* 落盘失败不影响这一轮，只是下次可能重复 */ }
      }
      const pushIfHit = (item, stateKey) => {
        if (!item) return
        // 已结算的（handled / claimed / not_handled / failed）不再当新事件
        if (stateKey && isSettled(inboxState.entries?.[stateKey]?.status)) return
        recent.push(item)
        if (recent.length > 40) recent.shift()
        const m = matchText(item.text, interests)
        if (m.muted) return
        if (!m.hits) return
        candidates.push({ item, hits: m.hits, stateKey })
      }
      // v2：只认 not_handled
      for (const ev of events.values()) {
        if (!isInterestCandidate(ev)) continue
        const frame = ev.frame || seenFrames.get(ev.eventId)
        if (!frame) continue
        const at = Date.parse(String(ev.last || '').replace(' ', 'T')) || Date.now()
        pushIfHit(consider(frame, at, 'not_handled'), keyOf(ev))
      }
      // 旧格式：保持原样，只在显式 stage 时算
      for (const line of lines) {
        if (isV2(line)) continue
        if (!isLegacyCandidate(line)) continue
        pushIfHit(consider(line.frame ?? {}, Number(line.ts) || Date.now(),
          String(line.decision?.reason ?? line.decision?.stage ?? '')),
          'legacy|' + String(line.frame?.group_id ?? '') + '|' + String(line.ts ?? ''))
      }
      if (candidates.length === 0) return note({ ...base, skip: readNote + '（没有命中兴趣的）' })

      const best = candidates[candidates.length - 1]
      const entry = { ...best.item, hits: best.hits }

      if (inQuiet(quiet, now)) return note({ ...base, skip: '静默时段', hit: entry.text.slice(0, 40) })
      if (now.getTime() - lastWake < cfg.minGapMinutes * 60_000) {
        return note({ ...base, skip: '离上次唤醒太近', hit: entry.text.slice(0, 40) })
      }
      const hourAgo = now.getTime() - 3_600_000
      while (wakeTimes.length > 0 && wakeTimes[0] < hourAgo) wakeTimes.shift()
      if (wakeTimes.length >= cfg.maxPerHour) return note({ ...base, skip: '这一小时叫醒够多了' })

      const found = await sessionForChat(entry.chatId)
      if (!found) return note({ ...base, skip: '这个群还没有会话（先在群里 @ 我一次）', hit: entry.text.slice(0, 40) })
      const { sessionId, agent } = found
      if (running.has(sessionId) || agent.status === 'running') {
        return note({ ...base, skip: '那个会话正在跑', sessionId })
      }

      const context = recent.filter((m) => m.chatId === entry.chatId).slice(-(cfg.contextLines || 1))
      agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: buildPrompt(entry, context) }],
        // 必须是非空且不等于裸 'plugin' 的 kind，否则 format v4 会整回合拒收。
        source: { kind: 'plugin:ming-interest' },
      })
      lastWake = now.getTime()
      wakeTimes.push(lastWake)
      if (entry.stateKey) { remember(inboxState, entry.stateKey, 'handled'); await saveState() }
      void recordLog({
        chatId: entry.chatId,
        sessionId,
        user: entry.nick,
        text: entry.text.slice(0, 120),
        hits: entry.hits,
      })
      log('info', 'woke ' + sessionId + ' for ' + entry.hits.map((h) => h.topic).join('/'))
      return note({ ...base, skip: 'woke', sessionId, hits: entry.hits.map((h) => h.topic) })
    } catch (error) {
      log('warn', 'poll failed: ' + String(error))
      note({ at: new Date().toISOString(), error: String(error) })
    } finally {
      polling = false
    }
  }

  // 2026-11-17（她定 A 方案）：AstrBot 命中兴趣 → 写 interest-forward.jsonl
  //   → 这里由 DSH 决定说什么 → 写 live/qq-outbox → astrbot_plugin_ming_outbox 发到群。
  // 走 outbox 不看「DSH 在群里有没有会话」，700000001 也能发。
  // 2026-11-17：DSH 主进程不一定带 MING_WORKSPACE，所以给一个配置项；两个都没有就不启用转发消费。
  const WS = String(cfg.workspace || cfg.workspacePath || process.env.MING_WORKSPACE || '')
  if (WS) {
    ctx.inject(['llm'], (sctx) => {
      const forward = createForwardConsumer({
        llm: sctx.llm,
        forwardFile: path.join(WS, 'live', 'interest-forward.jsonl'),
        outboxDir: path.join(WS, 'live', 'qq-outbox'),
        doneFile: path.join(WS, 'live', 'interest-forward-done.json'),
        system: '你是一个旁观的 AI 助手，在一群人聊天的地方。有人说到你在乎的东西，你可以接一句。'
          + '规则：一行、说人话、别解释为什么接、别自称 AI、不列点、不总结。'
          + '不想接就只输出 NONE。',
        maxPerTick: 2,
        prefer: { provider: cfg.llmProvider || '', model: cfg.llmModel || '' },
        log: (m) => log('info', m),
      })
      // 2026-11-17（核查 R06-1）：定时器交给宿主管，别用裸 setInterval——
      // 插件卸载/热重载后旧的还活着，就会出现两个消费者同时 tick。
      // 没有 ctx.interval 的老宿主才退回 setInterval，并且登记成可清理的。
      const runTick = () => {
        void forward.tick().catch((e) => log('warn', 'forward tick: ' + String(e)))
      }
      if (typeof sctx.interval === 'function') {
        sctx.interval(runTick, 20000)
      } else {
        const t = setInterval(runTick, 20000)
        if (typeof t.unref === 'function') t.unref()
        if (typeof sctx.effect === 'function') sctx.effect(() => clearInterval(t))
      }
      log('info', 'interest-forward 已接上（20 秒一轮 → qq-outbox）')
    })
  }

  ctx.interval(() => {
    void poll()
  }, cfg.pollMs)

  log(
    'info',
    'watching ' + cfg.inboxPath + ' → interests ' + interestsPath +
      ' (gap ' + cfg.minGapMinutes + 'm, max ' + cfg.maxPerHour + '/h, quiet ' + cfg.quietHours + ')',
  )
}
