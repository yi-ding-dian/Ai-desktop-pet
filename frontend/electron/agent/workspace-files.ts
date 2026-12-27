/**
 * 工作区目录只读浏览（2026-12-27）：工作窗「文件」标签的列表数据源（agent:list-dir）。
 *
 * 边界：
 *  - 工作区路径按 resolveWorkspace 校验（必须是已存在目录、非盘符根）；
 *  - rel 只允许工作区内相对路径（拒绝绝对路径 / .. 段 / NUL / UNC），
 *    realpath 后仍须落在工作区内（防符号链接逃逸）；
 *  - 只读：readdir + stat，不读文件内容；
 *  - 单目录条目上限 MAX_DIR_ENTRIES，超出截断并标 truncated。
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { isInsideRoot, resolveWorkspace, WorkspaceError } from './workspace'
import type {
  LineOperator,
  WorkspaceContentHit,
  WorkspaceDirEntry,
  WorkspaceDirListing,
  WorkspaceLineMatch,
  WorkspaceSearchItem
} from './types'

/** 单目录最多返回的条目数（超大目录只列前 N 项并提示截断） */
export const MAX_DIR_ENTRIES = 2000
/** 文件名搜索最多返回的命中数 */
export const MAX_SEARCH_RESULTS = 200
/** 内容搜索：全局命中上限 / 每文件命中上限 / 单文件大小上限 / 时间上限 */
export const MAX_CONTENT_HITS = 200
const MAX_CONTENT_PER_FILE = 5
const MAX_CONTENT_FILE_BYTES = 2 * 1024 * 1024
const CONTENT_TIME_BUDGET_MS = 3000
/** 行数筛选：命中上限 / 单文件大小上限 / 时间上限 */
export const MAX_LINE_MATCHES = 200
const MAX_LINE_FILE_BYTES = 2 * 1024 * 1024
const LINE_TIME_BUDGET_MS = 3000
/** 搜索最多访问的条目数（防超大目录卡死） */
const MAX_SEARCH_VISITED = 30000
/** 搜索时间上限（毫秒） */
const SEARCH_TIME_BUDGET_MS = 2000
/** 搜索跳过的目录名（依赖/版本库/缓存，进去只会拖慢且没有可读价值） */
const SEARCH_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode'
])

/** 归一化相对路径：统一正斜杠、去掉 '.' 段；越界/非法直接报错 */
function normalizeRel(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (typeof raw !== 'string') throw new WorkspaceError('目录路径无效')
  const text = raw.trim().replace(/\\/g, '/')
  if (!text || text === '.' || text === '/') return ''
  if (text.includes('\0')) throw new WorkspaceError('目录路径包含非法字符')
  if (text.startsWith('/') || text.startsWith('\\\\') || /^[a-zA-Z]:/.test(text)) {
    throw new WorkspaceError('目录路径超出工作区范围')
  }
  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new WorkspaceError('目录路径超出工作区范围')
    segments.push(segment)
  }
  return segments.join('/')
}

/** 目录在前、文件在后；同类按名称自然排序（与资源管理器接近的观感） */
function compareEntries(a: WorkspaceDirEntry, b: WorkspaceDirEntry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
}

/** 列出工作区内某个目录的直接子项（只读）；失败抛出 WorkspaceError（文案可展示） */
export function listWorkspaceDir(rawWorkspace: unknown, rawRel: unknown): WorkspaceDirListing {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const root = resolveWorkspace(rawWorkspace)
  const rel = normalizeRel(rawRel)

  let dirReal: string
  if (!rel) {
    dirReal = root
  } else {
    let real: string
    try {
      real = realpathSync(join(root, ...rel.split('/')))
    } catch {
      throw new WorkspaceError('目录不存在或无法访问')
    }
    if (!isInsideRoot(root, real)) throw new WorkspaceError('目录路径超出工作区范围')
    dirReal = real
  }

  let isDir = false
  try {
    isDir = statSync(dirReal).isDirectory()
  } catch {
    throw new WorkspaceError('目录不存在或无法访问')
  }
  if (!isDir) throw new WorkspaceError('不是文件夹')

  let names: string[]
  try {
    names = readdirSync(dirReal)
  } catch {
    throw new WorkspaceError('目录无法读取')
  }
  const truncated = names.length > MAX_DIR_ENTRIES
  const visible = truncated ? names.slice(0, MAX_DIR_ENTRIES) : names

  const entries: WorkspaceDirEntry[] = []
  for (const name of visible) {
    const abs = join(dirReal, name)
    let isSymlink = false
    try {
      // lstat 不跟随链接：Windows 目录联接同样会被标成链接
      isSymlink = lstatSync(abs).isSymbolicLink()
    } catch {
      isSymlink = false
    }
    try {
      const child = statSync(abs)
      entries.push({
        name,
        isDir: child.isDirectory(),
        size: child.isDirectory() ? 0 : child.size,
        mtime: Math.round(child.mtimeMs),
        ...(isSymlink ? { isSymlink: true } : {})
      })
    } catch {
      // 失效的符号链接（或读元数据失败）：保留条目，标 linkBroken
      entries.push({
        name,
        isDir: false,
        size: 0,
        mtime: 0,
        ...(isSymlink ? { isSymlink: true } : {}),
        linkBroken: true
      })
    }
  }
  entries.sort(compareEntries)

  return {
    workspace: root,
    rel,
    entries,
    ...(truncated ? { truncated: true } : {})
  }
}

