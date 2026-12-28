/**
 * 任务模式记忆（2026-12-24）：文件式长期记忆（对齐 Claude Code 的 memory 模式）。
 *
 * 目录（userData 下）：
 *  - agent-memory/global/                  全局（用户偏好/习惯，跨项目生效）
 *  - agent-memory/projects/<workspaceHash>/ 项目级（按工作区 realpath 的 sha1 前 12 位）
 * 每个事实一个 md：frontmatter（name/description/type/created/updated）+ 正文；
 * 同目录 MEMORY.md 是索引（每行一条），建 Agent 时注入 system prompt，正文按需 memory read。
 *
 * 纯 Node 模块（不碰 electron），离线单测直接跑。
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { AgentMemoryGroup, AgentMemoryItem, MemoryScope, MemoryType } from '../types'

export const MEMORY_ROOT_DIR = 'agent-memory'
export const MEMORY_INDEX_FILE = 'MEMORY.md'
export const MEMORY_TYPES: readonly MemoryType[] = ['user', 'feedback', 'project', 'reference']

const MAX_NAME_CHARS = 60
const MAX_DESCRIPTION_CHARS = 200
const MAX_CONTENT_CHARS = 20_000
const MAX_INDEX_ENTRIES = 100
const MAX_INDEX_CHARS = 4_000

export interface MemoryEntry {
  /** 文件名去掉 .md（写入时用的规范名） */
  name: string
  description: string
  type: MemoryType
  created: string
  updated: string
  /** 来源标记（2026-12-28：自动复盘写入记录来源任务；手动/记忆工具写入可空） */
  source?: string
  /** 绝对路径 */
  path: string
}

export interface MemorySaveInput {
  name: string
  description?: string
  type?: string
  content: string
  /** 来源标记（可选；自动复盘写入时携带 taskId） */
  source?: string
}

// ---------------------------------------------------------------- 目录

export function memoryRoot(userData: string): string {
  return join(userData, MEMORY_ROOT_DIR)
}

export function globalMemoryDir(userData: string): string {
  return join(memoryRoot(userData), 'global')
}

/** 工作区 → 稳定的目录 id（sha1 前 12 位；Windows 路径统一小写后再算） */
export function projectIdOf(workspace: string): string {
  const normalized = (workspace ?? '').trim().replace(/\\/g, '/')
  const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  return createHash('sha1').update(key).digest('hex').slice(0, 12)
}

export function projectMemoryDir(userData: string, workspace: string): string {
  return join(memoryRoot(userData), 'projects', projectIdOf(workspace))
}

/** 确保项目记忆目录存在并记下原工作区路径（设置页展示/人工识别用） */
export function ensureProjectDir(userData: string, workspace: string): string {
  const dir = projectMemoryDir(userData, workspace)
  mkdirSync(dir, { recursive: true })
  const marker = join(dir, 'workspace.txt')
  if (!existsSync(marker)) {
    try {
      writeFileSync(marker, `${workspace.trim()}\n`, 'utf8')
    } catch {
      /* 标记写失败不影响记忆读写 */
    }
  }
  return dir
}

// ---------------------------------------------------------------- 名称与内容清洗

/** 名称 → 合法文件名（去路径分隔符/非法字符/首尾点；不允许与索引文件冲突） */
export function normalizeMemoryName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) throw new Error('记忆名称不能为空')
  // eslint-disable-next-line no-control-regex
  const cleaned = text
    .replace(/[\\/]+/g, '-')
    .replace(/[<>:"|?*\u0000-\u001f]/g, '')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .replace(/\s+/g, '-')
  if (!cleaned || /^-+$/.test(cleaned)) {
    throw new Error('记忆名称不合法（不能只含路径分隔符或非法字符）')
  }
  if (cleaned.length > MAX_NAME_CHARS) {
    throw new Error(`记忆名称太长（最多 ${MAX_NAME_CHARS} 个字符）`)
  }
  if (cleaned.toLowerCase() === 'memory') {
    throw new Error('记忆名称不能用 memory（与索引文件 MEMORY.md 冲突）')
  }
  return cleaned
}

function normalizeDescription(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
  return text.length > MAX_DESCRIPTION_CHARS ? `${text.slice(0, MAX_DESCRIPTION_CHARS)}…` : text
}

function normalizeType(raw: unknown): MemoryType {
  return MEMORY_TYPES.includes(raw as MemoryType) ? (raw as MemoryType) : 'reference'
}

// ---------------------------------------------------------------- frontmatter

function serialize(entry: Omit<MemoryEntry, 'path'>, content: string): string {
  return [
    '---',
    `name: ${entry.name}`,
    `description: ${entry.description}`,
    `type: ${entry.type}`,
    `created: ${entry.created}`,
    `updated: ${entry.updated}`,
    ...(entry.source ? [`source: ${entry.source}`] : []),
    '---',
    '',
    content.trim(),
    ''
  ].join('\n')
}

interface ParsedFile {
  meta: Record<string, string>
  content: string
}

function parse(raw: string): ParsedFile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw)
  if (!match) return { meta: {}, content: raw }
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const value = line.slice(idx + 1).trim()
    if (key) meta[key] = value
  }
  return { meta, content: raw.slice(match[0].length).replace(/^\r?\n/, '') }
}

