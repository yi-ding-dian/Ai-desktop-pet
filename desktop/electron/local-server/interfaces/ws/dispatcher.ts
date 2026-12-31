/**
 * 事件路由：type → handler；未注册类型回 NOT_IMPLEMENTED，业务异常回 INTERNAL。
 */
import type { Connection } from './connection'
import { ProtocolError, type ClientMessage } from '../../protocol'

export type Handler = (ctx: Connection, msg: ClientMessage) => Promise<void> | void

export interface HandlerRegistry {
  register(type: string, handler: Handler): void
}

export class Dispatcher implements HandlerRegistry {
  private readonly handlers = new Map<string, Handler>()

  register(type: string, handler: Handler): void {
    if (this.handlers.has(type)) throw new Error(`事件类型重复注册：${type}`)
    this.handlers.set(type, handler)
  }

  has(type: string): boolean {
    return this.handlers.has(type)
  }

  async dispatch(ctx: Connection, msg: ClientMessage): Promise<void> {
    const handler = this.handlers.get(msg.type)
    if (!handler) {
      await ctx.sendError('NOT_IMPLEMENTED', `事件类型 ${msg.type} 尚未实现`, {
        replyTo: msg.envelope.id
      })
      return
    }
    try {
      await handler(ctx, msg)
    } catch (err) {
      if (err instanceof ProtocolError) {
        await ctx.sendError(err.code, err.message, {
          fatal: err.fatal,
          replyTo: msg.envelope.id
        })
        if (err.fatal) ctx.requestClose(1002, 'protocol error')
        return
      }
      console.error(`[local-server] 处理事件 ${msg.type} 时异常：`, (err as Error)?.stack ?? err)
      await ctx.sendError('INTERNAL', '服务端内部错误', { replyTo: msg.envelope.id })
    }
  }
}
