/**
 * 记忆本路径安全（对齐 Python 端 modules/memory_book/paths.py）：归一化与"是否允许删除"判定。
 * 只做判定，不删除任何东西（删除由 Electron 主进程 shell.trashItem 执行）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getDataDir } from '../../shared/paths'

function isWindows(): boolean {
  return process.platform === 'win32'
}

/** 展开 ~ 与环境变量（$VAR / ${VAR}；Windows 另支持 %VAR%）。 */
export function expandPathText(raw: string): string {
  let text = String(raw ?? '').trim().replace(/^["']+|["']+$/g, '')
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = os.homedir() + text.slice(1)
  }
  text = text.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced, plain) => {
    const name = String(braced ?? plain)
    return process.env[name] ?? ''
  })
  if (isWindows()) {
    text = text.replace(/%([^%]+)%/g, (_match, name) => process.env[String(name)] ?? _match)
  }
  return text
}

/** 宽松 realpath：目标不存在时解析最长的已存在祖先，再拼回剩余部分。 */
export function realpathLoose(target: string): string {
  const absolute = path.resolve(target)
  try {
    return fs.realpathSync.native(absolute)
  } catch {
    /* 继续逐级向上 */
  }
  const parts: string[] = []
  let current = absolute
  while (true) {
    const parent = path.dirname(current)
    if (parent === current) return absolute
    parts.unshift(path.basename(current))
    current = parent
    try {
      const resolved = fs.realpathSync.native(current)
      return path.join(resolved, ...parts)
    } catch {
      continue
    }
  }
}

export function normalizePath(raw: string): string {
  const text = String(raw ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
  if (!text) throw new Error('路径不能为空')
  const expanded = expandPathText(text)
  if (!path.isAbsolute(expanded)) {
    throw new Error('请提供绝对路径（例如 D:\\项目 或 /home/me/项目）')
  }
  const resolved = realpathLoose(path.resolve(expanded))
  if (resolved.length > 1000) throw new Error('路径太长了')
  return resolved
}

export function normalizeExistingPath(raw: string): [string, boolean] {
  const target = normalizePath(raw)
  let info: fs.Stats
  try {
    info = fs.statSync(target)
  } catch {
    throw new Error('路径不存在（或磁盘未连接、没有权限）')
  }
  if (info.isDirectory()) return [target, true]
  if (info.isFile()) return [target, false]
  throw new Error('只支持普通文件或文件夹')
}

interface ProtectedEntry {
  path: string
  reason: string
  descendants: boolean
}

function comparable(value: string): string {
  return isWindows() ? value.toLowerCase() : value
}

function addEntry(
  entries: ProtectedEntry[],
  raw: string | undefined | null,
  reason: string,
  descendants: boolean
): void {
  if (!raw) return
  try {
    const resolved = comparable(realpathLoose(path.resolve(expandPathText(raw))))
    if (!entries.some((entry) => entry.path === resolved)) {
      entries.push({ path: resolved, reason, descendants })
    }
  } catch {
    /* ignore */
  }
}

function protectedEntries(): ProtectedEntry[] {
  const entries: ProtectedEntry[] = []
  const anchors = new Set([path.parse(process.cwd()).root, path.parse(os.homedir()).root])
  for (const anchor of anchors) {
    if (anchor) addEntry(entries, anchor, '这是磁盘/文件系统根目录', false)
  }
  const home = os.homedir()
  addEntry(entries, home, '这是用户主目录', false)
  addEntry(entries, path.dirname(home), '这是用户主目录的上级目录', false)
  if (isWindows()) {
    addEntry(entries, process.env.SystemRoot || process.env.windir, '这是 Windows 系统目录', true)
    addEntry(entries, process.env.ProgramFiles, '这是程序安装目录', true)
    addEntry(entries, process.env['ProgramFiles(x86)'], '这是程序安装目录', true)
    addEntry(entries, process.env.ProgramData, '这是系统数据目录', true)
  } else {
    for (const raw of [
      '/bin',
      '/sbin',
      '/usr',
      '/etc',
      '/var',
      '/boot',
      '/dev',
      '/proc',
      '/sys',
      '/lib',
      '/lib64'
    ]) {
      addEntry(entries, raw, '这是系统目录', true)
    }
  }
  addEntry(entries, getDataDir(), '这是小兔的数据目录', true)
  addEntry(entries, path.dirname(process.execPath), '这是小兔的程序目录', true)
  addEntry(entries, process.cwd(), '这是当前工作目录', false)
  return entries
}

function isRelativeTo(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function protectedReason(targetPath: string): string | null {
  let target: string
  try {
    target = comparable(realpathLoose(path.resolve(targetPath)))
  } catch {
    return '路径无法解析'
  }
  for (const entry of protectedEntries()) {
    if (target === entry.path) return entry.reason
    try {
      if (isRelativeTo(entry.path, target)) {
        return `删除它会连同受保护的「${entry.path}」一起删掉`
      }
      if (entry.descendants && isRelativeTo(target, entry.path)) return entry.reason
    } catch {
      continue
    }
  }
  return null
}

export function deletableBlockReason(targetPath: string): string | null {
  let info: fs.Stats
  try {
    info = fs.statSync(targetPath)
  } catch {
    return '路径不存在（或磁盘未连接、没有权限）'
  }
  if (!info.isFile() && !info.isDirectory()) return '只支持普通文件或文件夹'
  return protectedReason(targetPath)
}
