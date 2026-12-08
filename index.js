/**
 * dsh-conversation-history
 *
 * Two capabilities, both registered per Agent:
 *
 * 1. Looking back at *previous* conversations:
 *      history_list    list recent conversations (newest first)
 *      history_search  full-text search across conversations, or inside one
 *      history_read    read a conversation transcript
 *    Served by the harness's own `sessionQuery` service (SQLite session index),
 *    so no log parsing or file paths are involved.
 *
 * 2. Long-term memory that survives across conversations:
 *      memory          remember / search / recall / list / adopt / forget
 *    Backed by a small JSON document under ~/.dsh/memory/memories.json, and
 *    surfaced to the model every turn through a compact `systemPrompt` context
 *    block so it knows what it already knows without calling a tool.
 *
 * Tools are registered inside each Agent's own context: a context-global
 * registration is not visible to a Session.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createMemoryStore, defaultMemoryDir } from './lib/memory-store.js'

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

const DEFAULT_INJECTION_BUDGET = 400
const DEFAULT_MIN_TOOL_CALLS = 5

const KIND_LABEL = {
  fact: '事实',
  account: '账号',
  preference: '偏好',
  project: '项目',
  decision: '决策',
  pitfall: '坑',
}

const STATUS_LABEL = { active: '生效', draft: '草稿', deleted: '已删除' }

/** Plugin options with defaults; every field is optional in the bundle patch. */
function normalizeOptions(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const budget = Number(raw.injectionBudget)
  const minCalls = Number(raw.captureMinToolCalls)
  return {
    memoryDir: typeof raw.memoryDir === 'string' && raw.memoryDir.trim() !== '' ? raw.memoryDir.trim() : defaultMemoryDir(),
    autoRemember: ['off', 'draft', 'auto'].includes(raw.autoRemember) ? raw.autoRemember : 'draft',
    secretPolicy: ['deny', 'ask', 'allow'].includes(raw.secretPolicy) ? raw.secretPolicy : 'deny',
    injectionBudget: Number.isFinite(budget) ? Math.min(Math.max(budget, 0), 4000) : DEFAULT_INJECTION_BUDGET,
    captureMinToolCalls: Number.isFinite(minCalls) ? Math.min(Math.max(minCalls, 1), 100) : DEFAULT_MIN_TOOL_CALLS,
  }
}

function rowLine(row) {
  const label = KIND_LABEL[row.kind] ?? row.kind
  const status = row.status === 'active' ? '' : `（${STATUS_LABEL[row.status] ?? row.status}）`
  return `- [${label}] ${row.title}${status} — ${row.id}`
}

