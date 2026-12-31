/**
 * 长期记忆存储与召回（对齐 Python 端 modules/memory/store.py）：memories 表中的 CRUD + 规则召回。
 * 降级方案：记忆 ≤50 条全量返回；超过则关键词命中 + importance + 时间衰减打分取 top-K。
 */
import type { LocalDatabase } from '../../shared/db'

export const KIND_VALUES = ['fact', 'preference', 'event'] as const
export const FULL_RECALL_LIMIT = 50
export const RECALL_TOP_K = 8
const W_KEYWORD = 2.0
const W_IMPORTANCE = 1.0
const W_RECENCY = 0.5
const RECENCY_HALF_LIFE_DAYS = 30.0
export const SIMILARITY_THRESHOLD = 0.65
export const MAX_MEMORY_TEXT_LEN = 200

export interface Memory {
  id: number
  text: string
  kind: string
  importance: number
  created_at: number
  last_used_at: number | null
}

interface MemoryRow {
  id: number
  text: string
  kind: string
  importance: number
  created_at: number
  last_used_at: number | null
}

function rowToMemory(row: MemoryRow): Memory {
  return {
    id: Number(row.id),
    text: String(row.text),
    kind: String(row.kind),
    importance: Number(row.importance),
    created_at: Number(row.created_at),
    last_used_at: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at)
  }
}

export function extractKeywords(text: string): Set<string> {
  const keywords = new Set<string>()
  const tokens = (text || '').match(/[A-Za-z0-9_]+|[一-鿿]+/g) ?? []
  for (const token of tokens) {
    if (/^[\x00-\x7f]+$/.test(token)) {
      keywords.add(token.toLowerCase())
      continue
    }
    if (token.length === 1) {
      keywords.add(token)
    } else {
      for (let i = 0; i < token.length - 1; i += 1) {
        keywords.add(token.slice(i, i + 2))
      }
    }
  }
  return keywords
}

function bigrams(text: string): Set<string> {
  const compact = (text || '').replace(/\s+/g, '')
  if (!compact) return new Set()
  if (compact.length === 1) return new Set([compact])
  const result = new Set<string>()
  for (let i = 0; i < compact.length - 1; i += 1) result.add(compact.slice(i, i + 2))
  return result
}

export function similarity(a: string, b: string): number {
  if (a === null || a === undefined || b === null || b === undefined) return 0
  if (a === b) return 1
  const ga = bigrams(a)
  const gb = bigrams(b)
  if (ga.size === 0 || gb.size === 0) return 0
  let intersection = 0
  for (const item of ga) if (gb.has(item)) intersection += 1
  return (2 * intersection) / (ga.size + gb.size)
}

export class MemoryStore {
  constructor(private readonly db: LocalDatabase) {}

  async add(
    text: string,
    kind = 'fact',
    importance = 0.5,
    createdAt?: number
  ): Promise<Memory> {
    const clean = (text || '').trim()
    if (!clean) throw new Error('记忆文本不能为空')
    const normalizedKind = (KIND_VALUES as readonly string[]).includes(kind) ? kind : 'fact'
    const value = Math.max(0, Math.min(1, Number(importance)))
    const result = await this.db.run(
      'INSERT INTO memories (text, kind, importance, created_at) VALUES (?, ?, ?, ?)',
      [clean, normalizedKind, value, createdAt ?? Date.now()]
    )
    const memory = await this.get(Number(result.lastID))
    if (!memory) throw new Error('记忆写入失败')
    return memory
  }

  async get(memoryId: number): Promise<Memory | null> {
    const row = await this.db.get<MemoryRow>('SELECT * FROM memories WHERE id = ?', [memoryId])
    return row ? rowToMemory(row) : null
  }

  async listAll(): Promise<Memory[]> {
    const rows = await this.db.all<MemoryRow>('SELECT * FROM memories ORDER BY id ASC')
    return rows.map(rowToMemory)
  }

  async count(): Promise<number> {
    const row = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')
    return Number(row?.n ?? 0)
  }

  async delete(memoryId: number): Promise<boolean> {
    const result = await this.db.run('DELETE FROM memories WHERE id = ?', [memoryId])
    return result.changes > 0
  }

  async deleteContaining(value: string): Promise<number> {
    const needle = (value || '').trim()
    if (!needle) return 0
    const result = await this.db.run(
      'DELETE FROM memories WHERE instr(lower(text), lower(?)) > 0',
      [needle]
    )
    return Math.max(0, result.changes)
  }

  async findSimilar(text: string, threshold = SIMILARITY_THRESHOLD): Promise<Memory | null> {
    let best: Memory | null = null
    let bestScore = threshold
    for (const memory of await this.listAll()) {
      const score = similarity(text, memory.text)
      if (score >= bestScore) {
        bestScore = score
        best = memory
      }
    }
    return best
  }

  async markUsed(ids: number[], usedAt?: number): Promise<void> {
    if (ids.length === 0) return
    const stamp = usedAt ?? Date.now()
    for (const id of ids) {
      await this.db.run('UPDATE memories SET last_used_at = ? WHERE id = ?', [
        stamp,
        Math.trunc(id)
      ])
    }
  }

  async recall(query: string, options: { limit?: number; now?: number } = {}): Promise<Memory[]> {
    const memories = await this.listAll()
    if (memories.length === 0) return []
    const current = options.now ?? Date.now()
    if (memories.length <= FULL_RECALL_LIMIT) {
      return memories.slice().sort((a, b) => {
        if (a.importance !== b.importance) return b.importance - a.importance
        if (a.created_at !== b.created_at) return b.created_at - a.created_at
        return b.id - a.id
      })
    }
    const queryKeywords = extractKeywords(query || '')
    const scored = memories.map((memory) => ({
      score: this.score(memory, queryKeywords, current),
      memory
    }))
    scored.sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score
      if (a.memory.created_at !== b.memory.created_at) {
        return b.memory.created_at - a.memory.created_at
      }
      return b.memory.id - a.memory.id
    })
    const limit = Math.max(1, Math.trunc(options.limit ?? RECALL_TOP_K))
    return scored.slice(0, limit).map((item) => item.memory)
  }

  private score(memory: Memory, queryKeywords: Set<string>, nowMs: number): number {
    let hit = 0
    for (const keyword of extractKeywords(memory.text)) {
      if (queryKeywords.has(keyword)) hit += 1
    }
    const ageDays = Math.max(0, (nowMs - memory.created_at) / 86_400_000)
    const recency = Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS)
    return W_KEYWORD * hit + W_IMPORTANCE * memory.importance + W_RECENCY * recency
  }
}
