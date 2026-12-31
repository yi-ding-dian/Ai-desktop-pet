/**
 * 记忆后台服务（对齐 Python 端 application/memory_service.py）：
 * 会话空闲超过阈值且自上次提取后有新消息时触发提取；后台循环吞掉非取消失败。
 */
import type { LLMProvider, ChatMessage } from '../chat/types'
import type { Session, SessionManager } from '../chat/session'
import type { HistoryStore } from '../chat/history'
import type { ProfileStore } from './profile'
import { MemoryStore } from './store'
import {
  MemoryExtractor,
  TRANSCRIPT_MAX_MESSAGES,
  type ExtractionResult,
  type MessageLike
} from './extractor'
import { loadMemoryExtractPrompt } from '../llm/prompts'

const COMPLETE_TEMPERATURE = 0.2
const COMPLETE_MAX_TOKENS = 1024

export async function completeViaProvider(provider: LLMProvider, prompt: string): Promise<string> {
  const parts: string[] = []
  const messages: ChatMessage[] = [{ role: 'user', content: prompt }]
  for await (const chunk of provider.streamChat(messages, {
    temperature: COMPLETE_TEMPERATURE,
    max_tokens: COMPLETE_MAX_TOKENS
  })) {
    if (chunk.text) parts.push(chunk.text)
  }
  return parts.join('')
}

export interface MemoryServiceOptions {
  providerFactory: () => LLMProvider
  store: MemoryStore
  profileStore: ProfileStore
  sessions: SessionManager
  history?: HistoryStore
  idleSeconds?: number
  checkIntervalSeconds?: number
  prompt?: string
  isForgotten?: (text: string) => boolean | Promise<boolean>
}

export class MemoryService {
  private readonly sessions: SessionManager
  private readonly history?: HistoryStore
  private idleSeconds: number
  private checkInterval: number
  private readonly extractor: MemoryExtractor
  private running = false
  private loopPromise: Promise<void> | null = null
  private wakeSleep: (() => void) | null = null
  private checkTimer: NodeJS.Timeout | null = null

  constructor(options: MemoryServiceOptions) {
    this.sessions = options.sessions
    this.history = options.history
    this.idleSeconds = Math.max(1, options.idleSeconds ?? 300)
    this.checkInterval = Math.max(0.5, options.checkIntervalSeconds ?? 15)
    this.extractor = new MemoryExtractor({
      store: options.store,
      profileStore: options.profileStore,
      complete: (prompt) => completeViaProvider(options.providerFactory(), prompt),
      prompt: options.prompt ?? loadMemoryExtractPrompt(),
      isForgotten: options.isForgotten
    })
  }

  start(): void {
    if (this.running) return
    this.running = true
    console.log(
      `[local-server] 记忆提取服务启动：空闲阈值 ${this.idleSeconds}s，扫描周期 ${this.checkInterval}s`
    )
    this.loopPromise = this.loop()
  }

  async stop(): Promise<void> {
    this.running = false
    if (this.checkTimer) {
      clearTimeout(this.checkTimer)
      this.checkTimer = null
    }
    this.wakeSleep?.()
    const loop = this.loopPromise
    this.loopPromise = null
    if (loop) await loop.catch(() => undefined)
  }

  async updateConfig(config: { enabled: boolean; idle_seconds: number; check_interval_seconds: number }): Promise<void> {
    this.idleSeconds = Math.max(1, config.idle_seconds)
    this.checkInterval = Math.max(0.5, config.check_interval_seconds)
    if (config.enabled) {
      this.start()
      return
    }
    await this.stop()
    console.log('[local-server] 记忆提取服务配置更新：已停用（enabled=false）')
  }

  private async loop(): Promise<void> {
    while (this.running) {
      await this.sleep(this.checkInterval * 1000)
      if (!this.running) break
      try {
        await this.extractIdle()
      } catch (err) {
        console.error('[local-server] 记忆提取扫描异常（已跳过本轮）：', (err as Error).message)
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.checkTimer = null
        this.wakeSleep = null
        resolve()
      }, ms)
      this.checkTimer = timer
      this.wakeSleep = () => {
        clearTimeout(timer)
        this.checkTimer = null
        this.wakeSleep = null
        resolve()
      }
    })
  }

  async extractIdle(): Promise<Array<[string, ExtractionResult]>> {
    const now = Date.now()
    const results: Array<[string, ExtractionResult]> = []
    for (const session of this.sessions.allSessions()) {
      if (!this.isIdle(session, now)) continue
      results.push([session.id, await this.extractNow(session)])
    }
    return results
  }

  private isIdle(session: Session, now: number): boolean {
    const idleMs = this.idleSeconds * 1000
    return now - session.lastActiveAt >= idleMs && session.lastActiveAt > session.lastExtractedAt
  }

  async extractNow(session: Session): Promise<ExtractionResult> {
    const snapshot = session.lastActiveAt
    const messages = await this.loadMessages(session)
    if (messages.length === 0) {
      session.lastExtractedAt = Math.max(session.lastExtractedAt, snapshot)
      return { ok: true, added: [], duplicates: 0, forgotten: 0, profile_keys: [], note: '无对话消息，跳过' }
    }
    console.log(`[local-server] 触发记忆提取 session=${session.id} 消息数=${messages.length}`)
    const result = await this.extractor.extract(messages)
    session.lastExtractedAt = Math.max(session.lastExtractedAt, snapshot)
    if (!result.ok) {
      console.warn(`[local-server] 记忆提取未成功 session=${session.id}（${result.note}）`)
    }
    return result
  }

  private async loadMessages(session: Session): Promise<MessageLike[]> {
    if (this.history) {
      const rows = await this.history.recentMessages(session.id, TRANSCRIPT_MAX_MESSAGES)
      return rows.map((row) => ({ role: row.role, content: row.content }))
    }
    return session.recentMessages()
  }
}