/**
 * 按文件名搜索工作区内的文件（只搜文件不搜目录；2026-12-27，文件标签「搜索文件…」）。
 *  - 跳过错觉点开头目录与依赖/版本库/缓存目录（node_modules/.git 等），不跟随符号链接目录；
 *  - 上限：命中数 limit（默认 200）、访问条目 MAX_SEARCH_VISITED、耗时 SEARCH_TIME_BUDGET_MS，
 *    任一触顶即停并标 truncated；
 *  - 失败抛 WorkspaceError（文案可直接展示）。
 */
export function searchWorkspaceFiles(
  rawWorkspace: unknown,
  rawQuery: unknown,
  limit = MAX_SEARCH_RESULTS
): { items: WorkspaceSearchItem[]; truncated: boolean } {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : ''
  if (!query) throw new WorkspaceError('搜索词不能为空')
  const root = resolveWorkspace(rawWorkspace)
  const max = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(limit) || MAX_SEARCH_RESULTS))

  const items: WorkspaceSearchItem[] = []
  const queue: string[] = ['']
  let visited = 0
  let truncated = false
  const deadline = Date.now() + SEARCH_TIME_BUDGET_MS

  outer: while (queue.length > 0) {
    const relDir = queue.shift() as string
    const absDir = relDir ? join(root, ...relDir.split('/')) : root
    let names: Dirent[]
    try {
      names = readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of names) {
      visited += 1
      if (visited > MAX_SEARCH_VISITED || Date.now() > deadline) {
        truncated = true
        break outer
      }
      const name = dirent.name
      const rel = relDir ? `${relDir}/${name}` : name
      if (dirent.isDirectory()) {
        // 跳过隐藏目录 / 依赖与版本库目录（不跟随符号链接目录：dirent.isDirectory 对链接为 false）
        if (name.startsWith('.') || SEARCH_SKIP_DIRS.has(name)) continue
        queue.push(rel)
        continue
      }
      if (!name.toLowerCase().includes(query)) continue
      const abs = join(absDir, name)
      let isSymlink = false
      try {
        isSymlink = lstatSync(abs).isSymbolicLink()
      } catch {
        isSymlink = false
      }
      try {
        const info = statSync(abs)
        if (info.isDirectory()) continue
        items.push({
          rel,
          name,
          isDir: false,
          size: info.size,
          mtime: Math.round(info.mtimeMs),
          ...(isSymlink ? { isSymlink: true } : {})
        })
      } catch {
        items.push({
          rel,
          name,
          isDir: false,
          size: 0,
          mtime: 0,
          ...(isSymlink ? { isSymlink: true } : {}),
          linkBroken: true
        })
      }
      if (items.length >= max) {
        truncated = true
        break outer
      }
    }
  }

  items.sort((a, b) =>
    a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' })
  )
  return { items, truncated }
}

/**
 * 在工作区文件内容里搜索关键词（2026-12-27，文件标签「内容」搜索模式）。
 *  - 跳过隐藏目录、依赖/版本库目录（node_modules/.git 等）与符号链接；
 *  - 跳过空文件、>2MB 文件、含 NUL 字节的二进制文件；
 *  - 每文件最多 5 条命中、全局最多 200 条、耗时上限 3 秒，触顶标 truncated；
 *  - 命中行：命中点偏后（>150 字符）时从命中点前 60 字符开窗，截断到 200 字。
 */
