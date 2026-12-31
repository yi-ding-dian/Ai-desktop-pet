/**
 * 记忆本存储（对齐 Python 端 modules/memory_book/store.py）：
 * saved_items / forgotten_values 两张表读写 + 值校验 + 自动起名 + 遗忘名单。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LocalDatabase } from '../../shared/db'
import { expandPathText, normalizeExistingPath, normalizePath } from './paths'
import { normalizeProgramPath, programOk } from './programs'

export const KINDS = ['link', 'path', 'text', 'program'] as const
export type ItemKind = (typeof KINDS)[number]

const KIND_ALIASES: Record<string, string> = {
  url: 'link',
  网址: 'link',
  链接: 'link',
  file: 'path',
  folder: 'path',
  dir: 'path',
  directory: 'path',
  文件: 'path',
  文件夹: 'path',
  note: 'text',
  memo: 'text',
  文字: 'text',
  文本: 'text',
  app: 'program',
  application: 'program',
  program: 'program',
  程序: 'program',
  应用: 'program',
  可执行文件: 'program'
}

export const MAX_NAME_LEN = 30
export const MAX_LINK_LEN = 2048
export const MAX_PATH_LEN = 1000
export const MAX_TEXT_LEN = 500
export const FORGOTTEN_TTL_MS = 30 * 24 * 60 * 60 * 1000

const DOMAIN_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#].*)?$/
const TRAILING_PUNCT = new Set('。，；、！？）】」』》"\' \t\r\n')
const STRIP_QUOTES = '"\'<>'

function trimChars(text: string, chars: string): string {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start])) start += 1
  while (end > start && chars.includes(text[end - 1])) end -= 1
  return text.slice(start, end)
}

export function normalizeName(name: string): string {
  return String(name ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
}

export function nameKey(name: string): string {
  return normalizeName(name).toLowerCase()
}

function validateName(name: string): string {
  const cleaned = normalizeName(name)
  if (!cleaned) throw new Error('名字不能为空')
  if (cleaned.length > MAX_NAME_LEN) throw new Error(`名字最多 ${MAX_NAME_LEN} 个字`)
  return cleaned
}

export function normalizeLink(value: string): string {
  let raw = trimChars(trimChars(String(value ?? '').trim(), STRIP_QUOTES), '"\'<>')
  let end = raw.length
  while (end > 0 && TRAILING_PUNCT.has(raw[end - 1])) end -= 1
  raw = trimChars(raw.slice(0, end), STRIP_QUOTES)
  if (!raw) throw new Error('链接不能为空')
  if (/\s/.test(raw)) throw new Error('链接里不能有空白字符')
  if (!raw.includes('://')) {
    if (DOMAIN_RE.test(raw)) raw = `https://${raw}`
    else throw new Error('链接要以 http:// 或 https:// 开头')
  }
  if (raw.length > MAX_LINK_LEN) throw new Error('链接太长了')
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch (err) {
    throw new Error(`链接格式不对：${(err as Error).message}`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol.toLowerCase()) || !parsed.hostname) {
    throw new Error('只支持 http/https 网页链接')
  }
  if (parsed.username || parsed.password) throw new Error('链接里不要带用户名/密码')
  return raw
}

export function normalizeText(value: string): string {
  const text = String(value ?? '').trim()
  if (!text) throw new Error('内容不能为空')
  if (text.length > MAX_TEXT_LEN) throw new Error(`短文本最多 ${MAX_TEXT_LEN} 字`)
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 32 && text[i] !== '\n' && text[i] !== '\t') {
      throw new Error('内容里有控制字符')
    }
  }
  return text
}

export function detectKind(value: string): string {
  const text = String(value ?? '').trim()
  if (/^https?:\/\//i.test(text) || DOMAIN_RE.test(text)) return 'link'
  const expanded = expandPathText(trimChars(text, '"\''))
  if (path.isAbsolute(expanded)) return 'path'
  return 'text'
}

export function resolveKind(raw?: string | null): string | null {
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (!text) return null
  return KIND_ALIASES[text.toLowerCase()] ?? text
}

function autoNameBase(kind: string, value: string): string {
  if (kind === 'link') {
    let host = ''
    try {
      host = new URL(value).hostname.toLowerCase()
    } catch {
      host = ''
    }
    if (host.startsWith('www.')) host = host.slice(4)
    return host || '链接'
  }
  if (kind === 'path' || kind === 'program') {
    const base = path.basename(value)
    if (base) return base
    const drive = path.parse(value).root.replace(/[:\\/]/g, '')
    return drive ? `${drive}盘` : '根目录'
  }
  const compact = value.replace(/\s+/g, ' ').trim()
  return compact.slice(0, 12) || '文字'
}

export class MemoryBookError extends Error {}
export class ItemNotFound extends MemoryBookError {}
export class NameConflict extends MemoryBookError {}

export interface SavedItem {
  id: number
  name: string
  kind: string
  value: string
  is_dir: boolean
  created_at: number
  updated_at: number
}

export function itemKindLabel(item: SavedItem): string {
  if (item.kind === 'link') return '链接'
  if (item.kind === 'path') return item.is_dir ? '文件夹' : '文件'
  if (item.kind === 'program') return '程序'
  return '文字'
}

export interface SaveOutcome {
  item: SavedItem
  created: boolean
  updated: boolean
  old_value: string | null
  auto_name: boolean
}

interface SavedRow {
  id: number
  name: string
  kind: string
  value: string
  is_dir: number
  created_at: number
  updated_at: number
}

function rowToItem(row: SavedRow): SavedItem {
  return {
    id: Number(row.id),
    name: String(row.name),
    kind: String(row.kind),
    value: String(row.value),
    is_dir: Boolean(row.is_dir),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at)
  }
}

export class MemoryBookStore {
  constructor(private readonly db: LocalDatabase) {}

  async save(input: { name?: string; kind?: string | null; value: string }, now?: number): Promise<SaveOutcome> {
    const timestamp = now ?? Date.now()
    const rawValue = String(input.value ?? '').trim()
    if (!rawValue) throw new Error('要记住的内容不能为空')
    let kind = input.kind !== undefined && input.kind !== null ? resolveKind(input.kind) : null
    if (kind !== null && !(KINDS as readonly string[]).includes(kind)) {
      throw new Error(`类型只能是 ${KINDS.join(' / ')}`)
    }
    const resolvedKind = kind ?? detectKind(rawValue)
    let normalizedValue: string
    let isDir = false
    if (resolvedKind === 'link') normalizedValue = normalizeLink(rawValue)
    else if (resolvedKind === 'path') {
      ;[normalizedValue, isDir] = normalizeExistingPath(rawValue)
      if (normalizedValue.length > MAX_PATH_LEN) throw new Error('路径太长了')
    } else if (resolvedKind === 'program') {
      normalizedValue = normalizeProgramPath(rawValue)
    } else {
      normalizedValue = normalizeText(rawValue)
    }

    let cleaned = normalizeName(input.name ?? '')
    let autoName = false
    if (!cleaned) {
      cleaned = await this.uniqueAutoName(autoNameBase(resolvedKind, normalizedValue))
      autoName = true
    } else {
      cleaned = validateName(cleaned)
    }
    const key = nameKey(cleaned)
    const existing = await this.findByKey(key)
    if (existing) {
      if (existing.kind === resolvedKind && existing.value === normalizedValue) {
        return { item: existing, created: false, updated: false, old_value: null, auto_name: autoName }
      }
      await this.db.run(
        'UPDATE saved_items SET name = ?, kind = ?, value = ?, is_dir = ?, updated_at = ? WHERE id = ?',
        [cleaned, resolvedKind, normalizedValue, isDir ? 1 : 0, timestamp, existing.id]
      )
      const updated = await this.get(existing.id)
      if (!updated) throw new MemoryBookError('记忆本保存失败')
      return { item: updated, created: false, updated: true, old_value: existing.value, auto_name: autoName }
    }
    const result = await this.db.run(
      'INSERT INTO saved_items (name, name_key, kind, value, is_dir, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
      [cleaned, key, resolvedKind, normalizedValue, isDir ? 1 : 0, timestamp, timestamp]
    )
    const item = await this.get(Number(result.lastID))
    if (!item) throw new MemoryBookError('记忆本保存失败')
    return { item, created: true, updated: false, old_value: null, auto_name: autoName }
  }

  async get(itemId: number): Promise<SavedItem | null> {
    const row = await this.db.get<SavedRow>('SELECT * FROM saved_items WHERE id = ?', [itemId])
    return row ? rowToItem(row) : null
  }

  async listAll(kind?: string | null): Promise<SavedItem[]> {
    let rows: SavedRow[]
    if (kind && (KINDS as readonly string[]).includes(kind)) {
      rows = await this.db.all<SavedRow>(
        'SELECT * FROM saved_items WHERE kind = ? ORDER BY updated_at DESC, id DESC',
        [kind]
      )
    } else {
      rows = await this.db.all<SavedRow>(
        'SELECT * FROM saved_items ORDER BY updated_at DESC, id DESC'
      )
    }
    return rows.map(rowToItem)
  }

  async count(): Promise<number> {
    const row = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM saved_items')
    return Number(row?.n ?? 0)
  }

  async findByName(name: string): Promise<SavedItem | null> {
    return this.findByKey(nameKey(name))
  }

  async findPathItems(targetPath: string): Promise<SavedItem[]> {
    const normcase = (value: string): string => {
      let resolved = value
      try {
        resolved = fs.realpathSync.native(path.resolve(value))
      } catch {
        resolved = value
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
    const target = normcase(targetPath)
    const result: SavedItem[] = []
    for (const item of await this.listAll('path')) {
      if (normcase(item.value) === target) result.push(item)
    }
    return result
  }

  pathOk(item: SavedItem): boolean {
    if (item.kind === 'program') return programOk(item.value)
    if (item.kind !== 'path') return true
    try {
      return fs.existsSync(normalizePath(item.value))
    } catch {
      return false
    }
  }

  async rename(oldName: string, newName: string, now?: number): Promise<SavedItem> {
    const item = await this.findByName(oldName)
    if (!item) throw new ItemNotFound(`记忆本里没有『${normalizeName(oldName)}』`)
    const cleaned = validateName(newName)
    const key = nameKey(cleaned)
    const existing = await this.findByKey(key)
    if (existing && existing.id !== item.id) {
      throw new NameConflict(`『${existing.name}』这个名字已经被占用了`)
    }
    const timestamp = now ?? Date.now()
    await this.db.run('UPDATE saved_items SET name = ?, name_key = ?, updated_at = ? WHERE id = ?', [
      cleaned,
      key,
      timestamp,
      item.id
    ])
    const updated = await this.get(item.id)
    if (!updated) throw new ItemNotFound(`记忆本里没有『${cleaned}』`)
    return updated
  }

  async delete(name: string): Promise<SavedItem | null> {
    const item = await this.findByName(name)
    if (!item) return null
    await this.db.run('DELETE FROM saved_items WHERE id = ?', [item.id])
    return item
  }

  private static valueKey(value: string): string {
    return String(value ?? '').trim().toLowerCase()
  }

  async addForgotten(value: string, now?: number, ttlMs = FORGOTTEN_TTL_MS): Promise<void> {
    const key = MemoryBookStore.valueKey(value)
    if (!key) return
    const stamp = now ?? Date.now()
    await this.db.run(
      'INSERT INTO forgotten_values (value_key, created_at, expires_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(value_key) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at',
      [key, stamp, stamp + ttlMs]
    )
  }

  async clearForgotten(value: string): Promise<void> {
    const key = MemoryBookStore.valueKey(value)
    if (key) await this.db.run('DELETE FROM forgotten_values WHERE value_key = ?', [key])
  }

  async purgeExpiredForgotten(now?: number): Promise<void> {
    const stamp = now ?? Date.now()
    await this.db.run('DELETE FROM forgotten_values WHERE expires_at <= ?', [stamp])
  }

  async forgottenKeys(now?: number): Promise<string[]> {
    await this.purgeExpiredForgotten(now)
    const rows = await this.db.all<{ value_key: string }>(
      'SELECT value_key FROM forgotten_values ORDER BY created_at DESC'
    )
    return rows.map((row) => String(row.value_key))
  }

  async isForgottenText(text: string, now?: number): Promise<boolean> {
    const haystack = String(text ?? '').toLowerCase()
    if (!haystack) return false
    const keys = await this.forgottenKeys(now)
    return keys.some((key) => haystack.includes(key))
  }

  private async findByKey(key: string): Promise<SavedItem | null> {
    const row = await this.db.get<SavedRow>('SELECT * FROM saved_items WHERE name_key = ?', [key])
    return row ? rowToItem(row) : null
  }

  private async uniqueAutoName(base: string): Promise<string> {
    const cleaned = normalizeName(base).slice(0, MAX_NAME_LEN) || '条目'
    if ((await this.findByKey(nameKey(cleaned))) === null) return cleaned
    for (let index = 2; index < 100; index += 1) {
      const suffix = `-${index}`
      const candidate = `${cleaned.slice(0, MAX_NAME_LEN - suffix.length)}${suffix}`
      if ((await this.findByKey(nameKey(candidate))) === null) return candidate
    }
    throw new MemoryBookError('自动起名失败：同类条目太多了，请给个名字')
  }
}
