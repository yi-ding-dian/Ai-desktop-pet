/**
 * 文件标签搜索辅助（2026-12-27）：搜索模式、行数条件解析与清洗（移植自 svn-git）。
 * 纯函数，便于离线测试。
 */
import type { LineOperator } from '../../../../electron/ipc/channels'

/** 搜索模式：文件名 / 文件内容 / 行数 */
export type FileSearchMode = 'file' | 'content' | 'line'

export const SEARCH_MODES: {
  key: FileSearchMode
  label: string
  desc: string
  placeholder: string
}[] = [
  { key: 'file', label: '文件', desc: '按文件名查找文件', placeholder: '搜索文件…' },
  { key: 'content', label: '内容', desc: '在文件内容里查找关键词', placeholder: '搜索内容…' },
  { key: 'line', label: '行数', desc: '按行数筛选（≥ / > / <）', placeholder: '输入行数，如 1000' }
]

export function searchModeLabel(mode: FileSearchMode): string {
  return SEARCH_MODES.find((item) => item.key === mode)?.label ?? '文件'
}

export function searchModePlaceholder(mode: FileSearchMode): string {
  return SEARCH_MODES.find((item) => item.key === mode)?.placeholder ?? '搜索文件…'
}

export interface LineCondition {
  operator: LineOperator
  value: number
}

/**
 * 行数输入清洗：只留开头的 < / > 和数字，其余字符丢弃；>= / <= 归一为 ≥ / <。
 * 全角数字与 ＜ ＞ 先归一成半角；最多 9 位（行数阈值没有超过十亿的实用场景）。
 */
export function sanitizeLineQuery(raw: string): string {
  const normalized = raw
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/＜/g, '<')
    .replace(/＞/g, '>')
    .replace(/\s+/g, '')
    .replace(/>=/g, '')
    .replace(/<=/g, '<')
    .replace(/=/g, '')
  const filtered = normalized.replace(/[^\d<>]/g, '')
  const operator = filtered.startsWith('<') || filtered.startsWith('>') ? filtered[0] : ''
  return operator + filtered.replace(/[^\d]/g, '').slice(0, 9)
}

/** 解析行数条件：无符号 = ≥；> = 严格大于；< = 严格小于。空/只有符号/0/非法返回 null */
export function parseLineCondition(raw: string): LineCondition | null {
  const match = /^([<>])?(\d+)$/.exec(raw.trim())
  if (!match) return null
  const value = Number(match[2])
  if (!Number.isSafeInteger(value) || value < 1) return null
  return { operator: match[1] === '>' ? 'gt' : match[1] === '<' ? 'lt' : 'gte', value }
}

/** 条件文案：≥ 1,000 行 / > 1,000 行 / < 100 行 */
export function lineConditionText(condition: LineCondition): string {
  const n = condition.value.toLocaleString('en-US')
  if (condition.operator === 'gt') return `> ${n} 行`
  if (condition.operator === 'lt') return `< ${n} 行`
  return `≥ ${n} 行`
}

/** 文件行数文案：1,234 行 */
export function formatLineCount(lines: number): string {
  return `${lines.toLocaleString('en-US')} 行`
}

/** 行数模式输入提示 */
export const LINE_INPUT_HINT = '输入行数，如 1000；不输入符号表示 ≥，可用 > 或 <'
