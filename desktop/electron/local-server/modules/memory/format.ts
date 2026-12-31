/**
 * 记忆上下文注入格式（对齐 Python 端 modules/memory/format.py）。
 */
import type { ProfileItem } from './profile'
import type { Memory } from './store'

export const MEMORY_BLOCK_HEADER =
  '以下是你对用户的记忆。请自然地运用这些信息（称呼、喜好等），' +
  '不要向用户提及“记忆”本身，也不要机械复述。'

export function buildMemoryBlock(
  profileItems: readonly ProfileItem[],
  memories: readonly Memory[]
): string | null {
  if (profileItems.length === 0 && memories.length === 0) return null
  const lines: string[] = [MEMORY_BLOCK_HEADER]
  if (profileItems.length > 0) {
    lines.push('')
    lines.push('[用户画像]')
    for (const item of profileItems) lines.push(`- ${item.key}：${item.value}`)
  }
  if (memories.length > 0) {
    lines.push('')
    lines.push('[长期记忆]')
    for (const memory of memories) lines.push(`- ${memory.text}`)
  }
  return lines.join('\n')
}
