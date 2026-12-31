/**
 * 文件标签的视图模型（2026-12-27）：把「目录列表」与「改动列表」统一成 FileItem，
 * 网格 / 列表 / 树三种视图只消费这一种结构（纯函数，便于离线测试）。
 */
import type { WorkspaceDirEntry, WorkspaceSearchItem } from '../../../../electron/ipc/channels'
import {
  baseName,
  joinRel,
  type FileChangeEntry,
  type FileChangeMap
} from './file-changes'

export interface FileItem {
  /** 相对工作区完整路径（正斜杠） */
  rel: string
  name: string
  /** 所在目录（过滤平铺模式展示用；目录浏览时为空串） */
  dir: string
  isDir: boolean
  size: number
  mtime: number
  isSymlink?: boolean
  linkBroken?: boolean
  /** 磁盘上已删除（只出现在改动平铺列表里） */
  deleted?: boolean
  /** 来自改动平铺列表（itemsFromChanges）：没有磁盘大小/修改时间，展示改用 ±行数（2026-12-27） */
  fromChanges?: boolean
  /** 本任务改动信息（文件未被本任务触及则 undefined） */
  change?: FileChangeEntry
  /**
   * 版本库角标（仅版本库改动模式设置）：空数组 = 干净显示 ✓；
   * 多码 = 目录聚合集合（文件只有自身状态码）；undefined = 非版本库模式不显示（2026-12-31）
   */
  vcsCodes?: string[]
  /** 版本库模式目录变更项数（子树内改动条目数，不含 ?/I/X；0/undefined 不显示数字徽标；2026-12-31） */
  vcsCount?: number
  /** 行数搜索结果：文件行数（展示「N 行」取代大小；2026-12-31） */
  lineCount?: number
}

/** 当前目录的原始条目 → FileItem（附带本任务改动状态） */
export function itemsFromEntries(
  entries: readonly WorkspaceDirEntry[],
  dir: string,
  changes: FileChangeMap
): FileItem[] {
  return entries.map((entry) => {
    const rel = joinRel(dir, entry.name)
    return {
      rel,
      name: entry.name,
      dir,
      isDir: entry.isDir,
      size: entry.size,
      mtime: entry.mtime,
      ...(entry.isSymlink ? { isSymlink: true } : {}),
      ...(entry.linkBroken ? { linkBroken: true } : {}),
      ...(changes.has(rel) ? { change: changes.get(rel) } : {})
    }
  })
}

/** 改动文件 → 平铺 FileItem（过滤视图用；删除的文件也列出来） */
export function itemsFromChanges(entries: readonly FileChangeEntry[]): FileItem[] {
  return entries.map((change) => {
    const index = change.path.lastIndexOf('/')
    const name = index >= 0 ? change.path.slice(index + 1) : change.path
    const dir = index >= 0 ? change.path.slice(0, index) : ''
    return {
      rel: change.path,
      name,
      dir,
      isDir: false,
      size: 0,
      mtime: 0,
      deleted: change.change === 'deleted',
      fromChanges: true,
      change
    }
  })
}

/** 搜索命中项 → 平铺 FileItem（附带本任务改动状态） */
export function itemsFromSearch(
  matches: readonly WorkspaceSearchItem[],
  changes: FileChangeMap
): FileItem[] {
  return matches.map((match) => {
    const index = match.rel.lastIndexOf('/')
    const dir = index >= 0 ? match.rel.slice(0, index) : ''
    return {
      rel: match.rel,
      name: match.name,
      dir,
      isDir: false,
      size: match.size,
      mtime: match.mtime,
      ...(match.isSymlink ? { isSymlink: true } : {}),
      ...(match.linkBroken ? { linkBroken: true } : {}),
      ...(changes.has(match.rel) ? { change: changes.get(match.rel) } : {})
    }
  })
}

/** 搜索结果按目录分组的树节点 */
export interface ItemTreeNode {
  name: string
  /** 相对工作区路径 */
  path: string
  dir: boolean
  item?: FileItem
  children?: ItemTreeNode[]
}

/** 把 FileItem 列表按目录分组为树（目录在前、同类按名称自然排序） */
export function buildItemTree(items: readonly FileItem[]): ItemTreeNode[] {
  const roots: ItemTreeNode[] = []
  const dirMap = new Map<string, ItemTreeNode>()
  for (const item of items) {
    const segments = item.rel.split('/').filter(Boolean)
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
      siblings = dirNode.children as ItemTreeNode[]
    }
    siblings.push({
      name: segments[segments.length - 1],
      path: item.rel,
      dir: false,
      item
    })
  }
  const sortNodes = (nodes: ItemTreeNode[]): void => {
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

export interface Crumb {
  label: string
  rel: string
}

/** 面包屑：根（工作区完整路径）+ 逐级目录 */
export function buildCrumbs(workspace: string, rel: string): Crumb[] {
  const crumbs: Crumb[] = [{ label: workspace || baseName(workspace), rel: '' }]
  let prefix = ''
  for (const segment of rel.split('/').filter(Boolean)) {
    prefix = prefix ? `${prefix}/${segment}` : segment
    crumbs.push({ label: segment, rel: prefix })
  }
  return crumbs
}

/** 上一级目录（根目录返回 null） */
export function parentRel(rel: string): string | null {
  if (!rel) return null
  const index = rel.lastIndexOf('/')
  return index >= 0 ? rel.slice(0, index) : ''
}
