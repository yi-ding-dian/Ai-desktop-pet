/**
 * 可执行程序路径校验（对齐 Python 端 modules/memory_book/programs.py）：只做判定，不执行。
 */
import fs from 'node:fs'
import path from 'node:path'
import { expandPathText, normalizePath } from './paths'

const REJECTED_PREFIXES = ['/proc', '/sys', '/dev']
const WINDOWS_EXEC_EXTENSIONS = new Set(['.exe', '.com'])

function isWindows(): boolean {
  return process.platform === 'win32'
}

function specialPrefixReason(raw: string): string | null {
  const text = expandPathText(String(raw ?? '').trim().replace(/^["']+|["']+$/g, ''))
  if (!path.isAbsolute(text) || isWindows()) return null
  for (const prefix of REJECTED_PREFIXES) {
    if (text === prefix || text.startsWith(`${prefix}/`)) {
      return '不能把系统特殊目录里的文件登记为程序'
    }
  }
  return null
}

export function programBlockReason(raw: string): string | null {
  const special = specialPrefixReason(raw)
  if (special) return special
  let normalized: string
  try {
    normalized = normalizePath(raw)
  } catch (err) {
    return (err as Error).message
  }
  if (path.extname(normalized).toLowerCase() === '.desktop') {
    return '这是应用启动器文件，不是可执行程序；请填写真正的可执行文件路径'
  }
  let info: fs.Stats
  try {
    info = fs.statSync(normalized)
  } catch {
    return '程序不存在（或磁盘未连接、没有权限）'
  }
  if (info.isDirectory()) return '这是文件夹，不是可执行程序'
  if (!info.isFile()) return '只支持普通可执行文件'
  if (isWindows()) {
    if (!WINDOWS_EXEC_EXTENSIONS.has(path.extname(normalized).toLowerCase())) {
      return '在 Windows 上只支持 .exe / .com 程序'
    }
    return null
  }
  if ((info.mode & 0o111) === 0) {
    return '这个文件没有可执行权限（可以用 chmod +x 添加）'
  }
  return null
}

export function normalizeProgramPath(raw: string): string {
  const reason = programBlockReason(raw)
  if (reason) throw new Error(reason)
  return normalizePath(raw)
}

export function programOk(raw: string): boolean {
  return programBlockReason(raw) === null
}
