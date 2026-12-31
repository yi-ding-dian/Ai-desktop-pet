/**
 * 一条 WS 连接的运行时上下文（对齐 Python 端 ConnectionContext 的最小集合，阶段 2a）。
 *
 * 消息处理按到达顺序串行执行；发送事件构造信封后写出文本帧。
 */
import { randomUUID } from 'node:crypto'
import type { WebSocket } from 'ws'
import { makeEnvelope, serializeEnvelope, type ClientRole } from '../../protocol'

export class Connection {
  readonly id: string
  authed = false
  clientRole: ClientRole = 'pet'
  sessionId: string | null = null
  foregroundSessionId: string | null = null
  closeRequest: { code: number; reason: string } | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly ws: WebSocket) {
    this.id = `c_${randomUUID().replace(/-/g, '').slice(0, 8)}`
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

  requestClose(code: number, reason = ''): void {
    this.closeRequest = { code, reason }
  }

  isReplying(_sessionId?: string): boolean {
    // 阶段 2a 尚未接入对话流水线（2b 补）；此处恒 false
    return false
  }

  close(code?: number, reason?: string): void {
    try {
      this.ws.close(code, reason)
    } catch {
      /* 已关闭 */
    }
  }
}
