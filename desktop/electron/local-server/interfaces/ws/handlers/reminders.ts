/**
 * 提醒列表与时钟视图处理器（阶段 3：接真实 ReminderService）。
 */
import type { HandlerRegistry } from '../dispatcher'
import type { ReminderService } from '../../../modules/reminders/service'

export function registerReminderHandlers(
  registry: HandlerRegistry,
  reminders: ReminderService
): void {
  registry.register('get_reminders', async (ctx, msg) => {
    const limit = Number.isFinite(Number(msg.data.limit)) ? Number(msg.data.limit) : 50
    await ctx.sendEvent('reminders', await reminders.listUnread(limit), {
      replyTo: msg.envelope.id
    })
  })
  registry.register('ack_reminders', async (ctx, msg) => {
    const rawIds = msg.data.ids
    const ids = Array.isArray(rawIds)
      ? rawIds.filter((item): item is string => typeof item === 'string')
      : []
    const all = Boolean(msg.data.all)
    await ctx.sendEvent('reminders', await reminders.acknowledge(ids, all), {
      replyTo: msg.envelope.id
    })
  })
  registry.register('get_reminder_history', async (ctx, msg) => {
    const date = typeof msg.data.date === 'string' ? msg.data.date : null
    const limit = Number.isFinite(Number(msg.data.limit)) ? Number(msg.data.limit) : 200
    await ctx.sendEvent('reminder_history', await reminders.listHistory(date, limit), {
      replyTo: msg.envelope.id
    })
  })
  registry.register('delete_reminder_item', async (ctx, msg) => {
    const id = String(msg.data.id ?? '')
    if (id) {
      const result = await reminders.deleteItem(id)
      if (!result.ok) console.log(`[local-server] 删除提醒项未命中：id=${id}`)
    }
    await ctx.sendEvent('reminders', await reminders.listUnread(100), {
      replyTo: msg.envelope.id
    })
    await ctx.sendEvent('reminder_history', await reminders.listHistory(null), {
      replyTo: msg.envelope.id
    })
  })
}
