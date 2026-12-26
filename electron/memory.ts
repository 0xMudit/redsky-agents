import * as path from 'node:path'
import { JsonStore } from './lib/persist'
import { newId } from './lib/ids'
import { userDataDir } from './paths'
import type { MemoryRow } from '../shared/types'

export type { MemoryRow }

export interface MemoryStore {
  add: (key: string, value: string, botId?: string) => MemoryRow
  list: (botId?: string) => MemoryRow[]
  search: (query: string, k?: number, botId?: string) => MemoryRow[]
  harvestFromText: (text: string, botId?: string) => MemoryRow[]
  remove: (id: string) => void
  clear: () => void
}

const NOTE_RE = /(?:noted for next time|updated memory(?: for [^:\n]+)?)[:\s]+(.+)/gi

/** Count non-overlapping occurrences of `needle` in `hay` (both already lowercased). */
function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let at = hay.indexOf(needle)
  while (at !== -1) {
    count++
    at = hay.indexOf(needle, at + needle.length)
  }
  return count
}

export function extractMemoryLines(text: string): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = []
  const seen = new Set<string>()
  for (const match of text.matchAll(NOTE_RE)) {
    const value = match[1]?.trim()
    if (!value) continue
    const key = value.slice(0, 48).replace(/[.:]+$/, '')
    const sig = `${key}|${value}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push({ key, value })
  }
  return out
}

function factKey(row: Pick<MemoryRow, 'botId' | 'sourceTaskId' | 'key' | 'value'>): string {
  return JSON.stringify([row.botId, row.sourceTaskId, row.key, row.value])
}

function consolidateFacts(rows: MemoryRow[]): MemoryRow[] {
  if (!Array.isArray(rows)) return rows
  // Match list()'s recency order, including the later insertion on a timestamp tie.
  const newest = new Map<string, MemoryRow>()
  for (const row of rows) {
    // Never rewrite a file of incomplete records as if their missing facts were equal.
    if (typeof row?.key !== 'string' || typeof row.value !== 'string' || !Number.isFinite(row.updatedAt)) return rows
    const sig = factKey(row)
    const prior = newest.get(sig)
    if (!prior || prior.updatedAt <= row.updatedAt) newest.set(sig, row)
  }
  return newest.size === rows.length ? rows : rows.filter((row) => newest.get(factKey(row)) === row)
}

export function createMemoryStore(): MemoryStore {
  const db = new JsonStore<MemoryRow[]>(path.join(userDataDir(), 'memory.json'), [])
  const saved = db.read()
  let rows = consolidateFacts(saved)
  const persist = () => db.write(rows)
  if (rows !== saved) persist()

  const save = (key: string, value: string, botId?: string, existing?: MemoryRow): MemoryRow => {
    const now = Date.now()
    const row: MemoryRow = {
      id: existing?.id ?? newId('mem'),
      key,
      value,
      botId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (existing) rows.splice(rows.indexOf(existing), 1)
    rows.push(row)
    persist()
    return row
  }

  return {
    add(key, value, botId) {
      const matches = rows.filter((row) => row.botId === botId && row.sourceTaskId === undefined && row.key === key)
      return save(key, value, botId, matches.find((row) => row.value === value) ?? matches.at(-1))
    },
    list: (botId) =>
      rows
        .map((row, index) => ({ row, index }))
        .filter((x) => !botId || !x.row.botId || x.row.botId === botId)
        .sort((a, b) => b.row.updatedAt - a.row.updatedAt || b.index - a.index)
        .map((x) => x.row),
    search(query, k = 5, botId) {
      const pool = this.list(botId)
      const q = query.toLowerCase().split(/\s+/).filter(Boolean)
      if (!q.length) return pool.slice(0, k)
      return pool
        .map((r) => {
          const hay = `${r.key}\n${r.value}`.toLowerCase()
          // Rank by how often the query words actually appear, so a row that
          // mentions a term four times outranks one that mentions it once.
          const hits = q.reduce((n, w) => n + countOccurrences(hay, w), 0)
          return { r, hits }
        })
        .filter((x) => x.hits > 0)
        .sort((a, b) => b.hits - a.hits)
        .slice(0, k)
        .map((x) => x.r)
    },
    harvestFromText(text, botId) {
      const lines = extractMemoryLines(text)
      if (!lines.length) return []
      // Generated keys are only 48 characters long. Distinct facts can share
      // that prefix. The caller publishes each returned row to the shared layer.
      const known = new Set(rows.map(factKey))
      return lines
        .filter((line) => !known.has(factKey({ ...line, botId })))
        .map((line) => save(line.key, line.value, botId))
    },
    remove(id) {
      rows = rows.filter((r) => r.id !== id)
      persist()
    },
    clear() {
      rows = []
      persist()
    },
  }
}
