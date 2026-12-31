/**
 * 工作区文件写操作（2026-12-28）：文件标签页的拖入复制 / 右键复制粘贴 / 删除 / 重命名 / 新建。
 *
 * 规则：
 *  - 目标目录、被操作条目必须落在工作区内（rel 只允许相对路径；父目录 realpath 后仍在工作区内，
 *    不跟随最后一段符号链接，避免越界写/删）；
 *  - 复制源允许工作区外的绝对路径（来自系统拖入或应用内文件剪贴板），由用户手势产生；
 *  - 与目标同名时的策略：overwrite 覆盖 / rename 自动编号（保留扩展名） / skip 跳过；
 *  - 禁止把文件夹复制进它自己内部，也跳过源与目标完全相同的项；
 *  - 删除默认由调用方传入的 trash 函数移入回收站；force=true 时才磁盘彻底删除。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { isInsideRoot, resolveWorkspace, WorkspaceError } from './workspace'
import type {
  WorkspaceConflictMode,
  WorkspaceCopyConflictResult,
  WorkspaceCopyItemResult,
  WorkspaceCopyResult,
  WorkspaceCreateKind,
  WorkspaceEntryResult,
  WorkspaceTrashFailedItem,
  WorkspaceTrashResult
} from '../types'

/** 单次复制最多处理的源数量（防超大拖拽卡死） */
export const MAX_COPY_SOURCES = 100

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err ?? '操作失败')
}

/** 归一化工作区相对路径：统一正斜杠、去掉 '.' 段；拒绝绝对路径/.. /NUL */
function normalizeRel(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (typeof raw !== 'string') throw new WorkspaceError('路径无效')
  const text = raw.trim().replace(/\\/g, '/')
  if (!text || text === '.' || text === '/') return ''
  if (text.includes('\0')) throw new WorkspaceError('路径包含非法字符')
  if (text.startsWith('/') || text.startsWith('\\\\') || /^[a-zA-Z]:/.test(text)) {
    throw new WorkspaceError('路径超出工作区范围')
  }
  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new WorkspaceError('路径超出工作区范围')
    segments.push(segment)
  }
  return segments.join('/')
}

/** 校验并解析工作区内已存在的目录（realpath；越界 / 不存在 / 不是目录抛 WorkspaceError） */
function resolveWorkspaceDir(
  rawWorkspace: unknown,
  rawRel: unknown
): { root: string; rel: string; abs: string } {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const root = resolveWorkspace(rawWorkspace)
  const rel = normalizeRel(rawRel)
  if (!rel) return { root, rel, abs: root }
  let abs: string
  try {
    abs = realpathSync(join(root, ...rel.split('/')))
  } catch {
    throw new WorkspaceError('目录不存在或无法访问')
  }
  if (!isInsideRoot(root, abs)) throw new WorkspaceError('目录路径超出工作区范围')
  let isDir = false
  try {
    isDir = statSync(abs).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) throw new WorkspaceError('不是文件夹')
  return { root, rel, abs }
}

/**
 * 解析工作区内某个条目（不跟随最后一段符号链接，操作作用于条目本身）。
 * 返回 exists=false 表示路径合法但条目尚不存在（新建用）。
 */
function resolveWorkspaceEntry(
  root: string,
  rel: string
): { abs: string; exists: boolean; isDir: boolean } {
  const joined = join(root, ...rel.split('/'))
  let parentReal: string
  try {
    parentReal = realpathSync(dirname(joined))
  } catch {
    throw new WorkspaceError('所在目录不存在或无法访问')
  }
  if (!isInsideRoot(root, parentReal)) throw new WorkspaceError('路径超出工作区范围')
  const abs = join(parentReal, basename(joined))
  try {
    const info = lstatSync(abs)
    return { abs, exists: true, isDir: info.isDirectory() }
  } catch {
    return { abs, exists: false, isDir: false }
  }
}

/** 校验新建/重命名的单段名称 */
export function validateWorkspaceEntryName(raw: unknown): string {
  if (typeof raw !== 'string') throw new WorkspaceError('名称不能为空')
  const name = raw.trim()
  if (!name) throw new WorkspaceError('名称不能为空')
  if (name === '.' || name === '..') throw new WorkspaceError('名称不能是 . 或 ..')
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw new WorkspaceError('名称不能包含路径分隔符')
  }
  if (process.platform === 'win32' && /[<>:"|?*]/.test(name)) {
    throw new WorkspaceError('名称包含 Windows 不允许的字符')
  }
  if (name.length > 255) throw new WorkspaceError('名称过长')
  return name
}

