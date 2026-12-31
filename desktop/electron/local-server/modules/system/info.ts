/**
 * 只读系统信息（对齐 Python 端 modules/system/info.py）：系统版本、CPU、内存、开机时长、本地磁盘容量。
 */
import { statfsSync } from 'node:fs'
import os from 'node:os'

export interface SystemInfo {
  osName: string
  osRelease: string
  osVersion: string
  machine: string
  processor: string
  cpuCount: number
  memoryTotal: number
  memoryAvailable: number
  uptimeSeconds: number
}

export interface DriveInfo {
  label: string
  total: number
  used: number
  free: number
}

export function collectSystemInfo(): SystemInfo {
  const cpus = os.cpus()
  let osVersion = ''
  try {
    osVersion = typeof os.version === 'function' ? os.version() : ''
  } catch {
    osVersion = ''
  }
  return {
    osName: `${os.type()} ${os.release()}`.trim(),
    osRelease: os.release(),
    osVersion,
    machine: os.arch(),
    processor: cpus[0]?.model ?? os.arch(),
    cpuCount: cpus.length,
    memoryTotal: os.totalmem(),
    memoryAvailable: os.freemem(),
    uptimeSeconds: os.uptime()
  }
}

function driveUsage(root: string, label: string): DriveInfo[] {
  try {
    const stats = statfsSync(root)
    const total = Number(stats.blocks) * Number(stats.bsize)
    const free = Number(stats.bavail) * Number(stats.bsize)
    if (total <= 0) return []
    return [{ label, total, used: Math.max(0, total - free), free }]
  } catch {
    return []
  }
}

export function listDrives(): DriveInfo[] {
  if (process.platform === 'win32') {
    const drives: DriveInfo[] = []
    for (let code = 65; code <= 90; code += 1) {
      const letter = String.fromCharCode(code)
      drives.push(...driveUsage(`${letter}:\\`, `${letter}:`))
    }
    return drives.length > 0 ? drives : driveUsage('C:\\', 'C:')
  }
  return driveUsage('/', '/')
}
