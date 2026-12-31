/**
 * 一条 WS 连接的运行时上下文（对齐 Python 端 ConnectionContext / SessionReplySink 的 2b 能力）：
 * 回复任务生命周期（AbortController 打断）、按会话包装的出站端口（带 session_id 与前台门控）。
 */
import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { makeEnvelope, serializeEnvelope, type ClientRole } from '../../protocol'
import type { ReplySink } from '../../modules/chat/types'
import type { VoiceOut } from '../../modules/voice/voice-out'

interface ReplyTask {
  controller: AbortController
  promise: Promise<void>
}

export class Connection {
  readonly id: string
  authed = false
  clientRole: ClientRole = 'pet'
  sessionId: string | null = null
  foregroundSessionId: string | null = null
  closeRequest: { code: number; reason: string } | null = null
  voice: VoiceOut | null = null
  private queue: Promise<void> = Promise.resolve()
  private replyTasks = new Map<string, ReplyTask>()

  constructor(private readonly ws: WebSocket) {
    this.id = `c_${randomUUID().replace(/-/g, '').slice(0, 8)}`
  }

  isClosed(): boolean {
    return this.ws.readyState !== 1
  }

  enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err) => {
      console.error(`[local-server] 连接 ${this.id} 消息处理异常：`, (err as Error)?.message ?? err)
    })
  }

  async sendEvent(
    type: string,
    data: unknown = {},
    options: { replyTo?: string | null } = {}
  ): Promise<void> {
    const raw = serializeEnvelope(makeEnvelope(type, data, options.replyTo ?? null))
    await new Promise<void>((resolve) => {
      try {
        if (this.ws.readyState === 1) {
          this.ws.send(raw, () => resolve())
        } else {
          resolve()
        }
      } catch {
        resolve()
      }
    })
  }

  async sendError(
    code: string,
    message: string,
    options: { fatal?: boolean; replyTo?: string | null } = {}
  ): Promise<void> {
    const payload: Record<string, unknown> = { code, message }
    if (options.fatal) payload.fatal = true
    await this.sendEvent('error', payload, { replyTo: options.replyTo ?? null })
  }

  async sendBinary(frame: Buffer): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        if (this.ws.readyState === 1) {
          this.ws.send(frame, { binary: true }, () => resolve())
        } else {
          resolve()
        }
      } catch {
        resolve()
      }
    })
  }

  requestClose(code: number, reason = ''): void {
    this.closeRequest = { code, reason }
  }

  /** 启动某会话的回复任务；同一会话上一轮仍在跑时先取消它（不影响其它会话）。 */
  async spawnReply(
    sessionId: string,
    task: (signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    await this.cancelReply(sessionId)
    const controller = new AbortController()
    const promise = (async () => {
      try {
        await task(controller.signal)
      } catch (err) {
        if (controller.signal.aborted) return
        console.error(
          `[local-server] 对话流水线执行异常（session=${sessionId}）：`,
          (err as Error)?.stack ?? err
        )
        await this.sendError('INTERNAL', '对话处理失败')
      }
    })()
    this.replyTasks.set(sessionId, { controller, promise })
    void promise.then(() => {
      const current = this.replyTasks.get(sessionId)
      if (current?.promise === promise) this.replyTasks.delete(sessionId)
    })
  }

  isReplying(sessionId?: string): boolean {
    if (sessionId !== undefined) {
      return this.replyTasks.has(sessionId)
    }
    return this.replyTasks.size > 0
  }

  /** 取消指定会话（缺省全部）的回复并等待收尾；返回是否确有任务被取消。 */
  async cancelReply(sessionId?: string): Promise<boolean> {
    let entries: Array<[string, ReplyTask]>
    if (sessionId !== undefined) {
      const entry = this.replyTasks.get(sessionId)
      this.replyTasks.delete(sessionId)
      entries = entry ? [[sessionId, entry]] : []
    } else {
      entries = Array.from(this.replyTasks.entries())
      this.replyTasks.clear()
    }
    let cancelled = false
    for (const [, entry] of entries) {
      cancelled = true
      entry.controller.abort()
      try {
        await entry.promise
      } catch {
        /* guard 已兜底 */
      }
    }
    return cancelled
  }

  async shutdown(): Promise<void> {
    await this.cancelReply()
  }

  sessionSink(sessionId: string): SessionReplySink {
    return new SessionReplySink(this, sessionId)
  }

  close(code?: number, reason?: string): void {
    try {
      this.ws.close(code, reason)
    } catch {
      /* 已关闭 */
    }
  }
}

