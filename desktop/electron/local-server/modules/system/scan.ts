/**
 * 只读目录扫描（对齐 Python 端 modules/system/scan.py）：一级目录占用、最大文件。
 * 只统计名字/大小，不读文件正文；带时间/条目预算；不跟随符号链接。
 */
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expandPathText } from '../memory-book/paths'

export const MAX_ENTRIES = 200_000
export const DEFAULT_BUDGET_SECONDS = 3.0

export class BadPathError extends Error {}

export interface DirUsage {
  name: string
  path: string
  size: number
  files: number
  isDir: boolean
  truncated: boolean
}

export interface FileUsage {
  path: string
  size: number
}

export async function resolveDirectory(raw: unknown): Promise<string> {
  const text = String(raw ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
  if (!text) throw new BadPathError('路径不能为空')
  if (text.includes('\0') || text.includes('\n') || text.includes('\r')) {
    throw new BadPathError('路径里有非法字符')
  }
  const expanded = expandPathText(text)
  if (!path.isAbsolute(expanded)) throw new BadPathError('请使用绝对路径')
  if (expanded.startsWith('\\\\') || expanded.startsWith('//')) {
    throw new BadPathError('暂不支持网络路径（UNC）')
  }
  let resolved: string
  try {
    resolved = await fsp.realpath(expanded)
  } catch (err) {
    throw new BadPathError(`路径不可用：${(err as Error).message}`)
  }
  try {
    const info = await fsp.stat(resolved)
    if (!info.isDirectory()) throw new BadPathError('这个路径不是文件夹，或者现在不可用')
  } catch (err) {
    if (err instanceof BadPathError) throw err
    throw new BadPathError('这个路径不是文件夹，或者现在不可用')
  }
  return resolved
}

export async function treeSize(
  root: string,
  deadlineMs: number,
  maxEntries = MAX_ENTRIES
): Promise<{ bytes: number; files: number; truncated: boolean }> {
  let total = 0
  let files = 0
  let entries = 0
  let truncated = false
  const stack = [root]
  while (stack.length > 0) {
    if (Date.now() >= deadlineMs || entries >= maxEntries) {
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
      if (entries >= maxEntries || Date.now() >= deadlineMs) {
        truncated = true
        break
      }
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      try {
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile()) {
          total += (await fsp.lstat(full)).size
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

export async function topLevelUsage(
  root: string,
  options: { limit?: number; budgetSeconds?: number } = {}
): Promise<[DirUsage[], boolean]> {
  const limit = options.limit ?? 10
  const budget = Math.max(0.5, options.budgetSeconds ?? DEFAULT_BUDGET_SECONDS)
  const directory = await resolveDirectory(root)
  const deadlineMs = Date.now() + budget * 1000
  const result: DirUsage[] = []
  let truncatedAny = false
  let dirents
  try {
    dirents = await fsp.readdir(directory, { withFileTypes: true })
  } catch (err) {
    throw new BadPathError(`读取目录失败：${(err as Error).message}`)
  }
  const perChild = Math.min(1.0, Math.max(0.3, (2.0 * budget) / Math.max(1, dirents.length)))
  for (const entry of dirents) {
    if (Date.now() >= deadlineMs) {
      truncatedAny = true
      break
    }
    if (entry.isSymbolicLink()) continue
    const full = path.join(directory, entry.name)
    try {
      if (entry.isDirectory()) {
        const tree = await treeSize(full, Math.min(deadlineMs, Date.now() + perChild * 1000))
        result.push({
          name: entry.name,
          path: full,
          size: tree.bytes,
          files: tree.files,
          isDir: true,
          truncated: tree.truncated
        })
      } else if (entry.isFile()) {
        const info = await fsp.lstat(full)
        result.push({
          name: entry.name,
          path: full,
          size: info.size,
          files: 1,
          isDir: false,
          truncated: false
        })
      }
    } catch {
      continue
    }
  }
  result.sort((a, b) => b.size - a.size)
  return [
    result.slice(0, Math.max(1, limit)),
    truncatedAny || result.some((item) => item.truncated)
  ]
}

export async function largestFiles(
  root: string,
  options: { limit?: number; budgetSeconds?: number } = {}
): Promise<[FileUsage[], boolean]> {
  const wanted = Math.max(1, options.limit ?? 20)
  const budget = Math.max(0.5, options.budgetSeconds ?? DEFAULT_BUDGET_SECONDS)
  const directory = await resolveDirectory(root)
  const deadlineMs = Date.now() + budget * 1000
  const top: FileUsage[] = []
  let entriesSeen = 0
  let truncated = false
  const stack = [directory]
  while (stack.length > 0) {
    if (Date.now() >= deadlineMs || entriesSeen >= MAX_ENTRIES) {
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
      entriesSeen += 1
      if (Date.now() >= deadlineMs || entriesSeen >= MAX_ENTRIES) {
        truncated = true
        break
      }
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      try {
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile()) {
          const size = (await fsp.lstat(full)).size
          if (top.length < wanted) {
            top.push({ path: full, size })
            top.sort((a, b) => a.size - b.size)
          } else if (size > top[0].size) {
            top[0] = { path: full, size }
            top.sort((a, b) => a.size - b.size)
          }
        }
      } catch {
        continue
      }
    }
    if (truncated) break
  }
  top.sort((a, b) => b.size - a.size)
  return [top, truncated]
}

export function defaultTopRoot(): string {
  if (process.platform === 'win32') return `${process.env.SystemDrive || 'C:'}\\`
  return os.homedir()
}
