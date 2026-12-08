/**
 * A small, durable, file-backed long-term memory store.
 *
 * Layout: one JSON document at `<dir>/memories.json` (plus a `.bak` copy of the
 * previous revision). Every write is atomic (tmp file + rename) and serialized
 * through a single promise chain, so two concurrent tool calls cannot interleave
 * a read-modify-write and lose an entry.
 *
 * Deliberately NOT stored here: passwords. A memory record only carries text
 * (title / body / tags); the default configuration keeps secrets out of the
 * model's reach entirely.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MEMORY_VERSION = 1
export const KINDS = ['fact', 'account', 'preference', 'project', 'decision', 'pitfall']
export const STATUSES = ['draft', 'active', 'deleted']

export function defaultMemoryDir() {
  if (typeof process.env.DSH_MEMORY_DIR === 'string' && process.env.DSH_MEMORY_DIR.trim() !== '') {
    return process.env.DSH_MEMORY_DIR.trim()
  }
  return path.join(os.homedir(), '.dsh', 'memory')
}

function emptyDb() {
  return { version: MEMORY_VERSION, updatedAt: 0, memories: [] }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTags(tags) {
  const source = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(/[,，;；\s]+/) : []
  const seen = new Set()
  const out = []
  for (const raw of source) {
    const tag = String(raw ?? '').trim()
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag.slice(0, 24))
    if (out.length >= 12) break
  }
  return out
}

function newId() {
  return `mem_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** Terms used for scoring: latin words, CJK bigrams and single CJK chars. */
function termsOf(text) {
  const value = String(text ?? '').toLowerCase()
  const terms = new Set()
  for (const word of value.match(/[a-z0-9_@.:\-\\/]{2,}/g) ?? []) terms.add(word)
  const cjk = value.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]+/g) ?? []
  for (const run of cjk) {
    if (run.length === 1) terms.add(run)
    for (let i = 0; i + 1 < run.length; i += 1) terms.add(run.slice(i, i + 2))
  }
  return [...terms]
}

