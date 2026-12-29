/**
 * 任务页拖放识别（2026-12-28）：文件/文件夹拖到任务页（工作区行 / 空白区 / 左侧任务栏）
 * → 解析出工作区目录（文件夹本身或文件所在目录）+ 普通文件列表（作为草稿附件）。
 *
 * 支持两种来源：
 *  1. 文件标签页内部拖拽：自定义 MIME（WORKSPACE_ITEMS_MIME 原始条目 / WORKSPACE_DIR_MIME 目录）；
 *  2. 系统文件管理器：dataTransfer.files → filesBridge.pathFor 取本地路径，再校验目录/文件。
 * 注意：DataTransfer 在 drop 回调结束后会被清空——函数入口同步取出全部数据，再异步校验。
 */
import { filesBridge } from '../../modules/chat/file-support'
import { baseNameOfPath, dirOfPath, WORKSPACE_DIR_MIME, WORKSPACE_ITEMS_MIME } from '../shared/workspace-path'
import { agentBridge } from './agent-bridge'

export interface TaskDropResolved {
  /** 目标工作区目录（绝对路径；无法识别时为 null） */
  dir: string | null
  /** 目录名（草稿标题默认值） */
  title: string
  /** 拖入的普通文件绝对路径列表（作为附件添加到草稿） */
  files: string[]
  error: string | null
}

interface RawEntry {
  path: string
  isDir?: boolean
}

/** 拖拽内容是否可能被识别（Files 或文件页自定义 MIME；避免接管选中文本等普通拖拽） */
export function dragHasTaskDrop(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false
  const types = Array.from(dataTransfer.types ?? [])
  return (
    types.includes('Files') ||
    types.includes(WORKSPACE_DIR_MIME) ||
    types.includes(WORKSPACE_ITEMS_MIME)
  )
}

/** 同步取出拖拽原始条目（必须在 drop 回调的同步阶段执行） */
function extractEntries(dataTransfer: DataTransfer | null): RawEntry[] {
  if (!dataTransfer) return []
  const entries: RawEntry[] = []
  const itemsRaw = dataTransfer.getData(WORKSPACE_ITEMS_MIME)
  if (itemsRaw) {
    try {
      const parsed = JSON.parse(itemsRaw) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed.slice(0, 100)) {
          if (!item || typeof item !== 'object') continue
          const abs = (item as { abs?: unknown }).abs
          if (typeof abs !== 'string' || !abs.trim()) continue
          entries.push({
            path: abs.trim(),
            ...(typeof (item as { isDir?: unknown }).isDir === 'boolean'
              ? { isDir: (item as { isDir: boolean }).isDir }
              : {})
          })
        }
      }
    } catch {
      /* 自定义数据损坏：按无条目处理 */
    }
  }
  if (entries.length === 0) {
    const customDir = dataTransfer.getData(WORKSPACE_DIR_MIME)
    if (customDir.trim()) entries.push({ path: customDir.trim(), isDir: true })
  }
  if (entries.length === 0) {
    const bridge = filesBridge()
    for (const file of Array.from(dataTransfer.files ?? []).slice(0, 100)) {
      const path = bridge?.pathFor?.(file) ?? ''
      if (path.trim()) entries.push({ path: path.trim() })
    }
  }
  return entries
}

/** 拖拽里的原始本地路径（系统文件/文件夹 pathFor、文件页自定义 MIME）；保持顺序与重复项 */
export function extractDropPaths(dataTransfer: DataTransfer | null): string[] {
  return extractEntries(dataTransfer).map((entry) => entry.path)
}

export async function resolveTaskDrop(
  dataTransfer: DataTransfer | null
): Promise<TaskDropResolved> {
  const entries = extractEntries(dataTransfer)
  if (entries.length === 0) {
    return { dir: null, title: '', files: [], error: '没有识别到拖入的文件' }
  }
  const api = agentBridge()
  const files = filesBridge()
  const folders: string[] = []
  const filePaths: string[] = []
  for (const entry of entries) {
    if (entry.isDir !== false && api?.validateWorkspace) {
      try {
        const check = await api.validateWorkspace(entry.path)
        if (check.ok) {
          folders.push(check.path ?? entry.path)
          continue
        }
      } catch {
        /* 校验异常：继续按文件兜底 */
      }
    }
    if (entry.isDir === true) continue // 明确标记目录但校验失败：忽略
    if (!files?.stat) continue
    try {
      const info = await files.stat(entry.path)
      if (info) filePaths.push(info.path || entry.path)
    } catch {
      /* 无法读取：忽略该项 */
    }
  }
  const dir = folders[0] ?? (filePaths.length > 0 ? dirOfPath(filePaths[0]) : null)
  if (!dir) {
    return {
      dir: null,
      title: '',
      files: [],
      error: '无法识别拖入的文件（网页里的文件请先保存到本地）'
    }
  }
  return { dir, title: baseNameOfPath(dir) || '新任务', files: filePaths, error: null }
}