/** 校验并归一化复制源：绝对路径、存在、非磁盘根（工作区外也允许，由用户手势产生） */
function normalizeCopySources(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new WorkspaceError('没有可复制的文件')
  const list = raw
    .slice(0, MAX_COPY_SOURCES)
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
  if (list.length === 0) throw new WorkspaceError('没有可复制的文件')
  const out: string[] = []
  for (const src of list) {
    if (src.includes('\0')) throw new WorkspaceError('来源路径包含非法字符')
    if (!isAbsolute(src)) throw new WorkspaceError('来源路径必须是绝对路径')
    if (parse(src).root === src) throw new WorkspaceError('不能复制磁盘根目录')
    let info: ReturnType<typeof lstatSync>
    try {
      info = lstatSync(src)
    } catch {
      throw new WorkspaceError(`来源不存在：${basename(src) || src}`)
    }
    if (!info) throw new WorkspaceError('来源不存在')
    out.push(src)
  }
  return out
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** 源与目标是否指向同一个路径（字面相同或 realpath 相同） */
function samePath(a: string, b: string): boolean {
  if (a === b) return true
  const ra = realpathOrNull(a)
  const rb = realpathOrNull(b)
  return ra !== null && rb !== null && ra === rb
}

/** 按「保留扩展名」生成不重名的名字：a.txt → a (1).txt（文件夹不带扩展名概念） */
function uniqueCopyTarget(dirAbs: string, name: string, isDir: boolean, reserved: Set<string>): string {
  const dot = isDir ? -1 : name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 1; i < 10000; i += 1) {
    const candidate = join(dirAbs, `${stem} (${i})${ext}`)
    if (!existsSync(candidate) && !reserved.has(candidate)) return candidate
  }
  throw new WorkspaceError('同名项过多，无法自动重命名')
}

function workspaceRel(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/')
}

