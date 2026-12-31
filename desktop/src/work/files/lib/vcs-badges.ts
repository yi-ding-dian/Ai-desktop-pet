/**
 * 版本库浏览角标计算（2026-12-31，口径对齐 svn-git use-fs-status.ts / badges.tsx）：
 *
 *  - 文件：自身状态码；无状态条目 = 干净（显示绿色 ✓）；未跟踪 ? 也显示；
 *  - 目录：聚合子树里的版本库改动码（不含未跟踪 ? / 忽略 I / 外部 X）并排显示；
 *    整目录未版本化（自身 ?）优先显示 ?；聚合为空 = 干净 ✓；
 *  - 目录多码顺序沿用 svn-git CODES_ORDER：M / A / D / C / R / ! / U / ~。
 */
import type { VcsEntry } from '../../../../electron/ipc/channels'

export const VCS_DIR_CODE_ORDER = ['M', 'A', 'D', 'C', 'R', '!', 'U', '~']

export interface VcsBadgeIndex {
  byPath: Map<string, VcsEntry>
  /** 目录相对路径 → 子树内出现的改动码集合 */
  dirAgg: Map<string, Set<string>>
  /** 目录相对路径 → 子树内版本库改动条目数（不含 ?/I/X；对齐 svn-git 的 count 口径） */
  dirCount: Map<string, number>
}

export function buildVcsBadgeIndex(entries: readonly VcsEntry[]): VcsBadgeIndex {
  const byPath = new Map<string, VcsEntry>()
  const dirAgg = new Map<string, Set<string>>()
  const dirCount = new Map<string, number>()
  for (const entry of entries) {
    byPath.set(entry.path, entry)
    if (entry.code === '?' || entry.code === 'I' || entry.code === 'X') continue
    let index = entry.path.lastIndexOf('/')
    while (index > 0) {
      const dir = entry.path.slice(0, index)
      let set = dirAgg.get(dir)
      if (!set) {
        set = new Set()
        dirAgg.set(dir, set)
      }
      set.add(entry.code)
      dirCount.set(dir, (dirCount.get(dir) ?? 0) + 1)
      index = dir.lastIndexOf('/')
    }
  }
  return { byPath, dirAgg, dirCount }
}

/** 目录变更项数（子树内版本库改动条目数，不含 ?/I/X；文件返回 0） */
export function vcsCountForItem(index: VcsBadgeIndex, rel: string, isDir: boolean): number {
  return isDir ? (index.dirCount.get(rel) ?? 0) : 0
}

/** 条目角标码：空数组 = 干净 ✓；目录返回聚合多码；未跟踪返回 ['?'] */
export function vcsCodesForItem(index: VcsBadgeIndex, rel: string, isDir: boolean): string[] {
  const own = index.byPath.get(rel)
  if (!isDir) return own ? [own.code] : []
  // 目录整体未版本化 ? / 已忽略 I / 外部引用 X：是"目录整体"标记，优先展示且不被子项升级（对齐 svn-git）
  if (own && (own.code === '?' || own.code === 'I' || own.code === 'X')) return [own.code]
  const set = index.dirAgg.get(rel)
  if (!set) return own ? [own.code] : []
  const codes = VCS_DIR_CODE_ORDER.filter((code) => set.has(code))
  for (const code of set) if (!codes.includes(code)) codes.push(code)
  if (own && own.code !== '?' && own.code !== 'I' && own.code !== 'X' && !codes.includes(own.code)) {
    codes.push(own.code)
  }
  return codes
}
