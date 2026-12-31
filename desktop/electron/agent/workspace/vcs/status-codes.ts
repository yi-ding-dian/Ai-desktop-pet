/**
 * 版本库状态码语义中心（2026-12-31 移植自 svn-git src/vcs/status-codes.ts）。
 * git porcelain / svn status --xml 共用同一套统一码：
 * M=修改 A=新增 D=删除 C=冲突 R=替换 !=缺失 ?=未版本化/未跟踪 ~=类型变更
 */

/** git 未合并（冲突）状态：porcelain v1 的两列组合，共 7 种（不能按单列拆，AA 不是新增） */
export const GIT_UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/** git porcelain 单列状态码 → 统一码 */
export function mapGitCode(x: string): string {
  switch (x) {
    case 'M':
    case 'T':
      return 'M'
    case 'A':
      return 'A'
    case 'D':
      return 'D'
    case '?':
      return '?'
    case 'U':
      return 'C'
    case 'R':
      return 'R'
    case 'C':
      return 'A'
    case '!':
      return '!'
    case 'I':
      return 'I'
    default:
      return ' '
  }
}

/** svn status --xml 的 item 单词 → 统一码 */
export const SVN_ITEM_MAP: Record<string, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  unversioned: '?',
  missing: '!',
  conflicted: 'C',
  replaced: 'R',
  external: 'X',
  ignored: 'I',
  incomplete: '!',
  obstructed: '~',
  merged: 'M'
}

/** 统一码中文名（详情/提示用） */
export function vcsCodeLabel(code: string): string {
  switch (code) {
    case 'M':
      return '修改'
    case 'A':
      return '新增'
    case 'D':
      return '删除'
    case 'C':
      return '冲突'
    case 'R':
      return '替换'
    case '!':
      return '缺失'
    case '~':
      return '类型变更'
    case '?':
      return '未跟踪'
    default:
      return '变更'
  }
}