export function createMemoryStore(options = {}) {
  const dir = typeof options.dir === 'string' && options.dir.trim() !== '' ? options.dir.trim() : defaultMemoryDir()
  const file = path.join(dir, 'memories.json')
  const backup = path.join(dir, 'memories.json.bak')

  let db = null
  let chain = Promise.resolve()

  const load = () => {
    if (db !== null) return db
    let parsed = null
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      parsed = null
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.memories)) {
      db = emptyDb()
      return db
    }
    db = {
      version: MEMORY_VERSION,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      memories: parsed.memories.filter(isRecord).map((row) => ({
        id: String(row.id ?? newId()),
        kind: KINDS.includes(row.kind) ? row.kind : 'fact',
        title: String(row.title ?? '').slice(0, 160),
        body: String(row.body ?? ''),
        tags: normalizeTags(row.tags),
        scope: row.scope === 'project' ? 'project' : 'global',
        cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
        status: STATUSES.includes(row.status) ? row.status : 'active',
        source: typeof row.source === 'string' ? row.source : undefined,
        createdAt: Number.isFinite(row.createdAt) ? row.createdAt : Date.now(),
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now(),
        lastUsedAt: Number.isFinite(row.lastUsedAt) ? row.lastUsedAt : undefined,
      })),
    }
    return db
  }

  const persist = (next) => {
    next.version = MEMORY_VERSION
    next.updatedAt = Date.now()
    fs.mkdirSync(dir, { recursive: true })
    try {
      if (fs.existsSync(file)) fs.copyFileSync(file, backup)
    } catch {
      // A missing backup never blocks the write itself.
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    db = next
  }

  /** Serialize every mutation; the callback receives the current document. */
  const mutate = (fn) => {
    const run = chain.then(async () => {
      const current = load()
      const draft = { version: current.version, updatedAt: current.updatedAt, memories: [...current.memories] }
      const result = await fn(draft)
      persist(draft)
      return result
    })
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  const active = (row) => row.status === 'active'

  return {
    dir,
    file,

    get path() {
      return file
    },

    /** Every non-deleted record, newest activity first. */
    all({ includeDeleted = false } = {}) {
      return load().memories
        .filter((row) => includeDeleted || row.status !== 'deleted')
        .sort((a, b) => (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt))
    },

    get(id) {
      const wanted = String(id ?? '').trim().toLowerCase()
      if (wanted === '') return undefined
      return load().memories.find((row) => row.id.toLowerCase() === wanted)
    },

    counts() {
      const out = { total: 0, active: 0, draft: 0, deleted: 0, byKind: {} }
      for (const row of load().memories) {
        out.total += 1
        if (row.status === 'active') out.active += 1
        else if (row.status === 'draft') out.draft += 1
        else out.deleted += 1
        if (row.status !== 'deleted') out.byKind[row.kind] = (out.byKind[row.kind] ?? 0) + 1
      }
      return out
    },

    async remember(input) {
      const kind = KINDS.includes(input.kind) ? input.kind : 'fact'
      const title = String(input.title ?? '').trim().slice(0, 160)
      const body = String(input.body ?? '').trim()
      if (title === '' && body === '') throw new Error('title 和 body 不能同时为空')
      const tags = normalizeTags(input.tags)
      const status = input.status === 'draft' ? 'draft' : 'active'
      const scope = input.scope === 'project' ? 'project' : 'global'
      const cwd = scope === 'project' ? (typeof input.cwd === 'string' ? input.cwd : undefined) : undefined
      const now = Date.now()

      return mutate((draft) => {
        // Same title (case-insensitive) or an identical body updates in place.
        const key = (title || body).toLowerCase()
        const existing = draft.memories.find((row) => row.status !== 'deleted'
          && ((row.title || row.body).toLowerCase() === key))
        if (existing !== undefined) {
          existing.kind = kind
          if (title !== '') existing.title = title
          if (body !== '') existing.body = body
          if (tags.length > 0) existing.tags = normalizeTags([...existing.tags, ...tags])
          existing.scope = scope
          if (cwd !== undefined) existing.cwd = cwd
          if (status === 'active') existing.status = 'active'
          existing.updatedAt = now
          if (typeof input.source === 'string') existing.source = input.source
          return { memory: { ...existing }, updated: true }
        }
        const row = {
          id: newId(),
          kind,
          title: title === '' ? body.slice(0, 80) : title,
          body,
          tags,
          scope,
          ...(cwd === undefined ? {} : { cwd }),
          status,
          ...(typeof input.source === 'string' ? { source: input.source } : {}),
          createdAt: now,
          updatedAt: now,
        }
        draft.memories.push(row)
        return { memory: { ...row }, updated: false }
      })
    },

    async touch(id) {
      const row = this.get(id)
      if (row === undefined) return undefined
      const now = Date.now()
      await mutate((draft) => {
        const target = draft.memories.find((entry) => entry.id === row.id)
        if (target !== undefined) {
          target.lastUsedAt = now
        }
      })
      return this.get(id)
    },

    async setStatus(id, status) {
      if (!STATUSES.includes(status)) throw new Error(`未知状态: ${status}`)
      const row = this.get(id)
      if (row === undefined) return undefined
      const now = Date.now()
      return mutate((draft) => {
        const target = draft.memories.find((entry) => entry.id === row.id)
        if (target !== undefined) {
          target.status = status
          target.updatedAt = now
        }
        return target === undefined ? undefined : { ...target }
      })
    },

    /** Ranked keyword search over title (x3), tags (x2) and body (x1). */
    search(query, { limit = 10, kind, includeDeleted = false } = {}) {
      const terms = termsOf(query)
      const rows = load().memories.filter((row) => (includeDeleted || row.status !== 'deleted')
        && (kind === undefined || row.kind === kind))
      if (terms.length === 0) {
        return rows.slice(0, limit).map((row) => ({ row, score: 0, snippet: row.body.slice(0, 200) }))
      }
      const scored = []
      for (const row of rows) {
        const title = row.title.toLowerCase()
        const tags = row.tags.join(' ').toLowerCase()
        const body = row.body.toLowerCase()
        let score = 0
        for (const term of terms) {
          if (title.includes(term)) score += 3
          if (tags.includes(term)) score += 2
          if (body.includes(term)) score += 1
        }
        if (score === 0) continue
        // Prefer records that are actually in force.
        if (active(row)) score += 0.5
        const lower = String(query ?? '').toLowerCase()
        const at = lower === '' ? -1 : body.indexOf(lower)
        const snippet = at < 0
          ? row.body.slice(0, 200)
          : row.body.slice(Math.max(0, at - 60), at + 140)
        scored.push({ row, score, snippet })
      }
      scored.sort((a, b) => b.score - a.score || (b.row.updatedAt - a.row.updatedAt))
      return scored.slice(0, limit)
    },

    /** Compact prompt text: one line per active memory, within a char budget. */
    indexText(budget = 400) {
      const rows = load().memories.filter(active).sort((a, b) => (b.lastUsedAt ?? b.updatedAt) - (a.lastUsedAt ?? a.updatedAt))
      if (rows.length === 0) return ''
      const header = '## 长期记忆（跨会话，仅摘录）\n用 memory 工具 search / recall 取全文。'
      const lines = []
      let used = header.length
      for (const row of rows) {
        const text = String(row.body ?? '').replace(/\s+/g, ' ').trim()
        const summary = text.length <= 70 ? text : `${text.slice(0, 70)}…`
        const line = `- [${row.kind}] ${row.title}${summary === '' ? '' : ` — ${summary}`}`
        if (used + line.length + 1 > budget) break
        lines.push(line)
        used += line.length + 1
      }
      if (lines.length === 0) return ''
      const omitted = rows.length - lines.length
      const tail = omitted > 0 ? `\n（另有 ${omitted} 条未列出）` : ''
      return `${header}\n${lines.join('\n')}${tail}`
    },

    /** Raw view for the (future) settings panel and for debugging. */
    raw() {
      return load()
    },
  }
}