function buildMemoryTool(store, defineTool, options) {
  return defineTool({
    name: 'memory',
    description:
      'Long-term memory shared by every conversation (persisted on this machine under the user\'s .dsh directory). '
      + 'A compact excerpt of active memories is already injected into your prompt each turn; use this tool when you need more. '
      + 'Actions: remember (write one durable fact — account names, environment quirks, user preferences, decisions and their reasons, hard-won pitfalls; '
      + 'NOT passwords and NOT one-off details), search (keyword lookup), recall (full text of one id), list (what is stored), '
      + 'adopt (promote a draft to active), forget (soft delete), status (counts and the injected excerpt). '
      + 'Prefer one precise record over many vague ones; update an existing record instead of duplicating it.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'remember | search | recall | list | adopt | forget | status',
      },
      id: { type: 'string', description: 'Memory id (for recall / adopt / forget).' },
      kind: { type: 'string', description: 'fact | account | preference | project | decision | pitfall (default fact).' },
      title: { type: 'string', description: 'One-line title. Re-using an existing title updates that record.' },
      body: { type: 'string', description: 'The full content — what future-you needs to know, including why.' },
      tags: { type: 'string', description: 'Comma-separated tags, e.g. "网站,账号".' },
      query: { type: 'string', description: 'Keywords for search.' },
      scope: { type: 'string', description: 'global (default) | project.' },
      status: { type: 'string', description: 'active (default — in force immediately) | draft (waiting for adoption).' },
      include_deleted: { type: 'boolean', description: 'Include soft-deleted records in list/search.' },
      limit: { type: 'number', description: 'Max rows (default 10 for search, 30 for list).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string' },
          text: { type: 'string' },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text ?? '' }]
      },
    },
    async execute(args, exec) {
      const action = String(args?.action ?? '').trim().toLowerCase()
      const fail = (message) => ({ ok: false, action, text: `memory ${action || '?'} 失败：${message}` })
      try {
        switch (action) {
          case 'remember': {
            const result = await store.remember({
              kind: String(args?.kind ?? 'fact'),
              title: args?.title,
              body: args?.body,
              tags: args?.tags,
              scope: args?.scope,
              status: args?.status,
              cwd: typeof exec?.cwd === 'string' ? exec.cwd : undefined,
              source: 'model',
            })
            const row = result.memory
            const verb = result.updated ? '已更新' : '已记住'
            const where = [row.scope === 'project' ? '项目级' : '全局', STATUS_LABEL[row.status] ?? row.status].join(' · ')
            return {
              ok: true,
              action,
              text: `${verb} [${KIND_LABEL[row.kind] ?? row.kind}] ${row.title}\n`
                + `id: ${row.id}（${where}）\n`
                + `${clip(row.body, 600)}`,
            }
          }
          case 'search': {
            const query = String(args?.query ?? '').trim()
            if (query === '') return fail('query 不能为空')
            const limit = Math.min(Math.max(Number(args?.limit ?? 10) || 10, 1), 50)
            const hits = store.search(query, {
              limit,
              includeDeleted: args?.include_deleted === true,
              ...(typeof args?.kind === 'string' && args.kind.trim() !== '' ? { kind: args.kind.trim() } : {}),
            })
            if (hits.length === 0) {
              return { ok: true, action, text: `没有找到包含「${query}」的记忆（共 ${store.counts().active} 条生效记忆）。` }
            }
            const lines = hits.map((hit) => `${rowLine(hit.row)}\n  ${clip(hit.snippet, 260)}`)
            return {
              ok: true,
              action,
              text: `命中 ${hits.length} 条（关键词「${query}」）：\n${lines.join('\n')}\n\n用 recall + id 取全文。`,
            }
          }
          case 'recall': {
            const id = String(args?.id ?? '').trim()
            if (id === '') return fail('id 不能为空')
            const row = await store.touch(id)
            if (row === undefined) return fail(`找不到 id=${id}`)
            const head = `[${KIND_LABEL[row.kind] ?? row.kind}] ${row.title} — ${row.id}`
            const meta = [
              `状态: ${STATUS_LABEL[row.status] ?? row.status}`,
              `范围: ${row.scope === 'project' ? `项目级（${row.cwd ?? '当前目录'}）` : '全局'}`,
              row.tags.length > 0 ? `标签: ${row.tags.join(', ')}` : '',
              `创建: ${formatTime(row.createdAt)}`,
              `更新: ${formatTime(row.updatedAt)}`,
            ].filter(Boolean).join(' · ')
            return { ok: true, action, text: `${head}\n${meta}\n\n${row.body || '(无正文)'}` }
          }
          case 'list': {
            const limit = Math.min(Math.max(Number(args?.limit ?? 30) || 30, 1), 100)
            const counts = store.counts()
            const rows = store.all({ includeDeleted: args?.include_deleted === true }).slice(0, limit)
            if (rows.length === 0) {
              return { ok: true, action, text: '记忆库是空的。用 action=remember 写入第一条。' }
            }
            const head = `共 ${counts.total} 条（生效 ${counts.active} / 草稿 ${counts.draft}${counts.deleted > 0 ? ` / 已删除 ${counts.deleted}` : ''}）`
            const groups = new Map()
            for (const row of rows) {
              const key = KIND_LABEL[row.kind] ?? row.kind
              if (!groups.has(key)) groups.set(key, [])
              groups.get(key).push(row)
            }
            const sections = [...groups.entries()].map(([key, items]) => `### ${key}（${items.length}）\n${items.map(rowLine).join('\n')}`)
            return { ok: true, action, text: `${head}\n\n${sections.join('\n\n')}` }
          }
          case 'adopt':
          case 'forget': {
            const id = String(args?.id ?? '').trim()
            if (id === '') return fail('id 不能为空')
            const status = action === 'adopt' ? 'active' : 'deleted'
            const row = await store.setStatus(id, status)
            if (row === undefined) return fail(`找不到 id=${id}`)
            return {
              ok: true,
              action,
              text: action === 'adopt'
                ? `已采纳：${row.title}（${row.id}）现在生效，并会进入后续轮次的记忆摘录。`
                : `已删除：${row.title}（${row.id}）。软删除，可用 include_deleted 查看或再 adopt 回来。`,
            }
          }
          case 'status': {
            const counts = store.counts()
            const excerpt = store.indexText(options.injectionBudget)
            const kinds = Object.entries(counts.byKind).map(([key, value]) => `${KIND_LABEL[key] ?? key} ${value}`).join(' · ') || '无'
            return {
              ok: true,
              action,
              text: `记忆库: ${store.file}\n`
                + `条数: ${counts.total}（生效 ${counts.active} / 草稿 ${counts.draft} / 已删除 ${counts.deleted}）\n`
                + `分布: ${kinds}\n`
                + `配置: autoRemember=${options.autoRemember} · secretPolicy=${options.secretPolicy} · 注入预算=${options.injectionBudget} 字符\n\n`
                + `当前注入到每轮提示词的摘录（${excerpt.length} 字符）:\n${excerpt === '' ? '(空 — 没有生效记忆，或预算为 0)' : excerpt}`,
            }
          }
          default:
            return fail(`未知 action "${action}"，可用：remember / search / recall / list / adopt / forget / status`)
        }
      } catch (error) {
        return fail(String(error?.message ?? error))
      }
    },
  })
}

