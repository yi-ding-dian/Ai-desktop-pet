/**
 * 记忆本用例编排（对齐 Python 端 application/memory_book_service.py）：
 * 保存/列表/改名/删记录 + 打开/运行/删路径前置解析 + 遗忘名单联动长期记忆 + 注入/设置页快照。
 */
import type { MemoryStore } from '../memory/store'
import { buildMemoryBookBlock } from './format'
import { KINDS, ItemNotFound, MemoryBookError, NameConflict, MemoryBookStore, itemKindLabel, normalizeName, resolveKind } from './store'
import { normalizePath } from './paths'
import { prepareDeletePath, prepareOpen, prepareRunProgram } from './prepare'
import {
  coerceItems,
  coerceNames,
  kindLabelOf,
  nameMentioned,
  notFoundMessage,
  pathDeleteIntent,
  stringArg
} from './resolver'

export const MAX_BATCH = 10
export const MIN_FORGET_TEXT_LEN = 8
const VALUE_PREVIEW = 200

function collapsePreview(value: string): string {
  return value.replace(/\s+/g, ' ').slice(0, VALUE_PREVIEW)
}

export class MemoryBookService {
  private readonly store: MemoryBookStore
  private readonly memories: MemoryStore | null

  constructor(store: MemoryBookStore, memories?: MemoryStore | null) {
    this.store = store
    this.memories = memories ?? null
  }

  async saveFromTool(
    items: unknown,
    options: { allowProgram?: boolean } = {}
  ): Promise<Record<string, unknown>> {
    const allowProgram = options.allowProgram ?? false
    const entries = coerceItems(items)
    if (entries.length === 0) {
      return {
        ok: false,
        code: 'items_save_failed',
        message: '要记住什么？把链接、路径或内容告诉我就行～'
      }
    }
    const saved: string[] = []
    const updated: string[] = []
    const autoNamed: string[] = []
    const failed: string[] = []
    for (const entry of entries.slice(0, MAX_BATCH)) {
      const name = stringArg(entry, 'name')
      const kind = stringArg(entry, 'kind') || null
      const value = stringArg(entry, 'value')
      if (!value) {
        failed.push('（有一项没给内容）')
        continue
      }
      if (!allowProgram && resolveKind(kind) === 'program') {
        failed.push(`${value.slice(0, 40)}：程序条目只能在设置 → 记忆本里手动添加`)
        continue
      }
      let outcome
      try {
        outcome = await this.store.save({ name, kind, value })
      } catch (err) {
        if (err instanceof MemoryBookError || err instanceof Error) {
          failed.push(`${value.slice(0, 40)}：${err.message}`)
          continue
        }
        failed.push(`${value.slice(0, 40)}：保存失败`)
        continue
      }
      if (outcome.old_value && outcome.old_value !== outcome.item.value) {
        await this.forgetValue(outcome.old_value, outcome.item.kind)
      }
      await this.store.clearForgotten(outcome.item.value)
      const label = `${outcome.item.name}（${itemKindLabel(outcome.item)}）`
      if (outcome.updated) updated.push(label)
      else saved.push(label)
      if (outcome.auto_name && outcome.created) autoNamed.push(outcome.item.name)
    }
    const parts: string[] = []
    if (saved.length > 0) parts.push('记好啦：' + saved.join('、'))
    if (updated.length > 0) parts.push('已更新：' + updated.join('、'))
    if (autoNamed.length > 0) {
      parts.push(
        `（没给名字，我先按这些名字记的：${autoNamed.join('、')}；想改名跟我说）`
      )
    }
    if (failed.length > 0) parts.push('没记成：' + failed.join('；'))
    if (parts.length === 0) parts.push('没记成，再说一次好吗？')
    const ok = saved.length > 0 || updated.length > 0
    return {
      ok,
      code: ok ? 'items_saved' : 'items_save_failed',
      message: parts.join('\n')
    }
  }

  async listFromTool(kind?: string | null, limit = 50): Promise<Record<string, unknown>> {
    const validKind = kind && (KINDS as readonly string[]).includes(kind) ? kind : null
    let count = Number.isFinite(limit) ? Math.trunc(limit) : 50
    count = Math.max(1, Math.min(100, count))
    const allItems = await this.store.listAll(validKind)
    const items = allItems.slice(0, count)
    if (items.length === 0) {
      const scope = validKind ? `（${kindLabelOf(validKind)}）` : ''
      const total = await this.store.count()
      return {
        ok: true,
        code: 'items_listed',
        message:
          total === 0
            ? `记忆本里还没有${scope}条目。跟小兔说“记住……”就会记在这里。`
            : `记忆本里没有${scope}条目。`
      }
    }
    const total = await this.store.count()
    const lines = [
      `记忆本里共有 ${total} 条` +
        (validKind ? `，当前显示 ${items.length} 条${kindLabelOf(validKind)}` : '') +
        '：'
    ]
    items.forEach((item, index) => {
      let status = ''
      if (item.kind === 'path' && !this.store.pathOk(item)) status = '  ⚠ 路径不存在'
      else if (item.kind === 'program' && !this.store.pathOk(item)) {
        status = '  ⚠ 程序不存在或不可执行'
      }
      lines.push(`${index + 1}. ${item.name}（${itemKindLabel(item)}）${status}`)
      lines.push(`   ${collapsePreview(item.value)}`)
    })
    const remaining = allItems.length - items.length
    if (remaining > 0) lines.push(`……还有 ${remaining} 条，可以在设置 → 记忆本里查看。`)
    return { ok: true, code: 'items_listed', message: lines.join('\n') }
  }

