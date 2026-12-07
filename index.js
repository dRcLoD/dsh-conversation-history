/**
 * dsh-conversation-history
 *
 * Gives the model three tools so it can look back at *previous* conversations
 * from inside the current one:
 *
 *   history_list    list recent conversations (newest first)
 *   history_search  full-text search across conversations, or inside one
 *   history_read    read a conversation transcript
 *
 * Everything is served by the harness's own `sessionQuery` service (backed by
 * the SQLite session index), so no log parsing or file paths are involved.
 *
 * Tools are registered inside each Agent's own context: a context-global
 * registration is not visible to a Session.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'conversation-history'
export const inject = ['tools', 'sessionQuery']

/**
 * Resolve a package that ships with the running DeepSeek Harness installation.
 * A profile-installed bundle cannot resolve `@deepseek-ai/dsh-*` on its own, so
 * the host process's own entry point is used as the resolution anchor.
 * @returns {NodeRequire} a require anchored inside the DSH installation.
 */
function dshRequire() {
  const anchors = []
  if (process.argv[1] !== undefined) anchors.push(process.argv[1])
  if (process.env.DSH_INSTALL !== undefined) anchors.push(path.join(process.env.DSH_INSTALL, 'package.json'))
  anchors.push(path.join(process.cwd(), 'package.json'))
  const probes = []
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      req.resolve('@deepseek-ai/dsh-shell')
      return req
    } catch (error) {
      probes.push(`${anchor}: ${error?.code ?? error}`)
    }
  }
  let dir = path.dirname(fileURLToPath(import.meta.url))
  const root = path.parse(dir).root
  while (dir !== root) {
    const candidate = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-shell', 'lib', 'index.js')
    if (fs.existsSync(candidate)) return createRequire(candidate)
    dir = path.dirname(dir)
  }
  throw new Error(
    `dsh-conversation-history: cannot locate the DeepSeek Harness installation (tried ${probes.join('; ')}); set DSH_INSTALL to its directory`,
  )
}

const dsh = dshRequire()
const loadShipped = (id) => import(pathToFileURL(dsh.resolve(id)).href)

let kitPromise
function kit() {
  kitPromise ??= loadShipped('@deepseek-ai/dsh-tools').then((module) => ({ defineTool: module.defineTool }))
  return kitPromise
}

const DEFAULT_LIST = 10
const DEFAULT_SEARCH = 8
const READ_BUDGET = 14000

/** Titles never change once a session is finished; cache them per process. */
const titleCache = new Map()

function clip(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

function textOfParts(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image') parts.push(`[图片${part.attachment?.name ? `: ${part.attachment.name}` : ''}]`)
  }
  return parts.join('\n')
}

/** One compact line for a log event, or '' when the event carries no prose. */
function eventText(event) {
  const data = event?.data ?? {}
  switch (event?.type) {
    case 'user/message':
      return textOfParts(data.content)
    case 'assistant/message':
      return textOfParts(data.message?.content)
    case 'tool/call': {
      const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '')
      return `[工具] ${data.name ?? 'tool'} ${clip(args, 220)}`
    }
    case 'tool/result': {
      const body = textOfParts(data.message?.content)
      return `[结果] ${clip(body, 260)}`
    }
    case 'system/message':
      return `[系统] ${clip(textOfParts(data.content) || data.text || '', 200)}`
    default:
      return ''
  }
}

function titleOf(value) {
  if (typeof value === 'string') return value.trim()
  if (value !== null && typeof value === 'object') {
    for (const key of ['title', 'text', 'name']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') return value[key].trim()
    }
  }
  return ''
}