/**
 * 按会话包装的出站端口：事件带 session_id；非前台会话不驱动宠物语音/表情/工具调用。
 */
export class SessionReplySink implements ReplySink {
  private readonly ctx: Connection
  private readonly sid: string

  constructor(ctx: Connection, sessionId: string) {
    this.ctx = ctx
    this.sid = sessionId
  }

  private foreground(): boolean {
    const focus = this.ctx.foregroundSessionId
    return focus === null || focus === this.sid
  }

  async state(state: string): Promise<void> {
    if (this.foreground()) {
      await this.ctx.sendEvent('state', { state, session_id: this.sid })
    }
  }

  async replyStart(messageId: string): Promise<void> {
    await this.ctx.sendEvent('reply_start', { message_id: messageId, session_id: this.sid })
  }

  async messageSaved(clientId: string, dbId: number, role: string): Promise<void> {
    await this.ctx.sendEvent('message_saved', {
      client_id: clientId,
      db_id: dbId,
      role,
      session_id: this.sid
    })
  }

  async reasoning(messageId: string, text: string): Promise<void> {
    await this.ctx.sendEvent('reasoning', {
      message_id: messageId,
      text,
      session_id: this.sid
    })
  }

  async token(messageId: string, text: string): Promise<void> {
    await this.ctx.sendEvent('token', { message_id: messageId, text, session_id: this.sid })
  }

  async sentence(messageId: string, index: number, text: string): Promise<void> {
    if (!this.foreground()) return
    await this.ctx.sendEvent('sentence', {
      message_id: messageId,
      index,
      text,
      session_id: this.sid
    })
  }

  async emotion(messageId: string, emotion: string, intensity: number): Promise<void> {
    if (!this.foreground()) return
    await this.ctx.sendEvent('emotion', {
      message_id: messageId,
      emotion,
      intensity,
      session_id: this.sid
    })
  }

  async replyEnd(
    messageId: string,
    fullText: string,
    options: { interrupted?: boolean; stats?: Record<string, unknown> | null } = {}
  ): Promise<void> {
    const data: Record<string, unknown> = {
      message_id: messageId,
      full_text: fullText,
      session_id: this.sid
    }
    if (options.interrupted) data.interrupted = true
    if (options.stats) data.stats = options.stats
    await this.ctx.sendEvent('reply_end', data)
  }

  async toolStep(messageId: string, step: Record<string, unknown>): Promise<void> {
    await this.ctx.sendEvent('tool_step', {
      message_id: messageId,
      ...step,
      session_id: this.sid
    })
  }

  async toolCall(toolId: string, name: string, args: Record<string, unknown>): Promise<void> {
    if (!this.foreground()) return
    await this.ctx.sendEvent('tool_call', {
      id: toolId,
      name,
      args,
      session_id: this.sid
    })
  }

  async notice(code: string, message: string, level = 'info'): Promise<void> {
    await this.ctx.sendEvent('notice', {
      code,
      message,
      level,
      session_id: this.sid
    })
  }

  async sources(messageId: string, items: Array<Record<string, unknown>>): Promise<void> {
    await this.ctx.sendEvent('sources', {
      message_id: messageId,
      items,
      session_id: this.sid
    })
  }

  async error(code: string, message: string): Promise<void> {
    await this.ctx.sendEvent('error', {
      code: String(code),
      message,
      session_id: this.sid
    })
  }

  async sendBinary(frame: Buffer): Promise<void> {
    if (!this.foreground()) return
    await this.ctx.sendBinary(frame)
  }
}