/** 读一个记忆文件（损坏/缺字段的容错：用文件名兜底） */
function readEntry(filePath: string): MemoryEntry | null {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
  const fileName = basename(filePath)
  const fallbackName = fileName.replace(/\.md$/i, '')
  const { meta } = parse(raw)
  return {
    name: meta.name && normalizeSafe(meta.name) ? meta.name : fallbackName,
    description: meta.description ?? '',
    type: normalizeType(meta.type),
    created: meta.created ?? '',
    updated: meta.updated ?? '',
    ...(meta.source ? { source: meta.source } : {}),
    path: filePath
  }
}

function normalizeSafe(raw: string): string {
  try {
    return normalizeMemoryName(raw)
  } catch {
    return ''
  }
}

function atomicWrite(abs: string, content: string): void {
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = join(dirname(abs), `.${basename(abs)}.pet-${process.pid}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, abs)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw err
  }
}

// ---------------------------------------------------------------- 增删查

function memoryFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter(
        (name) =>
          name.toLowerCase().endsWith('.md') &&
          name.toLowerCase() !== MEMORY_INDEX_FILE.toLowerCase()
      )
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

/** 列出目录下全部记忆（按更新时间倒序；目录不存在返回空数组） */
export function listMemories(dir: string): MemoryEntry[] {
  const entries: MemoryEntry[] = []
  for (const file of memoryFiles(dir)) {
    const entry = readEntry(file)
    if (entry) entries.push(entry)
  }
  entries.sort((a, b) => {
    if (a.updated === b.updated) return a.name.localeCompare(b.name)
    if (!a.updated) return 1
    if (!b.updated) return -1
    return a.updated < b.updated ? 1 : -1
  })
  return entries
}

/** 按名称查文件（不区分大小写，兼容 Windows 文件系统） */
function findMemoryFile(dir: string, name: string): string | null {
  const wanted = `${name.toLowerCase()}.md`
  for (const file of memoryFiles(dir)) {
    if (basename(file).toLowerCase() === wanted) return file
  }
  return null
}

/** 重建 MEMORY.md 索引（自动生成，人看/模型读都用它） */
export function rebuildMemoryIndex(dir: string): void {
  const entries = listMemories(dir)
  const lines = ['# 任务记忆索引（自动生成）', '']
  for (const entry of entries) {
    const desc = entry.description ? ` — ${entry.description}` : ''
    lines.push(`- [${entry.name}](${entry.name}.md)${desc}`)
  }
  lines.push('')
  atomicWrite(join(dir, MEMORY_INDEX_FILE), lines.join('\n'))
}

export function readMemory(
  dir: string,
  rawName: unknown
): { entry: MemoryEntry; content: string } | null {
  const name = normalizeMemoryName(rawName)
  const file = findMemoryFile(dir, name)
  if (!file) return null
  const entry = readEntry(file)
  if (!entry) return null
  try {
    return { entry, content: parse(readFileSync(file, 'utf8')).content.trim() }
  } catch {
    return null
  }
}

/** 保存一条记忆（同名覆盖更新；保留 created；同步重建索引） */
export function saveMemory(dir: string, input: MemorySaveInput): MemoryEntry {
  const name = normalizeMemoryName(input.name)
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (!content) throw new Error('记忆内容不能为空')
  if (content.length > MAX_CONTENT_CHARS) {
    throw new Error(`记忆内容太长（最多 ${MAX_CONTENT_CHARS} 个字符）`)
  }
  mkdirSync(dir, { recursive: true })
  const existingFile = findMemoryFile(dir, name)
  const existing = existingFile ? readEntry(existingFile) : null
  const now = new Date().toISOString()
  const source =
    typeof input.source === 'string' && input.source.trim()
      ? input.source.trim().slice(0, 120)
      : existing?.source
  const entry: Omit<MemoryEntry, 'path'> = {
    // 同名沿用已有文件名的写法（避免大小写产生两个文件）
    name: existing ? existing.name : name,
    description: normalizeDescription(input.description),
    type: normalizeType(input.type),
    created: existing?.created || now,
    updated: now,
    ...(source ? { source } : {})
  }
  const filePath = existingFile ?? join(dir, `${name}.md`)
  atomicWrite(filePath, serialize(entry, content))
  rebuildMemoryIndex(dir)
  return { ...entry, path: filePath }
}

/** 设置页右键删除：只允许删除任务记忆根目录内（global/projects）且非索引的 md 文件 */
export function deleteMemoryFileAt(
  userData: string,
  rawPath: string
): { ok: boolean; error?: string } {
  const text = (rawPath ?? '').trim()
  if (!text) return { ok: false, error: '记忆路径为空' }
  const root = resolve(memoryRoot(userData))
  const target = resolve(text)
  const rel = relative(root, target)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: '只能删除任务记忆目录内的文件' }
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (segments.length < 2 || (segments[0] !== 'global' && segments[0] !== 'projects')) {
    return { ok: false, error: '只能删除任务记忆目录内的文件' }
  }
  if (
    !target.toLowerCase().endsWith('.md') ||
    basename(target).toLowerCase() === MEMORY_INDEX_FILE.toLowerCase()
  ) {
    return { ok: false, error: '不能删除这个文件' }
  }
  if (!existsSync(target)) return { ok: false, error: '记忆文件不存在' }
  try {
    unlinkSync(target)
    rebuildMemoryIndex(dirname(target))
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message || '删除记忆失败' }
  }
}

/** 设置页右键删除整个项目记忆：只允许 agent-memory/projects/<id> 一级目录 */
export function deleteProjectMemoryDir(
  userData: string,
  rawDir: string
): { ok: boolean; error?: string } {
  const text = (rawDir ?? '').trim()
  if (!text) return { ok: false, error: '项目目录为空' }
  const projectsRoot = resolve(join(memoryRoot(userData), 'projects'))
  const target = resolve(text)
  const sameDir =
    process.platform === 'win32'
      ? dirname(target).toLowerCase() === projectsRoot.toLowerCase()
      : dirname(target) === projectsRoot
  if (!sameDir) return { ok: false, error: '只能删除项目记忆目录' }
  if (!existsSync(target)) return { ok: true }
  try {
    rmSync(target, { recursive: true, force: true })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: (err as Error).message || '删除项目记忆失败' }
  }
}

/** 删除一条记忆（返回被删条目；不存在返回 null） */
export function deleteMemory(dir: string, rawName: unknown): MemoryEntry | null {
  const name = normalizeMemoryName(rawName)
  const file = findMemoryFile(dir, name)
  if (!file) return null
  const entry = readEntry(file)
  try {
    unlinkSync(file)
  } catch {
    return null
  }
  rebuildMemoryIndex(dir)
  return entry
}

// ---------------------------------------------------------------- 注入与展示

function formatIndexLines(entries: MemoryEntry[]): string[] {
  return entries.map((entry) =>
    entry.description ? `- [${entry.name}](${entry.name}.md) — ${entry.description}` : `- [${entry.name}](${entry.name}.md)`
  )
}

/**
 * 建 Agent 时注入 system prompt 的记忆摘要块（全局 + 当前项目）。
 * 只注入索引（不注入正文），总量有上限；没有记忆时返回空串。
 */
export function buildMemoryIndexBlock(userData: string, workspace: string): string {
  const globalEntries = listMemories(globalMemoryDir(userData))
  const projectEntries = listMemories(projectMemoryDir(userData, workspace))
  if (globalEntries.length === 0 && projectEntries.length === 0) return ''

  const budget: string[] = []
  let chars = 0
  let total = 0
  let truncated = false
  const pushSection = (title: string, entries: MemoryEntry[]): void => {
    if (entries.length === 0) return
    const header = `### ${title}`
    if (budget.length > 0) {
      budget.push('')
      chars += 1
    }
    budget.push(header)
    chars += header.length + 1
    for (const line of formatIndexLines(entries)) {
      if (total >= MAX_INDEX_ENTRIES || chars + line.length + 1 > MAX_INDEX_CHARS) {
        truncated = true
        break
      }
      budget.push(line)
      chars += line.length + 1
      total += 1
    }
  }
  pushSection('全局（scope=user）', globalEntries)
  pushSection('当前项目（scope=project）', projectEntries)
  if (truncated) budget.push('…（还有更多记忆，请用 memory list 查看）')

  return [
    '## 已有长期记忆（摘要索引）',
    '需要正文时用 memory（action=read）；保存前先看索引有没有重复，有旧的就用同名 save 更新。',
    '',
    ...budget
  ].join('\n')
}

