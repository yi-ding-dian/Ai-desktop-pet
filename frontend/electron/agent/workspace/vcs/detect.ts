/**
 * 仓库类型识别（2026-12-31 移植自 svn-git src/vcs/detect.ts）：从目标路径向上查找 .svn / .git。
 * 同层两者都有时 .git 优先（与 svn-git 一致）。
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { VcsType } from '../../types'

export type { VcsType }

export interface RepoInfo {
  type: VcsType
  /** 仓库根（.git / .svn 所在目录）绝对路径 */
  root: string
  /** 传入的目录绝对路径（可能是仓库子目录） */
  cwd: string
}

/** 识别路径所在仓库；非仓库返回 null */
export function detectRepo(dir: string): RepoInfo | null {
  const abs = resolve(dir)
  let cur = abs
  for (;;) {
    if (existsSync(join(cur, '.git'))) return { type: 'git', root: cur, cwd: abs }
    if (existsSync(join(cur, '.svn'))) return { type: 'svn', root: cur, cwd: abs }
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}