  async renameFromTool(oldName: string, newName: string): Promise<Record<string, unknown>> {
    const oldClean = normalizeName(oldName)
    const newClean = normalizeName(newName)
    if (!oldClean || !newClean) {
      return {
        ok: false,
        code: 'item_rename_failed',
        message: '要改哪一条？改成什么名字？'
      }
    }
    try {
      const item = await this.store.rename(oldClean, newClean)
      return {
        ok: true,
        code: 'item_renamed',
        message: `好，『${oldClean}』改名叫『${item.name}』啦`
      }
    } catch (err) {
      if (err instanceof ItemNotFound) {
        return {
          ok: false,
          code: 'item_not_found',
          message: await notFoundMessage(this.store, oldClean)
        }
      }
      if (err instanceof NameConflict) {
        return { ok: false, code: 'item_name_conflict', message: err.message }
      }
      return { ok: false, code: 'item_rename_failed', message: (err as Error).message }
    }
  }

  async deleteFromTool(
    names: unknown,
    userText = '',
    options: { trust?: boolean } = {}
  ): Promise<Record<string, unknown>> {
    const trust = options.trust ?? false
    const entries = coerceNames(names)
    if (entries.length === 0) {
      return {
        ok: false,
        code: 'item_delete_failed',
        message: '要忘掉哪一条？把名字告诉我就行。'
      }
    }
    const deleted: string[] = []
    const failed: string[] = []
    for (const name of entries.slice(0, MAX_BATCH)) {
      const item = await this.store.findByName(name)
      if (!item) {
        failed.push(await notFoundMessage(this.store, name))
        continue
      }
      if (!trust && !nameMentioned(item.name, userText)) {
        failed.push(`『${item.name}』：请明确点名要删哪一条`)
        continue
      }
      if (!trust && item.kind === 'path') {
        const intent = pathDeleteIntent(userText)
        if (intent === 'file') {
          failed.push(
            `『${item.name}』是本机路径。如果要把磁盘上的文件/文件夹也删掉，` +
              '请用删除文件（我会先弹确认）；如果只删记忆本记录，请说“从记忆本删掉”。'
          )
          continue
        }
        if (intent === 'both' || intent === 'ambiguous') {
          failed.push(
            `『${item.name}』是本机路径。你是想只删记忆本记录，` +
              `还是连 ${item.value} 这个文件/文件夹一起删？`
          )
          continue
        }
      }
      await this.store.delete(item.name)
      await this.forgetValue(item.value, item.kind)
      deleted.push(item.name)
    }
    const parts: string[] = []
    if (deleted.length > 0) parts.push('已经从记忆本删掉：' + deleted.join('、'))
    if (failed.length > 0) parts.push('没删成：' + failed.join('；'))
    return {
      ok: deleted.length > 0,
      code: deleted.length > 0 ? 'items_deleted' : 'item_delete_failed',
      message: parts.length > 0 ? parts.join('\n') : '没有要删的条目。'
    }
  }

  async prepareOpen(args: Record<string, unknown>, userText: string): Promise<Record<string, unknown>> {
    return prepareOpen(this.store, args, userText)
  }

  async prepareRunProgram(
    args: Record<string, unknown>,
    userText: string
  ): Promise<Record<string, unknown>> {
    return prepareRunProgram(this.store, args, userText)
  }

  async prepareDeletePath(
    args: Record<string, unknown>,
    userText: string
  ): Promise<Record<string, unknown>> {
    return prepareDeletePath(this.store, args, userText)
  }

  async forgetByPath(rawPath: string): Promise<Record<string, unknown>> {
    let target: string | null = null
    try {
      target = normalizePath(rawPath)
    } catch {
      target = null
    }
    const removed: string[] = []
    const items = await this.store.findPathItems(target ?? rawPath)
    for (const item of items) {
      await this.store.delete(item.name)
      await this.forgetValue(item.value, item.kind)
      removed.push(item.name)
    }
    await this.forgetValue(target ?? rawPath, 'path')
    console.log(
      `[local-server] 真实文件已删除：${target ?? rawPath}（同时移除 ${removed.length} 条记忆本记录）`
    )
    return {
      ok: true,
      code: 'file_forgotten',
      message: removed.length > 0 ? '已经从记忆本移除对应记录。' : ''
    }
  }

  async buildPromptBlock(): Promise<string | null> {
    return buildMemoryBookBlock(await this.store.listAll())
  }

  async count(): Promise<number> {
    return this.store.count()
  }

  async snapshot(kind?: string | null): Promise<Record<string, unknown>> {
    const validKind = kind && (KINDS as readonly string[]).includes(kind) ? kind : null
    const items = await this.store.listAll(validKind)
    return {
      count: await this.store.count(),
      items: items.map((item) => ({
        id: item.id,
        name: item.name,
        kind: item.kind,
        value: item.value,
        is_dir: item.is_dir,
        created_at: item.created_at,
        updated_at: item.updated_at,
        path_exists: this.store.pathOk(item)
      }))
    }
  }

  async isForgotten(text: string): Promise<boolean> {
    return this.store.isForgottenText(text)
  }

  private async forgetValue(value: string, kind: string): Promise<void> {
    const cleaned = String(value ?? '').trim()
    if (!cleaned) return
    if (kind === 'text' && cleaned.length < MIN_FORGET_TEXT_LEN) return
    await this.store.addForgotten(cleaned)
    if (!this.memories) return
    try {
      const deleted = await this.memories.deleteContaining(cleaned)
      if (deleted > 0) {
        console.log(`[local-server] 记忆清理：${deleted} 条含已遗忘值的记忆已删除`)
      }
    } catch (err) {
      console.error('[local-server] 清理长期记忆失败（不影响记忆本操作）：', (err as Error).message)
    }
  }
}
