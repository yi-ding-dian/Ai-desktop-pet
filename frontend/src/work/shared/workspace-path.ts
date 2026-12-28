/**
 * 工作区路径工具（2026-12-28，拖文件到任务侧栏生成工作区）：
 * 渲染侧没有 node:path，这里用纯字符串规则统一处理 Linux / Windows 路径。
 */

/** 文件页内部拖拽传递「目标工作区目录」的自定义 MIME（绝对路径） */
export const WORKSPACE_DIR_MIME = 'application/x-pet-workspace-dir'
/** 文件页内部拖拽传递原始条目（JSON：[{ abs, isDir }]；任务页拖入文件时同时作为附件用；2026-12-28） */
export const WORKSPACE_ITEMS_MIME = 'application/x-pet-drag-items'

/** 路径最后一段（目录名/文件名；根路径返回原样） */
export function baseNameOfPath(path: string): string {
  const clean = normalizeWorkspacePath(path)
  if (!clean) return ''
  if (clean === '/' || /^[A-Za-z]:[\\/]$/.test(clean)) return clean
  const index = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return index >= 0 ? clean.slice(index + 1) : clean
}

/** 归一路径用于比较（去掉首尾空白与末尾多余分隔符；根路径保持原样） */
export function normalizeWorkspacePath(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return ''
  const sep = trimmed.includes('\\') ? '\\' : '/'
  const stripped = trimmed.replace(/[\\/]+$/, '')
  if (!stripped) return sep
  if (/^[A-Za-z]:$/.test(stripped)) return `${stripped}${sep}`
  return stripped
}

/** 取路径所在目录（文件 → 父目录；根目录 → 自身；无目录前缀返回空串） */
export function dirOfPath(path: string): string {
  const trimmed = path.trim()
  if (!trimmed) return ''
  const noTrail = trimmed.replace(/[\\/]+$/, '')
  if (!noTrail) return trimmed
  const index = Math.max(noTrail.lastIndexOf('/'), noTrail.lastIndexOf('\\'))
  if (index < 0) return ''
  if (index === 0) return noTrail[0]
  const base = noTrail.slice(0, index)
  if (/^[A-Za-z]:$/.test(base)) return `${base}${noTrail[index]}`
  return base
}