export function searchWorkspaceContent(
  rawWorkspace: unknown,
  rawQuery: unknown
): { hits: WorkspaceContentHit[]; truncated: boolean } {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : ''
  if (!query) throw new WorkspaceError('搜索词不能为空')
  const root = resolveWorkspace(rawWorkspace)

  const hits: WorkspaceContentHit[] = []
  const queue: string[] = ['']
  let visited = 0
  let truncated = false
  const deadline = Date.now() + CONTENT_TIME_BUDGET_MS

  outer: while (queue.length > 0) {
    const relDir = queue.shift() as string
    const absDir = relDir ? join(root, ...relDir.split('/')) : root
    let names: Dirent[]
    try {
      names = readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of names) {
      visited += 1
      if (visited > MAX_SEARCH_VISITED || Date.now() > deadline) {
        truncated = true
        break outer
      }
      const name = dirent.name
      const rel = relDir ? `${relDir}/${name}` : name
      if (dirent.isDirectory()) {
        if (name.startsWith('.') || SEARCH_SKIP_DIRS.has(name)) continue
        queue.push(rel)
        continue
      }
      // 不读符号链接文件（可能指向工作区外）
      if (dirent.isSymbolicLink()) continue
      const abs = join(absDir, name)
      let buf: Buffer
      try {
        const info = statSync(abs)
        if (!info.isFile() || info.size === 0 || info.size > MAX_CONTENT_FILE_BYTES) continue
        buf = readFileSync(abs)
      } catch {
        continue
      }
      if (buf.includes(0)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      let perFile = 0
      for (let index = 0; index < lines.length; index += 1) {
        if (hits.length >= MAX_CONTENT_HITS) {
          truncated = true
          break outer
        }
        const line = lines[index]
        const at = line.toLowerCase().indexOf(query)
        if (at < 0) continue
        let shown = at > 150 ? `… ${line.slice(at - 60)}` : line
        shown = shown.trim().slice(0, 200)
        hits.push({ path: rel, line: index + 1, text: shown })
        perFile += 1
        if (perFile >= MAX_CONTENT_PER_FILE) break
      }
    }
  }

  hits.sort(
    (a, b) =>
      a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }) ||
      a.line - b.line
  )
  return { hits, truncated }
}

/**
 * 按行数筛选工作区文件（2026-12-27，文件标签「行数」搜索模式）。
 *  - operator：gte = ≥（无符号默认）、gt = >、lt = <；value 为正整数；
 *  - 跳过规则同内容搜索（隐藏/依赖目录、符号链接、空文件、>2MB、二进制）；
 *  - 最多返回 200 个文件、耗时上限 3 秒，触顶标 truncated；scanned = 实际统计过的文本文件数。
 */
export function searchWorkspaceLines(
  rawWorkspace: unknown,
  rawOperator: unknown,
  rawValue: unknown
): { items: WorkspaceLineMatch[]; scanned: number; truncated: boolean } {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const operator: LineOperator | null =
    rawOperator === 'gt' || rawOperator === 'lt' || rawOperator === 'gte' ? rawOperator : null
  if (!operator) throw new WorkspaceError('行数条件无效')
  const value = typeof rawValue === 'number' ? rawValue : Number(rawValue)
  if (!Number.isSafeInteger(value) || value < 1) throw new WorkspaceError('行数条件无效')
  const root = resolveWorkspace(rawWorkspace)

  const items: WorkspaceLineMatch[] = []
  const queue: string[] = ['']
  let visited = 0
  let scanned = 0
  let truncated = false
  const deadline = Date.now() + LINE_TIME_BUDGET_MS

  outer: while (queue.length > 0) {
    const relDir = queue.shift() as string
    const absDir = relDir ? join(root, ...relDir.split('/')) : root
    let names: Dirent[]
    try {
      names = readdirSync(absDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of names) {
      visited += 1
      if (visited > MAX_SEARCH_VISITED || Date.now() > deadline) {
        truncated = true
        break outer
      }
      const name = dirent.name
      const rel = relDir ? `${relDir}/${name}` : name
      if (dirent.isDirectory()) {
        if (name.startsWith('.') || SEARCH_SKIP_DIRS.has(name)) continue
        queue.push(rel)
        continue
      }
      if (dirent.isSymbolicLink()) continue
      const abs = join(absDir, name)
      let info: ReturnType<typeof statSync>
      let buf: Buffer
      try {
        info = statSync(abs)
        if (!info.isFile() || info.size === 0 || info.size > MAX_LINE_FILE_BYTES) continue
        buf = readFileSync(abs)
      } catch {
        continue
      }
      if (buf.includes(0)) continue
      const normalized = buf.toString('utf8').replace(/\r\n/g, '\n')
      let lines = normalized.split('\n').length
      if (normalized.endsWith('\n')) lines -= 1
      scanned += 1
      const matched =
        operator === 'gt' ? lines > value : operator === 'lt' ? lines < value : lines >= value
      if (matched) {
        items.push({
          rel,
          name,
          lines,
          size: info.size,
          mtime: Math.round(info.mtimeMs)
        })
        if (items.length >= MAX_LINE_MATCHES) {
          truncated = true
          break outer
        }
      }
    }
  }

  items.sort((a, b) =>
    a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' })
  )
  return { items, scanned, truncated }
}
