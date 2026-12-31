/**
 * 提醒列表占位处理器（阶段 2a：返回空快照，避免渲染层报 NOT_IMPLEMENTED 错误气泡；
 * 真实 reminders 存储与服务在阶段 3 接入替换）。
 */
import type { HandlerRegistry } from '../dispatcher'

function emptyUnread(): Record<string, unknown> {
  return { items: [], unread_count: 0, pending: [], pending_count: 0 }
}

function todayLocal(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function emptyHistory(date: string): Record<string, unknown> {
  return { date, items: [], read_count: 0, unread_count: 0, pending_count: 0 }
}

export function registerReminderHandlers(registry: HandlerRegistry): void {
  registry.register('get_reminders', async (ctx, msg) => {
    await ctx.sendEvent('reminders', emptyUnread(), { replyTo: msg.envelope.id })
  })
  registry.register('ack_reminders', async (ctx, msg) => {
    await ctx.sendEvent('reminders', emptyUnread(), { replyTo: msg.envelope.id })
  })
  registry.register('get_reminder_history', async (ctx, msg) => {
    const date =
      typeof msg.data.date === 'string' && msg.data.date.trim()
        ? msg.data.date.trim()
        : todayLocal()
    await ctx.sendEvent('reminder_history', emptyHistory(date), { replyTo: msg.envelope.id })
  })
  registry.register('delete_reminder_item', async (ctx, msg) => {
    await ctx.sendEvent('reminders', emptyUnread(), { replyTo: msg.envelope.id })
    await ctx.sendEvent('reminder_history', emptyHistory(todayLocal()), {
      replyTo: msg.envelope.id
    })
  })
}
