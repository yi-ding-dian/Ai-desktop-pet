/**
 * 会话生命周期管理（对齐 Python 端 application/session.py）：
 * 进程内多轮历史（最近 10 轮）+ 延迟落库（HistoryStore）；重启后按库恢复。
 */
import { randomUUID } from 'node:crypto'
import type { HistoryStore } from './history'

export const HISTORY_MAX_TURNS = 10
export const HISTORY_MAX_MESSAGES = HISTORY_MAX_TURNS * 2

export interface ChatMessageRecord {
  role: string
  content: string
}

export class Session {
  readonly id: string
  readonly createdAt: number
  lastActiveAt: number
  lastExtractedAt: number
  history: ChatMessageRecord[]
  private readonly store: HistoryStore | null

  constructor(options: {
    id: string
    createdAt: number
    lastActiveAt: number
    store?: HistoryStore | null
    history?: ChatMessageRecord[]
    lastExtractedAt?: number
  }) {
    this.id = options.id
    this.createdAt = options.createdAt
    this.lastActiveAt = options.lastActiveAt
    this.store = options.store ?? null
    this.history = (options.history ?? []).slice(-HISTORY_MAX_MESSAGES)
    this.lastExtractedAt = options.lastExtractedAt ?? 0
  }

  touch(): void {
    this.lastActiveAt = Date.now()
  }

  async appendMessage(
    role: string,
    content: string,
    options: { emotion?: string | null; createdAt?: number } = {}
  ): Promise<number | null> {
    this.history.push({ role, content })
    if (this.history.length > HISTORY_MAX_MESSAGES) {
      this.history.splice(0, this.history.length - HISTORY_MAX_MESSAGES)
    }
    this.touch()
    if (this.store) {
      try {
        return await this.store.appendMessage(this.id, role, content, options)
      } catch (err) {
        console.error('[local-server] 消息落库失败：', (err as Error).message)
      }
    }
    return null
  }

  recentMessages(): ChatMessageRecord[] {
    return this.history.slice()
  }

  async hasMessage(role: string, content: string): Promise<boolean> {
    if (this.store) {
      try {
        return await this.store.hasMessage(this.id, role, content)
      } catch (err) {
        console.error('[local-server] 补录去重查库失败：', (err as Error).message)
      }
    }
    return this.history.some((item) => item.role === role && item.content === content)
  }

  async reloadHistory(): Promise<void> {
    if (!this.store) return
    try {
      const rows = await this.store.recentMessages(this.id, HISTORY_MAX_MESSAGES)
      this.history = rows.map((row) => ({ role: row.role, content: row.content }))
    } catch (err) {
      console.error('[local-server] 会话上下文重载失败：', (err as Error).message)
    }
  }

  dropContext(): number {
    const dropped = this.history.length
    this.history = []
    return dropped
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly store: HistoryStore | null = null) {}

  async start(sessionId?: string | null): Promise<Session> {
    if (sessionId) {
      const cached = this.sessions.get(sessionId)
      if (cached) {
        cached.touch()
        return cached
      }
      const restored = await this.restore(sessionId)
      if (restored) {
        this.sessions.set(sessionId, restored)
        return restored
      }
    }
    const sid = sessionId || randomUUID().replace(/-/g, '')
    const now = Date.now()
    const session = new Session({ id: sid, createdAt: now, lastActiveAt: now, store: this.store })
    this.sessions.set(sid, session)
    if (this.store) {
      try {
        await this.store.createSession(sid, now)
      } catch (err) {
        console.error('[local-server] 会话落库失败：', (err as Error).message)
      }
    }
    return session
  }

  get(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId)
  }

  allSessions(): Session[] {
    return Array.from(this.sessions.values())
  }

  remove(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  count(): number {
    return this.sessions.size
  }

  private async restore(sessionId: string): Promise<Session | null> {
    if (!this.store) return null
    if (!(await this.store.sessionExists(sessionId))) return null
    const meta = await this.store.getSession(sessionId)
    const rows = await this.store.recentMessages(sessionId, HISTORY_MAX_MESSAGES)
    const lastAt = await this.store.lastMessageAt(sessionId)
    const history = rows.map((row) => ({ role: row.role, content: row.content }))
    const now = Date.now()
    console.log(`[local-server] 会话恢复 session=${sessionId} 历史 ${history.length} 条`)
    return new Session({
      id: sessionId,
      createdAt: meta ? Number(meta.created_at) : lastAt ?? now,
      lastActiveAt: lastAt ?? now,
      store: this.store,
      history,
      lastExtractedAt: lastAt ?? 0
    })
  }
}
