/**
 * 磁盘体检数据模型（对齐 Python 端 modules/disk/report/models.py 与 scan.py 基础工具）。
 */

export interface DriveUsage {
  label: string
  total: number
  used: number
  free: number
}

export interface CleanupTarget {
  label: string
  path: string
  size: number
  files: number
  cleanable: boolean
  note: string
  truncated: boolean
  key: string
  kind: 'dir_contents' | 'files'
  paths: string[]
}

export interface DiskReport {
  drives: DriveUsage[]
  targets: CleanupTarget[]
  scan_seconds: number
}

export function formatBytes(size: number): string {
  let value = Math.max(0, Math.trunc(size))
  for (const unit of ['B', 'KB', 'MB', 'GB', 'TB']) {
    if (value < 1024 || unit === 'TB') {
      if (unit === 'B') return `${Math.trunc(value)} B`
      return `${value.toFixed(1)} ${unit}`
    }
    value /= 1024
  }
  return `${value.toFixed(1)} TB`
}

export function makeTarget(partial: Partial<CleanupTarget> & { label: string; path: string }): CleanupTarget {
  return {
    size: 0,
    files: 0,
    cleanable: false,
    note: '',
    truncated: false,
    key: '',
    kind: 'dir_contents',
    paths: [],
    ...partial
  }
}