/** 设置 → 记忆 页展示用：全局 + 所有项目分组 */
export function listAllMemoryGroups(userData: string): AgentMemoryGroup[] {
  const toItem = (entry: MemoryEntry, scope: MemoryScope): AgentMemoryItem => ({
    scope,
    name: entry.name,
    description: entry.description,
    type: entry.type,
    updated: entry.updated,
    ...(entry.source ? { source: entry.source } : {}),
    path: entry.path
  })
  const groups: AgentMemoryGroup[] = []
  const globalDir = globalMemoryDir(userData)
  groups.push({
    scope: 'user',
    title: '全局记忆',
    dir: globalDir,
    items: listMemories(globalDir).map((entry) => toItem(entry, 'user'))
  })
  const projectsRoot = join(memoryRoot(userData), 'projects')
  if (existsSync(projectsRoot)) {
    let names: string[] = []
    try {
      names = readdirSync(projectsRoot)
    } catch {
      names = []
    }
    for (const id of names.sort()) {
      const dir = join(projectsRoot, id)
      let workspace = ''
      try {
        workspace = readFileSync(join(dir, 'workspace.txt'), 'utf8').trim()
      } catch {
        workspace = ''
      }
      groups.push({
        scope: 'project',
        title: workspace || id,
        workspace: workspace || undefined,
        dir,
        items: listMemories(dir).map((entry) => toItem(entry, 'project'))
      })
    }
  }
  return groups
}
