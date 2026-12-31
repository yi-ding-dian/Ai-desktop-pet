/**
 * 目录占用统计与候选目标累加（对齐 Python 端 modules/disk/report/scan.py）：
 * 不跟随符号链接，带时间/条目预算；异步遍历避免阻塞 Electron 主线程。
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { makeTarget, type CleanupTarget } from './models'

export const MAX_ENTRIES_PER_DIR = 200_000
export const DEFAULT_DIR_CAP_SECONDS = 1.0

export async function directorySize(
  root: string,
  options: {
    deadlineMs: number
    maxEntries?: number
    nameFilter?: (name: string) => boolean
  }
): Promise<{ bytes: number; files: number; truncated: boolean }> {
  const maxEntries = options.maxEntries ?? MAX_ENTRIES_PER_DIR
  let total = 0
  let files = 0
  let entries = 0
  let truncated = false
  const stack = [root]
  while (stack.length > 0) {
    if (Date.now() >= options.deadlineMs || entries >= maxEntries) {
      truncated = true
      break
    }
    const current = stack.pop()!
    let dirents
    try {
      dirents = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of dirents) {
      entries += 1
      if (entries >= maxEntries || Date.now() >= options.deadlineMs) {
        truncated = true
        break
      }
      const full = path.join(current, entry.name)
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile()) {
          if (options.nameFilter && !options.nameFilter(entry.name)) continue
          const info = await fsp.lstat(full)
          total += info.size
          files += 1
        }
      } catch {
        continue
      }
    }
    if (truncated) break
  }
  return { bytes: total, files, truncated }
}

export async function existingDir(raw?: string | null): Promise<string> {
  if (!raw) return ''
  try {
    const info = await fsp.stat(raw)
    return info.isDirectory() ? raw : ''
  } catch {
    return ''
  }
}

export async function addDirTarget(
  targets: CleanupTarget[],
  label: string,
  targetPath: string | null | undefined,
  options: {
    cleanable: boolean
    note: string
    deadlineMs: number
    capSeconds?: number
    nameFilter?: (name: string) => boolean
    key?: string
  }
): Promise<void> {
  const directory = await existingDir(targetPath)
  if (!directory) return
  const cap = options.capSeconds ?? DEFAULT_DIR_CAP_SECONDS
  const result = await directorySize(directory, {
    deadlineMs: Math.min(options.deadlineMs, Date.now() + cap * 1000),
    nameFilter: options.nameFilter
  })
  targets.push(
    makeTarget({
      label,
      path: directory,
      size: result.bytes,
      files: result.files,
      cleanable: options.cleanable,
      note: options.note,
      truncated: result.truncated,
      key: options.key ?? '',
      kind: 'dir_contents',
      paths: [directory]
    })
  )
}

export async function addMultiDirTarget(
  targets: CleanupTarget[],
  label: string,
  paths: Array<string | null | undefined>,
  options: {
    cleanable: boolean
    note: string
    deadlineMs: number
    capPerDir?: number
    key?: string
  }
): Promise<void> {
  const directories: string[] = []
  for (const item of paths) {
    const dir = await existingDir(item)
    if (dir) directories.push(dir)
  }
  if (directories.length === 0) return
  let total = 0
  let files = 0
  let truncated = false
  const cap = options.capPerDir ?? 0.4
  for (const directory of directories) {
    if (Date.now() >= options.deadlineMs) {
      truncated = true
      break
    }
    const result = await directorySize(directory, {
      deadlineMs: Math.min(options.deadlineMs, Date.now() + cap * 1000)
    })
    total += result.bytes
    files += result.files
    truncated = truncated || result.truncated
  }
  targets.push(
    makeTarget({
      label,
      path: directories.slice(0, 3).join('、') + (directories.length > 3 ? ' 等' : ''),
      size: total,
      files,
      cleanable: options.cleanable,
      note: options.note,
      truncated,
      key: options.key ?? '',
      kind: 'dir_contents',
      paths: directories
    })
  )
}

export async function addFileTarget(
  targets: CleanupTarget[],
  label: string,
  filePath: string | null | undefined,
  options: { cleanable: boolean; note: string; key?: string }
): Promise<void> {
  if (!filePath) return
  let info
  try {
    info = await fsp.stat(filePath)
  } catch {
    return
  }
  if (!info.isFile()) return
  targets.push(
    makeTarget({
      label,
      path: filePath,
      size: info.size,
      files: 1,
      cleanable: options.cleanable,
      note: options.note,
      key: options.key ?? '',
      kind: 'files',
      paths: [filePath]
    })
  )
}

export async function addFileListTarget(
  targets: CleanupTarget[],
  label: string,
  files: string[],
  displayPath: string,
  options: { cleanable: boolean; note: string; key?: string }
): Promise<void> {
  const existing: string[] = []
  let total = 0
  for (const item of files) {
    try {
      const info = await fsp.stat(item)
      if (!info.isFile()) continue
      existing.push(item)
      total += info.size
    } catch {
      continue
    }
  }
  if (existing.length === 0) return
  targets.push(
    makeTarget({
      label,
      path: displayPath,
      size: total,
      files: existing.length,
      cleanable: options.cleanable,
      note: options.note,
      key: options.key ?? '',
      kind: 'files',
      paths: existing
    })
  )
}

export async function profileDirs(root: string, suffixes: string[]): Promise<string[]> {
  const result: string[] = []
  if (!root) return result
  let entries
  try {
    entries = await fsp.readdir(root, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    for (const suffix of suffixes) {
      const candidate = path.join(root, entry.name, suffix)
      try {
        if ((await fsp.stat(candidate)).isDirectory()) result.push(candidate)
      } catch {
        continue
      }
    }
  }
  return result
}
