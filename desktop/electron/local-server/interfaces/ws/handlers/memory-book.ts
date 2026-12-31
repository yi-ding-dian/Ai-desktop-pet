/**
 * 设置页记忆本与删文件回调处理器（阶段 3：接 MemoryBookService）。
 */
import type { HandlerRegistry } from '../dispatcher'
import { KINDS, type MemoryBookService } from '../../../modules/memory-book'

export function registerMemoryBookHandlers(
  registry: HandlerRegistry,
  memoryBook: MemoryBookService
): void {
  registry.register('memory_book_list', async (ctx, msg) => {
    const kind = typeof msg.data.kind === 'string' && (KINDS as readonly string[]).includes(msg.data.kind)
      ? msg.data.kind
      : null
    await ctx.sendEvent('memory_book_items', await memoryBook.snapshot(kind), {
      replyTo: msg.envelope.id
    })
  })
  registry.register('memory_book_save', async (ctx, msg) => {
    const items = Array.isArray(msg.data.items) ? msg.data.items : []
    const result = await memoryBook.saveFromTool(items, {
      allowProgram: ctx.clientRole === 'settings'
    })
    await ctx.sendEvent('memory_book_result', result, { replyTo: msg.envelope.id })
    if (result.ok) {
      await ctx.sendEvent('memory_book_items', await memoryBook.snapshot(), {
        replyTo: msg.envelope.id
      })
    }
  })
  registry.register('memory_book_rename', async (ctx, msg) => {
    const result = await memoryBook.renameFromTool(
      String(msg.data.old_name ?? ''),
      String(msg.data.new_name ?? '')
    )
    await ctx.sendEvent('memory_book_result', result, { replyTo: msg.envelope.id })
    if (result.ok) {
      await ctx.sendEvent('memory_book_items', await memoryBook.snapshot(), {
        replyTo: msg.envelope.id
      })
    }
  })
  registry.register('memory_book_delete', async (ctx, msg) => {
    const names = Array.isArray(msg.data.names) ? msg.data.names : []
    const result = await memoryBook.deleteFromTool(names, '', { trust: true })
    await ctx.sendEvent('memory_book_result', result, { replyTo: msg.envelope.id })
    if (result.ok) {
      await ctx.sendEvent('memory_book_items', await memoryBook.snapshot(), {
        replyTo: msg.envelope.id
      })
    }
  })
  registry.register('memory_book_file_deleted', async (ctx, msg) => {
    const result = await memoryBook.forgetByPath(String(msg.data.path ?? ''))
    await ctx.sendEvent('memory_book_result', result, { replyTo: msg.envelope.id })
    if (result.ok) {
      await ctx.sendEvent('memory_book_items', await memoryBook.snapshot(), {
        replyTo: msg.envelope.id
      })
    }
  })
}
