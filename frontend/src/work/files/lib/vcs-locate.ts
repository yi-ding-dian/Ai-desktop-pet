/**
 * 目录角标点击定位的候选计算（2026-12-31，对齐 svn-git /api/locate）：
 * 找该目录自身 + 子树中状态码匹配的条目，按 mtime 降序（最近修改的在前）；mtime 相同按路径升序稳定排序。
 */
import type { VcsEntry } from '../../../../electron/ipc/channels'

export function vcsLocateCandidates(entries: readonly VcsEntry[], dirRel: string, code: string): VcsEntry[] {
  if (!dirRel || !code) return []
  const prefix = dirRel + '/'
  return entries
    .filter((entry) => entry.code === code && (entry.path === dirRel || entry.path.startsWith(prefix)))
    .slice()
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0) || a.path.localeCompare(b.path, undefined, { numeric: true }))
}

/** 连续点击同一角标轮转：返回本次命中的下标并推进下一次（svn-git locateIdxRef 同款） */
export function nextLocateIndex(map: Map<string, number>, key: string, total: number): number {
  if (total <= 0) return -1
  const index = (map.get(key) ?? 0) % total
  map.set(key, index + 1)
  return index
}
