/**
 * 任务改动文件汇总（2026-12-27）：从任务步骤抽「这个任务改了哪些工作区文件」。
 *
 * 数据来源：步骤上的 fileChange（edit_file / write_file / delete_path，主进程在工具
 * 开始前记下，随步骤一起落盘）+ diff 摘要（+/- 行数）。只统计执行成功（status='done'）的步骤；
 * bash 里 mv/rm/sed 之类的改动不在统计内（工具改动口径，UI 上注明）。
 */
import type {
  AgentFileChangeKind,
  AgentStep,
  AgentStepDiff
} from '../../../../electron/ipc/channels'

/** 文件在本次任务里的最终变更状态（新建后又被改 → created；删了又写回 → 以最后一次为准） */
export type FileChangeStatus = AgentFileChangeKind

export interface FileChangeStepRef {
  stepId: string
  title: string
  /** 该步骤自身的操作类型（同一文件可能先新增再修改） */
  change: FileChangeStatus
  startedAt: number
  added: number
  deleted: number
  diff?: AgentStepDiff
}

export interface FileChangeEntry {
  /** 相对工作区路径（正斜杠） */
  path: string
  change: FileChangeStatus
  /** 本任务累计新增行数 */
  added: number
  /** 本任务累计删除行数 */
  deleted: number
  /** 涉及步骤（按发生顺序） */
  steps: FileChangeStepRef[]
}

export type FileChangeMap = Map<string, FileChangeEntry>

/** 统一变更路径写法（去掉 ./、反斜杠、重复斜杠） */
export function normalizeChangePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/** 步骤状态流转：同一文件多次改动时的最终状态 */
function nextStatus(previous: FileChangeStatus | undefined, kind: FileChangeStatus): FileChangeStatus {
  if (!previous) return kind
  if (kind === 'deleted') return 'deleted'
  if (kind === 'created') return 'created'
  // modified：新建过的文件保持 created；其余为 modified
  return previous === 'created' ? 'created' : 'modified'
}

/** 汇总任务步骤里所有成功的文件改动 */
export function collectFileChanges(steps: readonly AgentStep[]): FileChangeMap {
  const map: FileChangeMap = new Map()
  for (const step of steps) {
    if (step.kind !== 'tool' || step.status !== 'done') continue
    // 旧任务（2026-12-27 之前落盘的步骤）没有 fileChange：退回按 diff.path 记为「修改」
    const change = step.fileChange
    const rawPath = change?.path || step.diff?.path || ''
    if (!rawPath) continue
    const path = normalizeChangePath(rawPath)
    if (!path) continue
    const kind: FileChangeStatus = change?.change ?? 'modified'
    const added = step.diff?.added ?? 0
    const deleted = step.diff?.deleted ?? 0
    let entry = map.get(path)
    if (!entry) {
      entry = { path, change: kind, added: 0, deleted: 0, steps: [] }
      map.set(path, entry)
    }
    entry.change = nextStatus(entry.change, kind)
    entry.added += added
    entry.deleted += deleted
    entry.steps.push({
      stepId: step.id,
      title: step.title,
      change: kind,
      startedAt: step.startedAt,
      added,
      deleted,
      ...(step.diff ? { diff: step.diff } : {})
    })
  }
  return map
}

export interface FileChangeCounts {
  total: number
  created: number
  modified: number
  deleted: number
}

export function fileChangeCounts(map: FileChangeMap): FileChangeCounts {
  const counts: FileChangeCounts = { total: 0, created: 0, modified: 0, deleted: 0 }
  for (const entry of map.values()) {
    counts.total += 1
    counts[entry.change] += 1
  }
  return counts
}

/** 状态角标字母（沿用 svn/git 习惯） */
export function fileChangeLetter(kind: FileChangeStatus): string {
  if (kind === 'created') return 'A'
  if (kind === 'deleted') return 'D'
  return 'M'
}

/** 状态中文名 */
export function fileChangeLabel(kind: FileChangeStatus): string {
  if (kind === 'created') return '新增'
  if (kind === 'deleted') return '删除'
  return '修改'
}

/** 筛选条件：空集合 = 全部；否则命中任一状态即可 */
export function matchesChangeFilter(entry: FileChangeEntry, active: ReadonlySet<FileChangeStatus>): boolean {
  return active.size === 0 || active.has(entry.change)
}

/** 按筛选条件列出改动文件（按路径升序；未筛选时也排序便于浏览） */
export function listChangedFiles(map: FileChangeMap, active?: ReadonlySet<FileChangeStatus>): FileChangeEntry[] {
  const entries = [...map.values()].filter((entry) => !active || matchesChangeFilter(entry, active))
  entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))
  return entries
}

/** 目录相对路径 + 名称 → 相对工作区路径（正斜杠） */
export function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** 文件大小展示（B / KB / MB / GB；与 svn-git 的 formatFileSize 接近） */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 ? Math.round(value) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`
}

/** 修改时间展示：今年 M/D HH:mm，跨年 YYYY/M/D HH:mm；无效值返回 '—' */
export function formatMtime(ms: number, now = new Date()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const md = `${date.getMonth() + 1}/${date.getDate()}`
  return date.getFullYear() === now.getFullYear()
    ? `${md} ${time}`
    : `${date.getFullYear()}/${md} ${time}`
}

/** 目录展示名：路径最后一段（根目录用传入的 fallback） */
export function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, '')
  const index = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return index >= 0 ? clean.slice(index + 1) : clean
}

/** 相对工作区路径 → 绝对路径（分隔符跟工作区原样） */
export function toAbsPath(workspace: string, rel: string): string {
  if (!rel) return workspace
  const sep = workspace.includes('\\') ? '\\' : '/'
  const base = workspace.replace(/[\\/]+$/, '')
  return `${base}${sep}${rel.split('/').join(sep)}`
}

/** 变更树节点（过滤视图的树形按目录分组；目录节点不一定有 entry） */
export interface ChangeTreeNode {
  name: string
  /** 相对工作区路径 */
  path: string
  dir: boolean
  entry?: FileChangeEntry
  children?: ChangeTreeNode[]
}

/** 把改动文件列表按目录分组为树（目录在前、同类按名称自然排序；纯函数便于测试） */
export function buildChangeTree(entries: readonly FileChangeEntry[]): ChangeTreeNode[] {
  const roots: ChangeTreeNode[] = []
  const dirMap = new Map<string, ChangeTreeNode>()
  for (const entry of entries) {
    const segments = entry.path.split('/').filter(Boolean)
    if (segments.length === 0) continue
    let siblings = roots
    let prefix = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      const name = segments[index]
      prefix = prefix ? `${prefix}/${name}` : name
      let dirNode = dirMap.get(prefix)
      if (!dirNode) {
        dirNode = { name, path: prefix, dir: true, children: [] }
        dirMap.set(prefix, dirNode)
        siblings.push(dirNode)
      }
      siblings = dirNode.children as ChangeTreeNode[]
    }
    siblings.push({
      name: segments[segments.length - 1],
      path: entry.path,
      dir: false,
      entry
    })
  }
  const sortNodes = (nodes: ChangeTreeNode[]): void => {
    nodes.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
    for (const node of nodes) {
      if (node.children) sortNodes(node.children)
    }
  }
  sortNodes(roots)
  return roots
}