/** Best-effort title for a session, derived from the log when no index title exists. */
async function sessionTitle(sessionQuery, sessionId) {
  const cached = titleCache.get(sessionId)
  if (cached !== undefined) return cached
  let title = ''
  try {
    title = titleOf(await sessionQuery.readTitle(sessionId))
  } catch {
    // Index titles are optional; fall back to the log below.
  }
  if (title === '') {
    try {
      const events = await sessionQuery.listEvents(sessionId)
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index]?.type === 'session/title') {
          title = titleOf(events[index].data)
          if (title !== '') break
        }
      }
      if (title === '' && Array.isArray(events)) {
        const firstUser = events.find((event) => event?.type === 'user/message')
        title = clip(textOfParts(firstUser?.data?.content).replace(/\s+/g, ' '), 80)
      }
    } catch {
      // A live-only or unreadable session keeps an empty title.
    }
  }
  const value = title === '' ? '' : clip(title, 100)
  titleCache.set(sessionId, value)
  return value
}

function formatTime(ms) {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(ms)
  }
}

function buildTools(sessionQuery, defineTool) {
  const historyList = defineTool({
    name: 'history_list',
    description:
      'List recent conversations (sessions) in this harness, newest first — the model\'s window into what was discussed BEFORE this conversation. '
      + 'Each row has id, title, created time, cwd, live/persisted state and event count. '
      + 'The current conversation is excluded unless include_current is true. '
      + 'Follow up with history_search to find a topic, or history_read to read a transcript.',
    parameters: {
      limit: { type: 'number', description: `How many conversations to return (default ${DEFAULT_LIST}, max 50).` },
      include_current: { type: 'boolean', description: 'Also include the conversation this call runs in.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          sessions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string' },
                createdAt: { type: 'number' },
                createdText: { type: 'string' },
                cwd: { type: 'string' },
                live: { type: 'boolean' },
                persisted: { type: 'boolean' },
                isCurrent: { type: 'boolean' },
                parentSession: { type: 'string' },
                agentPreset: { type: 'string' },
              },
            },
          },
        },
      },
      render(_args, value) {
        if (!value.ok) return [{ type: 'text', text: 'history_list failed' }]
        if (value.sessions.length === 0) return [{ type: 'text', text: '没有历史对话。' }]
        const lines = value.sessions.map((row, index) => {
          const flags = [row.isCurrent ? '当前' : '', row.live ? 'live' : '', row.persisted ? '' : '未落盘']
            .filter(Boolean)
            .join(',')
          return `${index + 1}. ${row.title || '(无标题)'} — ${row.id}`
            + `\n   ${row.createdText || ''}${flags ? ` · ${flags}` : ''}${row.cwd ? ` · ${row.cwd}` : ''}`
        })
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const limit = Math.min(Math.max(Number(args?.limit ?? DEFAULT_LIST) || DEFAULT_LIST, 1), 50)
      const includeCurrent = args?.include_current === true
      const currentId = exec?.agent?.id
      const records = await sessionQuery.listSessions()
      const ordered = [...records].sort((a, b) => (b?.header?.createdAt ?? 0) - (a?.header?.createdAt ?? 0))
      const selected = ordered
        .filter((record) => includeCurrent || record?.header?.id !== currentId)
        .slice(0, limit)
      const sessions = await Promise.all(selected.map(async (record) => {
        const header = record?.header ?? {}
        const title = await sessionTitle(sessionQuery, header.id)
        return {
          id: String(header.id ?? ''),
          ...(title === '' ? {} : { title }),
          ...(Number.isFinite(header.createdAt) ? { createdAt: header.createdAt, createdText: formatTime(header.createdAt) } : {}),
          ...(typeof header.cwd === 'string' ? { cwd: header.cwd } : {}),
          live: record?.live === true,
          persisted: record?.persisted === true,
          isCurrent: header.id === currentId,
          ...(typeof header.parentSession === 'string' ? { parentSession: header.parentSession } : {}),
          ...(typeof header.agentPreset === 'string' ? { agentPreset: header.agentPreset } : {}),
        }
      }))
      return { ok: true, sessions }
    },
  })

  const historySearch = defineTool({
    name: 'history_search',
    description:
      'Full-text search PAST conversations. Without session_id it searches across every conversation and groups hits per session '
      + '(each group carries the best matching snippet plus match count); with session_id it searches inside that one conversation '
      + 'and returns individual matching events with sequence numbers usable with history_read. '
      + 'Use this first when the user refers to something discussed earlier, then history_read for the full context.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords or a phrase to look for, e.g. a project name, error text, or topic.' },
      limit: { type: 'number', description: `Maximum number of results (default ${DEFAULT_SEARCH}, max 30).` },
      session_id: { type: 'string', description: 'Optional: search only inside this conversation id.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          scope: { type: 'string' },
          query: { type: 'string' },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                title: { type: 'string' },
                createdAt: { type: 'number' },
                createdText: { type: 'string' },
                snippet: { type: 'string' },
                seq: { type: 'number' },
                eventType: { type: 'string' },
              },
            },
          },
          events: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                seq: { type: 'number' },
                type: { type: 'string' },
                time: { type: 'number' },
                timeText: { type: 'string' },
                snippet: { type: 'string' },
              },
            },
          },
          nextCursor: { type: 'string' },
        },
      },
      render(_args, value) {
        if (!value.ok) return [{ type: 'text', text: 'history_search failed' }]
        if (Array.isArray(value.sessions)) {
          if (value.sessions.length === 0) return [{ type: 'text', text: `没有找到包含「${value.query}」的历史对话。` }]
          const lines = value.sessions.map((row) => `${row.title || '(无标题)'} — ${row.id}\n   ${row.createdText || ''}\n   ${clip(row.snippet, 300)}`)
          return [{ type: 'text', text: lines.join('\n\n') }]
        }
        const rows = value.events ?? []
        if (rows.length === 0) return [{ type: 'text', text: `会话内没有找到「${value.query}」。` }]
        return [{
          type: 'text',
          text: rows.map((row) => `#${row.seq} [${row.type}] ${row.timeText || ''}\n   ${clip(row.snippet, 300)}`).join('\n'),
        }]
      },
    },
    async execute(args) {
      const query = String(args?.query ?? '').trim()
      if (query === '') return { ok: false, scope: 'error', query, sessions: [], events: [] }
      const limit = Math.min(Math.max(Number(args?.limit ?? DEFAULT_SEARCH) || DEFAULT_SEARCH, 1), 30)
      const sessionId = typeof args?.session_id === 'string' ? args.session_id.trim() : ''
      if (sessionId !== '') {
        const page = await sessionQuery.searchEvents({ sessionId, query, limit })
        return {
          ok: true,
          scope: 'session',
          query,
          events: (page?.items ?? []).map((hit) => ({
            seq: hit.seq,
            type: String(hit.type ?? ''),
            ...(Number.isFinite(hit.time) ? { time: hit.time, timeText: formatTime(hit.time) } : {}),
            snippet: String(hit.snippet ?? ''),
          })),
          ...(page?.nextCursor !== undefined ? { nextCursor: String(page.nextCursor) } : {}),
        }
      }
      const page = await sessionQuery.searchSessions({ query, limit })
      const sessions = await Promise.all((page?.items ?? []).map(async (hit) => {
        const header = hit?.header ?? {}
        const title = await sessionTitle(sessionQuery, header.id)
        return {
          id: String(header.id ?? ''),
          ...(title === '' ? {} : { title }),
          ...(Number.isFinite(header.createdAt) ? { createdAt: header.createdAt, createdText: formatTime(header.createdAt) } : {}),
          snippet: String(hit?.bestMatch?.snippet ?? ''),
          ...(Number.isFinite(hit?.bestMatch?.seq) ? { seq: hit.bestMatch.seq } : {}),
          ...(typeof hit?.bestMatch?.type === 'string' ? { eventType: hit.bestMatch.type } : {}),
        }
      }))
      return {
        ok: true,
        scope: 'all',
        query,
        sessions,
        ...(page?.nextCursor !== undefined ? { nextCursor: String(page.nextCursor) } : {}),
      }
    },
  })

  const historyRead = defineTool({
    name: 'history_read',
    description:
      'Read a past conversation as a compact transcript: user messages, assistant replies, tool calls and tool results in sequence order. '
      + 'Long conversations are trimmed to fit a budget — pass tail:true for the most recent part, or raise max_chars. '
      + 'Get ids from history_list or history_search.',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Conversation id, e.g. session-0ec3ad32-…' },
      tail: { type: 'boolean', description: 'Keep the END of the conversation instead of the beginning when it does not fit.' },
      max_chars: { type: 'number', description: `Character budget for the transcript (default ${READ_BUDGET}).` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          sessionId: { type: 'string', required: true },
          eventCount: { type: 'number' },
          lineCount: { type: 'number' },
          truncated: { type: 'boolean' },
          text: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        if (!value.ok) return [{ type: 'text', text: `history_read failed: ${value.error ?? 'unknown error'}` }]
        const head = `会话 ${value.sessionId}（${value.eventCount} 个事件${value.truncated ? '，已截断' : ''}）`
        return [{ type: 'text', text: `${head}\n\n${value.text || '(空)'}` }]
      },
    },
    async execute(args) {
      const sessionId = String(args?.session_id ?? '').trim()
      if (sessionId === '') {
        return { ok: false, sessionId: '', eventCount: 0, lineCount: 0, truncated: false, text: '', error: 'session_id is required' }
      }
      const budget = Math.min(Math.max(Number(args?.max_chars ?? READ_BUDGET) || READ_BUDGET, 500), 60000)
      let events
      try {
        events = await sessionQuery.listEvents(sessionId)
      } catch (error) {
        return {
          ok: false,
          sessionId,
          eventCount: 0,
          lineCount: 0,
          truncated: false,
          text: '',
          error: String(error?.message ?? error),
        }
      }
      const lines = []
      for (const event of events) {
        const body = eventText(event)
        if (body.trim() === '') continue
        const who = event.type === 'user/message' ? '用户'
          : event.type === 'assistant/message' ? '助手'
            : event.type === 'tool/call' ? '调用'
              : event.type === 'tool/result' ? '结果'
                : '系统'
        lines.push(`#${event.seq} [${who}] ${body}`)
      }
      const joined = lines.join('\n\n')
      const truncated = joined.length > budget
      let text = joined
      if (truncated) {
        text = args?.tail === true ? joined.slice(-budget) : joined.slice(0, budget)
      }
      return {
        ok: true,
        sessionId,
        eventCount: events.length,
        lineCount: lines.length,
        truncated,
        text,
      }
    },
  })

  return [historyList, historySearch, historyRead]
}

