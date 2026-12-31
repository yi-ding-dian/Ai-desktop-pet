/**
 * 记忆本输入解析（对齐 Python 端 application/memory_book_resolver.py）：
 * 模型参数宽容解析、名字/路径/URL 是否本轮点名、删除意图判定。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { MemoryBookStore } from './store'

const FILE_INTENT_RE =
  /(文件|文件夹|目录|磁盘|硬盘|本地|回收站|电脑上|连.{0,8}(?:文件|文件夹|目录).{0,4}一起)/
const RECORD_INTENT_RE = /(记录|记忆本|忘掉|别记|不用记|不要记|别存|移除)/

export function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

export function coerceItems(items: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(items)) {
    return items.filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item)
    )
  }
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    return [items as Record<string, unknown>]
  }
  if (typeof items === 'string') return [{ value: items }]
  return []
}

export function coerceNames(names: unknown): string[] {
  let values: unknown[]
  if (typeof names === 'string') values = [names]
  else if (Array.isArray(names)) values = names
  else return []
  const result: string[] = []
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) result.push(value.trim())
  }
  return result
}

export function kindLabelOf(kind?: string | null): string {
  const map: Record<string, string> = {
    link: '链接',
    path: '文件/文件夹',
    text: '文字',
    program: '程序'
  }
  return map[kind ?? ''] ?? ''
}

function bigramDice(a: string, b: string): number {
  if (a === b) return 1
  const grams = (text: string): Set<string> => {
    const compact = text.replace(/\s+/g, '')
    const set = new Set<string>()
    if (compact.length <= 1) {
      if (compact) set.add(compact)
      return set
    }
    for (let i = 0; i < compact.length - 1; i += 1) set.add(compact.slice(i, i + 2))
    return set
  }
  const ga = grams(a)
  const gb = grams(b)
  if (ga.size === 0 || gb.size === 0) return 0
  let inter = 0
  for (const item of ga) if (gb.has(item)) inter += 1
  return (2 * inter) / (ga.size + gb.size)
}

export async function notFoundMessage(store: MemoryBookStore, name: string): Promise<string> {
  const items = await store.listAll()
  if (items.length === 0) {
    return '记忆本还是空的。跟小兔说“记住……”就会记在这里。'
  }
  const names = items.map((item) => item.name)
  const close = names
    .map((candidate) => ({ candidate, score: bigramDice(name, candidate) }))
    .filter((item) => item.score >= 0.4)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((item) => item.candidate)
  if (close.length > 0) {
    return `记忆本里没有『${name}』，你是不是指：${close.join('、')}？`
  }
  const preview = names.slice(0, 10).join('、')
  const more = names.length > 10 ? ` 等 ${names.length} 条` : ''
  return `记忆本里没有『${name}』。现在有：${preview}${more}。`
}

function textKey(text: string): string {
  return (text || '').trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase()
}

function pathKey(text: string): string {
  const normalized = String(text || '').replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function nameMentioned(name: string, userText: string): boolean {
  return textKey(userText).includes(textKey(name))
}

export function pathMentioned(rawPath: string, userText: string): boolean {
  const raw = String(rawPath || '').trim()
  if (!raw) return false
  const text = textKey(userText)
  const candidates = new Set<string>([raw])
  try {
    const expanded = raw.replace(/^["']+|["']+$/g, '')
    const expandedPath = expanded.startsWith('~')
      ? path.join(os.homedir(), expanded.slice(1))
      : expanded
    candidates.add(expandedPath)
    candidates.add(fs.realpathSync.native(path.resolve(expandedPath)))
  } catch {
    /* 解析失败保留原始候选 */
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    if (pathKey(userText).includes(pathKey(candidate))) return true
    if (text.includes(candidate.toLowerCase())) return true
  }
  return false
}

export function urlMentioned(url: string, userText: string): boolean {
  const text = textKey(userText)
  if (text.includes(url.toLowerCase())) return true
  try {
    const parsed = new URL(url)
    let bare = `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
    if (parsed.search) bare += parsed.search
    return bare.length > 0 && text.includes(bare.toLowerCase())
  } catch {
    return false
  }
}

export function pathDeleteIntent(userText: string): 'record' | 'file' | 'both' | 'ambiguous' {
  const text = String(userText || '')
  const fileIntent = FILE_INTENT_RE.test(text)
  const recordIntent = RECORD_INTENT_RE.test(text)
  if (recordIntent && !fileIntent) return 'record'
  if (fileIntent && !recordIntent) return 'file'
  if (fileIntent && recordIntent) return 'both'
  return 'ambiguous'
}