export function apply(ctx, config) {
  const attached = new Map()
  let disposed = false

  const options = normalizeOptions(config)
  const store = createMemoryStore({ dir: options.memoryDir })

  const attach = (agent) => {
    if (disposed || agent === null || agent === undefined) return
    if (agent.ctx === undefined || attached.has(agent)) return
    try {
      const branch = agent.ctx.isolate('conversationHistory')
      const fiber = branch.plugin({
        name: 'conversation-history-agent',
        inject: ['tools', 'sessionQuery'],
        async apply(inner) {
          const { defineTool } = await kit()
          const tools = inner.tools ?? inner.get?.('tools')
          if (tools === null || tools === undefined) return

          // Long-term memory does not depend on the session index.
          tools.register(buildMemoryTool(store, defineTool, options))

          // Inject a compact memory excerpt into every prompt of this Agent, so
          // the model knows what it already knows without spending a tool call.
          const systemPrompt = inner.systemPrompt ?? inner.get?.('systemPrompt')
          if (systemPrompt !== null && systemPrompt !== undefined && options.injectionBudget > 0) {
            const register = () => systemPrompt.context({
              name: 'conversation-history-memory',
              order: 150,
              text: () => store.indexText(options.injectionBudget),
            })
            try {
              if (typeof inner.effect === 'function') inner.effect(register)
              else register()
            } catch {
              // An older runtime without prompt contexts still keeps the tool.
            }
          }

          // Conversation history needs the session index.
          const sessionQuery = inner.sessionQuery ?? inner.get?.('sessionQuery')
          if (sessionQuery === null || sessionQuery === undefined) return
          for (const definition of buildTools(sessionQuery, defineTool)) tools.register(definition)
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