export function apply(ctx, config) {
  const attached = new Map()
  let disposed = false

  const attach = (agent) => {
    if (disposed || agent === null || agent === undefined) return
    if (agent.ctx === undefined || attached.has(agent)) return
    try {
      const branch = agent.ctx.isolate('conversationHistory')
      const fiber = branch.plugin({
        name: 'conversation-history-agent',
        inject: ['tools', 'sessionQuery'],
        async apply(inner) {
          const sessionQuery = inner.sessionQuery ?? inner.get?.('sessionQuery')
          if (sessionQuery === null || sessionQuery === undefined) return
          const { defineTool } = await kit()
          for (const definition of buildTools(sessionQuery, defineTool)) inner.tools.register(definition)
        },
      })
      attached.set(agent, fiber)
    } catch {
      // An Agent without a tool scope simply gets no history tools.
    }
  }

  const release = (agent) => {
    const fiber = attached.get(agent)
    attached.delete(agent)
    try {
      fiber?.dispose?.()
    } catch {
      // Already released with the Agent's scope.
    }
  }

  try {
    const agents = ctx.get('agents')
    for (const agent of agents?.list?.() ?? []) attach(agent)
    ctx.on('agent/created', ({ agent }) => attach(agent))
    ctx.on('agent/disposed', ({ agent }) => release(agent))
  } catch {
    // Host without agent lifecycle events: nothing to attach to.
  }

  ctx.on('dispose', () => {
    disposed = true
    for (const agent of [...attached.keys()]) release(agent)
  })
}