/**
 * 记忆本 system 注入格式（对齐 Python 端 modules/memory_book/format.py）：
 * 只注入名字 + 类型；链接 URL 与本机路径不注入（text 类型例外，值截断到 120 字）。
 */
import type { SavedItem } from './store'

export const MAX_INJECT_ITEMS = 50
export const MAX_INJECT_CHARS = 2000
export const TEXT_VALUE_PREVIEW = 120

const HEADER =
  '[记忆本] 用户明确让你记住的条目（本地清单）。需要打开时调用 open_item 并传 name；' +
  '条目类型是“程序”时，用户说“运行/打开”就用 run_program 并传这个 name。' +
  '不要改写条目里的值，也不要把链接/路径念错。用户问某个条目的具体地址/内容时调用 list_items。' +
  '不要主动逐条复述清单，除非用户问起。'

export function kindLabel(kind: string, isDir = false): string {
  if (kind === 'link') return '链接'
  if (kind === 'path') return isDir ? '文件夹' : '文件'
  if (kind === 'program') return '程序'
  return '文字'
}

function itemLine(item: SavedItem): string {
  if (item.kind === 'text') {
    const value = item.value.replace(/\s+/g, ' ').slice(0, TEXT_VALUE_PREVIEW)
    return `- ${item.name}（文字）：${value}`
  }
  return `- ${item.name}（${kindLabel(item.kind, item.is_dir)}）`
}

export function buildMemoryBookBlock(
  items: readonly SavedItem[],
  options: { maxItems?: number; maxChars?: number } = {}
): string | null {
  if (items.length === 0) return null
  const maxItems = options.maxItems ?? MAX_INJECT_ITEMS
  const maxChars = options.maxChars ?? MAX_INJECT_CHARS
  const lines: string[] = [HEADER, '']
  let used = 0
  let included = 0
  for (const item of items) {
    const line = itemLine(item)
    if (included >= maxItems || used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
    included += 1
  }
  const remaining = items.length - included
  if (remaining > 0) {
    lines.push(`（还有 ${remaining} 条未列出；按名字打开/查询仍然有效）`)
  }
  return lines.join('\n')
}
