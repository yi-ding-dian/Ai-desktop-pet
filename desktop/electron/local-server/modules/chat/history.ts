/**
 * 会话历史读写（对齐 Python 端 modules/chat/history.py）：只读写 sessions / messages 两张表。
 * 时间戳统一毫秒。所有操作异步（sqlite3 N-API 回调包装）。
 */
import type { LocalDatabase } from '../../shared/db'

export const MAX_HISTORY_LIMIT = 200
export const MAX_CONVERSATION_LIMIT = 200
export const MAX_TITLE_CHARS = 30
export const PET_SESSION_ID = 'pet-primary'
export const PET_SESSION_TITLE = '宠物会话'

export interface SessionRow {
  id: string
  title: string | null
  created_at: number
  ended_at: number | null
}

export interface MessageRow {
  id: number
  session_id?: string
  role: string
  content: string
  emotion?: string | null
  created_at: number
}

export interface ConversationSummary {
  id: string
  title: string
  created_at: number
  updated_at: number
  message_count: number
  kind: 'pet' | 'chat'
}

export function titleFromText(text: string): string {
  const lines = (text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const content = lines.find((line) => !line.startsWith('📎')) ?? lines[0] ?? ''
  const normalized = content.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return normalized.length <= MAX_TITLE_CHARS
    ? normalized
    : `${normalized.slice(0, MAX_TITLE_CHARS)}…`
}

export class HistoryStore {
  constructor(private readonly db: LocalDatabase) {}

  // ---------- sessions ----------

  async createSession(sessionId: string, createdAt?: number): Promise<void> {
    await this.db.run('INSERT OR IGNORE INTO sessions (id, created_at) VALUES (?, ?)', [
      sessionId,
      createdAt ?? Date.now()
    ])
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    const row = await this.db.get<{ one: number }>(
      'SELECT 1 AS one FROM sessions WHERE id = ? LIMIT 1',
      [sessionId]
    )
    return row !== undefined
  }

  async hasMessage(sessionId: string, role: string, content: string): Promise<boolean> {
    const row = await this.db.get<{ one: number }>(
      'SELECT 1 AS one FROM messages WHERE session_id = ? AND role = ? AND content = ? LIMIT 1',
      [sessionId, role, content]
    )
    return row !== undefined
  }

  async getSession(sessionId: string): Promise<SessionRow | null> {
    const row = await this.db.get<SessionRow>(
      'SELECT id, title, created_at, ended_at FROM sessions WHERE id = ?',
      [sessionId]
    )
    return row ?? null
  }

  async endSession(sessionId: string, endedAt?: number): Promise<void> {
    await this.db.run('UPDATE sessions SET ended_at = ? WHERE id = ?', [
      endedAt ?? Date.now(),
      sessionId
    ])
  }

  async listConversations(limit = 100): Promise<ConversationSummary[]> {
    const clamped = Math.max(1, Math.min(Math.trunc(limit), MAX_CONVERSATION_LIMIT))
    const rows = await this.db.all<{
      id: string
      created_at: number
      title: string
      updated_at: number
      message_count: number
    }>(
      `SELECT s.id AS id,
              s.created_at AS created_at,
              COALESCE(
                NULLIF(s.title, ''),
                (SELECT content FROM messages WHERE session_id = s.id ORDER BY id LIMIT 1),
                '新对话'
              ) AS title,
              MAX(m.created_at) AS updated_at,
              COUNT(m.id) AS message_count
       FROM sessions s
       JOIN messages m ON m.session_id = s.id
       GROUP BY s.id
       ORDER BY updated_at DESC
       LIMIT ?`,
      [clamped]
    )
    const items: ConversationSummary[] = rows.map((row) => ({
      id: String(row.id),
      title: titleFromText(String(row.title || '')) || '新对话',
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      message_count: Number(row.message_count),
      kind: String(row.id) === PET_SESSION_ID ? 'pet' : 'chat'
    }))
    let pet = items.find((item) => item.kind === 'pet') ?? null
    if (!pet) {
      await this.ensurePetSession()
      const meta = (await this.getSession(PET_SESSION_ID)) ?? {}
      const created = Number((meta as { created_at?: number }).created_at ?? Date.now())
      pet = {
        id: PET_SESSION_ID,
        title: PET_SESSION_TITLE,
        created_at: created,
        updated_at: (await this.lastMessageAt(PET_SESSION_ID)) ?? created,
        message_count: await this.messageCount(PET_SESSION_ID),
        kind: 'pet'
      }
    }
    pet.title = PET_SESSION_TITLE
    return [pet, ...items.filter((item) => item.kind !== 'pet')]
  }

  async ensurePetSession(): Promise<void> {
    await this.createSession(PET_SESSION_ID)
    await this.db.run(
      "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')",
      [PET_SESSION_TITLE, PET_SESSION_ID]
    )
  }

  async renameSession(sessionId: string, title: string): Promise<boolean> {
    if (sessionId === PET_SESSION_ID) return false
    const text = titleFromText(title)
    if (!text) return false
    const result = await this.db.run('UPDATE sessions SET title = ? WHERE id = ?', [
      text,
      sessionId
    ])
    return result.changes > 0
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    if (sessionId === PET_SESSION_ID) return false
    await this.db.run('DELETE FROM messages WHERE session_id = ?', [sessionId])
    const result = await this.db.run('DELETE FROM sessions WHERE id = ?', [sessionId])
    return result.changes > 0
  }

  // ---------- messages ----------

  async appendMessage(
    sessionId: string,
    role: string,
    content: string,
    options: { emotion?: string | null; createdAt?: number } = {}
  ): Promise<number> {
    await this.createSession(sessionId)
    const result = await this.db.run(
      'INSERT INTO messages (session_id, role, content, emotion, created_at) VALUES (?, ?, ?, ?, ?)',
      [sessionId, role, content, options.emotion ?? null, options.createdAt ?? Date.now()]
    )
    const lastID = Number(result.lastID)
    if (role === 'user') {
      if (sessionId === PET_SESSION_ID) {
        await this.db.run(
          "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')",
          [PET_SESSION_TITLE, sessionId]
        )
      } else {
        const prior = await this.db.get<{ one: number }>(
          "SELECT 1 AS one FROM messages WHERE session_id = ? AND role = 'user' AND id <> ? LIMIT 1",
          [sessionId, lastID]
        )
        const title = titleFromText(content)
        if (prior === undefined && title) {
          await this.db.run(
            "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')",
            [title, sessionId]
          )
        }
      }
    }
    return lastID
  }

  async deleteMessage(sessionId: string, messageId: number): Promise<boolean> {
    const result = await this.db.run('DELETE FROM messages WHERE id = ? AND session_id = ?', [
      Math.trunc(messageId),
      sessionId
    ])
    return result.changes > 0
  }

  async recentMessages(sessionId: string, limit = 20): Promise<MessageRow[]> {
    const clamped = Math.max(1, Math.min(Math.trunc(limit), MAX_HISTORY_LIMIT))
    const rows = await this.db.all<MessageRow>(
      'SELECT id, session_id, role, content, emotion, created_at FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?',
      [sessionId, clamped]
    )
    return rows.reverse()
  }

  async messageCount(sessionId?: string): Promise<number> {
    if (sessionId === undefined) {
      const row = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM messages')
      return Number(row?.n ?? 0)
    }
    const row = await this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM messages WHERE session_id = ?',
      [sessionId]
    )
    return Number(row?.n ?? 0)
  }

  async lastMessageAt(sessionId: string): Promise<number | null> {
    const row = await this.db.get<{ created_at: number }>(
      'SELECT created_at FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 1',
      [sessionId]
    )
    return row ? Number(row.created_at) : null
  }
}