/** 复制前预检重名冲突（与目标目录同名、且不是源自身路径的项） */
export function listWorkspaceCopyConflicts(
  rawWorkspace: unknown,
  rawDestRel: unknown,
  rawSources: unknown
): WorkspaceCopyConflictResult {
  try {
    const dest = resolveWorkspaceDir(rawWorkspace, rawDestRel)
    const sources = normalizeCopySources(rawSources)
    const conflicts: string[] = []
    const seen = new Set<string>()
    for (const src of sources) {
      const name = basename(src)
      const target = join(dest.abs, name)
      if (seen.has(name)) continue
      if (samePath(src, target)) continue
      if (existsSync(target)) {
        seen.add(name)
        conflicts.push(name)
      }
    }
    return { ok: true, conflicts }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

/** 复制源到工作区目标目录（拖入 / 粘贴共用）；返回逐项结果 */
export async function copyIntoWorkspace(
  rawWorkspace: unknown,
  rawDestRel: unknown,
  rawSources: unknown,
  rawMode: unknown
): Promise<WorkspaceCopyResult> {
  try {
    const dest = resolveWorkspaceDir(rawWorkspace, rawDestRel)
    const sources = normalizeCopySources(rawSources)
    const mode: WorkspaceConflictMode =
      rawMode === 'rename' || rawMode === 'skip' ? rawMode : 'overwrite'
    const reserved = new Set<string>()
    const items: WorkspaceCopyItemResult[] = []
    for (const src of sources) {
      const name = basename(src)
      try {
        const srcInfo = statSync(src) // 跟随链接判断是否为目录（防通过链接复制进自身内部）
        const srcIsDir = srcInfo.isDirectory()
        let target = join(dest.abs, name)
        if (samePath(src, target)) {
          items.push({ name, ok: false, skipped: true, error: '源和目标相同，已跳过' })
          continue
        }
        if (srcIsDir) {
          const srcReal = realpathOrNull(src) ?? src
          if (isInsideRoot(srcReal, dest.abs)) {
            items.push({ name, ok: false, error: '不能把文件夹复制到它自己里面' })
            continue
          }
        }
        if (existsSync(target)) {
          if (mode === 'skip') {
            items.push({ name, ok: false, skipped: true, error: '已存在同名项，已跳过' })
            continue
          }
          if (mode === 'rename') {
            target = uniqueCopyTarget(dest.abs, name, srcIsDir, reserved)
          } else {
            await rm(target, { recursive: true, force: true })
          }
        }
        await cp(src, target, {
          recursive: true,
          force: true,
          errorOnExist: false,
          preserveTimestamps: true
        })
        reserved.add(target)
        items.push({ name, ok: true, targetRel: workspaceRel(dest.root, target) })
      } catch (err) {
        items.push({ name, ok: false, error: errorText(err) })
      }
    }
    return { ok: true, items }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

/** 重命名工作区内条目（同目录改名；目标已存在时拒绝） */
export function renameWorkspaceEntry(
  rawWorkspace: unknown,
  rawRel: unknown,
  rawNewName: unknown
): WorkspaceEntryResult {
  try {
    if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
    const root = resolveWorkspace(rawWorkspace)
    const rel = normalizeRel(rawRel)
    if (!rel) throw new WorkspaceError('不能重命名工作区根目录')
    const entry = resolveWorkspaceEntry(root, rel)
    if (!entry.exists) throw new WorkspaceError('文件不存在或无法访问')
    const newName = validateWorkspaceEntryName(rawNewName)
    const oldName = basename(entry.abs)
    const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
    if (newName === oldName) return { ok: true, rel }
    const target = join(dirname(entry.abs), newName)
    if (existsSync(target)) return { ok: false, error: '同名文件或文件夹已存在' }
    renameSync(entry.abs, target)
    return { ok: true, rel: parentRel ? `${parentRel}/${newName}` : newName }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

/** 在工作区目录内新建文件或空文件夹 */
export function createWorkspaceEntry(
  rawWorkspace: unknown,
  rawParentRel: unknown,
  rawName: unknown,
  rawKind: unknown
): WorkspaceEntryResult {
  try {
    const kind: WorkspaceCreateKind = rawKind === 'dir' ? 'dir' : 'file'
    const dir = resolveWorkspaceDir(rawWorkspace, rawParentRel)
    const name = validateWorkspaceEntryName(rawName)
    const target = join(dir.abs, name)
    if (existsSync(target)) return { ok: false, error: '同名文件或文件夹已存在' }
    if (kind === 'dir') {
      // 同步建目录：避免与同目录并发的其他文件操作交错（体量很小）
      mkdirSync(target)
    } else {
      writeFileSync(target, '', { flag: 'wx' })
    }
    return { ok: true, rel: dir.rel ? `${dir.rel}/${name}` : name }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}

/**
 * 删除工作区条目：force=false 逐项移入系统回收站（trash 由调用方注入）；
 * 回收站不可用时不删任何文件，返回 failed + trashUnavailable 交前端二次确认；
 * force=true 才直接磁盘删除（不可恢复）。
 */
export async function trashWorkspaceEntries(
  rawWorkspace: unknown,
  rawRels: unknown,
  force: boolean,
  trash: (abs: string) => Promise<void>
): Promise<WorkspaceTrashResult> {
  try {
    if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
    const root = resolveWorkspace(rawWorkspace)
    if (!Array.isArray(rawRels)) throw new WorkspaceError('没有选择要删除的项')
    const rels = rawRels
      .slice(0, MAX_COPY_SOURCES)
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0)
    if (rels.length === 0) throw new WorkspaceError('没有选择要删除的项')

    const failed: WorkspaceTrashFailedItem[] = []
    for (const rawRel of rels) {
      let rel = rawRel
      try {
        rel = normalizeRel(rawRel)
        if (!rel) throw new WorkspaceError('不能删除工作区根目录')
        const entry = resolveWorkspaceEntry(root, rel)
        if (!entry.exists) throw new WorkspaceError('文件不存在或已被移走')
        if (force) {
          await rm(entry.abs, { recursive: true, force: true })
        } else {
          await trash(entry.abs)
        }
      } catch (err) {
        failed.push({ rel, error: errorText(err) })
      }
    }
    if (failed.length === 0) return { ok: true }
    if (force) {
      return {
        ok: false,
        error: `有 ${failed.length} 项删除失败：${failed[0]?.error ?? ''}`,
        failed
      }
    }
    return { ok: false, trashUnavailable: true, failed }
  } catch (err) {
    return { ok: false, error: errorText(err) }
  }
}
