/**
 * 只读系统巡检用例（对齐 Python 端 application/system_service.py）：
 * inspect_system 的 op 分派、参数校验与格式化；只读、不执行用户命令。
 */
import os from 'node:os'
import {
  collectSystemInfo,
  listDrives,
  type DriveInfo,
  type SystemInfo
} from './info'
import {
  BadPathError,
  defaultTopRoot,
  largestFiles,
  topLevelUsage,
  type DirUsage,
  type FileUsage
} from './scan'
import {
  installedApps,
  listProcesses,
  listServices,
  QueryFailedError,
  startupItems
} from './procs'

export const MAX_OUTPUT_CHARS = 8000
export const OPS = [
  'system_info',
  'drives',
  'top_dirs',
  'largest_files',
  'startup_items',
  'installed_apps',
  'services',
  'processes'
]

export interface SystemServiceDeps {
  infoProvider?: () => SystemInfo
  driveProvider?: () => DriveInfo[]
  topProvider?: (
    root: string,
    options: { limit: number; budgetSeconds: number }
  ) => Promise<[DirUsage[], boolean]>
  largestProvider?: (
    root: string,
    options: { limit: number; budgetSeconds: number }
  ) => Promise<[FileUsage[], boolean]>
  startupProvider?: (env?: NodeJS.ProcessEnv) => Promise<Array<Record<string, string>>>
  appsProvider?: (limit?: number) => Promise<Array<Record<string, string>>>
  servicesProvider?: (limit?: number) => Promise<Array<Record<string, string>>>
  processesProvider?: (limit?: number) => Promise<Array<Record<string, unknown>>>
}

function textArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

function limitArg(args: Record<string, unknown>, fallback: number, maximum: number): number {
  const raw = args.limit
  let value = fallback
  if (raw !== undefined && raw !== null) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) value = Math.trunc(parsed)
  }
  return Math.max(1, Math.min(maximum, value))
}

export function formatBytes(size: number): string {
  let value = Math.max(0, Math.trunc(size))
  for (const unit of ['B', 'KB', 'MB', 'GB', 'TB']) {
    if (value < 1024 || unit === 'TB') {
      return unit === 'B' ? `${Math.trunc(value)} B` : `${value.toFixed(1)} ${unit}`
    }
    value /= 1024
  }
  return `${value.toFixed(1)} TB`
}

export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.trunc(seconds))
  const days = Math.floor(total / 86400)
  const remainderAfterDays = total % 86400
  const hours = Math.floor(remainderAfterDays / 3600)
  const minutes = Math.floor((remainderAfterDays % 3600) / 60)
  const parts: string[] = []
  if (days) parts.push(`${days} 天`)
  if (hours) parts.push(`${hours} 小时`)
  if (minutes || parts.length === 0) parts.push(`${minutes} 分钟`)
  return parts.join(' ')
}

function displayPath(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const text = String(raw ?? '')
  for (const key of ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot', 'WINDIR', 'HOME']) {
    const value = env[key]
    if (value && text.toLowerCase().startsWith(value.toLowerCase())) {
      return `%${key}%${text.slice(value.length)}`
    }
  }
  return text
}

function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit - 20)}\n…（输出已截断）`
}

export class SystemService {
  private readonly deps: Required<SystemServiceDeps>

  constructor(deps: SystemServiceDeps = {}) {
    this.deps = {
      infoProvider: deps.infoProvider ?? collectSystemInfo,
      driveProvider: deps.driveProvider ?? listDrives,
      topProvider: deps.topProvider ?? topLevelUsage,
      largestProvider: deps.largestProvider ?? largestFiles,
      startupProvider: deps.startupProvider ?? startupItems,
      appsProvider: deps.appsProvider ?? installedApps,
      servicesProvider: deps.servicesProvider ?? listServices,
      processesProvider: deps.processesProvider ?? listProcesses
    }
  }

  async inspectFromTool(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = textArg(args, 'op').toLowerCase()
    if (!OPS.includes(op)) {
      return {
        ok: false,
        code: 'system_bad_op',
        message: `要看什么系统信息？可用：${OPS.join('、')}`
      }
    }
    let text: string
    try {
      text = await this.dispatch(op, args)
    } catch (err) {
      if (err instanceof BadPathError) {
        return { ok: false, code: 'system_bad_path', message: err.message }
      }
      if (err instanceof QueryFailedError) {
        return { ok: false, code: 'system_query_failed', message: err.message }
      }
      console.error(`[local-server] 系统巡检失败：op=${op}`, (err as Error).message)
      return {
        ok: false,
        code: 'system_query_failed',
        message: '系统信息暂时读不到，等会儿再试好吗？'
      }
    }
    if (!text.trim()) {
      return {
        ok: false,
        code: 'system_empty',
        message: '没有读取到信息（可能没有权限，或当前系统不支持）。'
      }
    }
    return { ok: true, code: 'system_inspected', message: '看好了～', model_content: truncateOutput(text) }
  }

  private async dispatch(op: string, args: Record<string, unknown>): Promise<string> {
    if (op === 'system_info') return this.formatInfo(this.deps.infoProvider())
    if (op === 'drives') return this.formatDrives(this.deps.driveProvider())
    if (op === 'top_dirs') {
      const root = textArg(args, 'path') || defaultTopRoot()
      const [items, truncated] = await this.deps.topProvider(root, {
        limit: limitArg(args, 10, 30),
        budgetSeconds: 3.0
      })
      return this.formatTop(root, items, truncated)
    }
    if (op === 'largest_files') {
      const root = textArg(args, 'path') || os.homedir()
      const [items, truncated] = await this.deps.largestProvider(root, {
        limit: limitArg(args, 20, 50),
        budgetSeconds: 3.0
      })
      return this.formatLargest(root, items, truncated)
    }
    if (op === 'startup_items') return this.formatStartup(await this.deps.startupProvider())
    if (op === 'installed_apps') {
      return this.formatApps(await this.deps.appsProvider(limitArg(args, 100, 200)))
    }
    if (op === 'services') {
      return this.formatServices(await this.deps.servicesProvider(limitArg(args, 100, 200)))
    }
    if (op === 'processes') {
      return this.formatProcesses(await this.deps.processesProvider(limitArg(args, 30, 40)))
    }
    throw new BadPathError('不支持的系统查询')
  }

  private formatInfo(info: SystemInfo): string {
    const version = info.osVersion ? `${info.osName}（${info.osVersion}）` : info.osName
    const processor = info.processor ? `（${info.processor}）` : ''
    const memory = info.memoryTotal
      ? `总 ${formatBytes(info.memoryTotal)}，可用 ${formatBytes(info.memoryAvailable)}`
      : '未读取到'
    return [
      `系统：${version}`,
      info.cpuCount ? `CPU：${info.cpuCount} 核${processor}` : 'CPU：未读取到',
      `内存：${memory}`,
      `已开机：${formatDuration(info.uptimeSeconds)}`
    ].join('\n')
  }

  private formatDrives(drives: DriveInfo[]): string {
    if (drives.length === 0) return '没有读取到本地磁盘信息。'
    const lines = ['磁盘容量（本地磁盘）：']
    for (const drive of drives) {
      const percent = drive.total ? Math.round((drive.used * 100) / drive.total) : 0
      lines.push(
        `- ${drive.label} 总 ${formatBytes(drive.total)}，` +
          `可用 ${formatBytes(drive.free)}（已用 ${percent}%）`
      )
    }
    return lines.join('\n')
  }

  private formatTop(root: string, items: DirUsage[], truncated: boolean): string {
    if (items.length === 0) return '没有读取到目录内容（可能没有权限）。'
    const lines = [
      `${displayPath(root)} 下一级占用（按大小排序，最多 ${items.length} 项）：`
    ]
    for (const item of items) {
      const prefix = item.truncated ? '≥' : ''
      const suffix = item.isDir ? `（${item.files} 个文件）` : ''
      const name = item.name + (item.isDir ? '/' : '')
      lines.push(`- ${name}：${prefix}${formatBytes(item.size)}${suffix}`)
    }
    if (truncated) {
      lines.push('')
      lines.push('注：扫描达到时间/条目上限，数值可能不完整。')
    }
    return lines.join('\n')
  }

  private formatLargest(root: string, items: FileUsage[], truncated: boolean): string {
    if (items.length === 0) return '没有读取到文件（可能没有权限）。'
    const lines = [`${displayPath(root)} 下最大的 ${items.length} 个文件：`]
    for (const item of items) {
      lines.push(`- ${formatBytes(item.size)}  ${displayPath(item.path)}`)
    }
    if (truncated) {
      lines.push('')
      lines.push('注：扫描达到时间/条目上限，可能还有更大的文件未列出。')
    }
    return lines.join('\n')
  }

  private formatStartup(items: Array<Record<string, string>>): string {
    if (items.length === 0) return '没有读取到启动项（仅支持 Windows，或没有权限）。'
    const lines = ['启动项（只读）：']
    for (const item of items) {
      lines.push(`- ${item.name ?? ''}：${item.command ?? ''}（${item.source ?? ''}）`)
    }
    return lines.join('\n')
  }

  private formatApps(items: Array<Record<string, string>>): string {
    if (items.length === 0) return '没有读取到已安装程序（仅支持 Windows，或没有权限）。'
    const lines = [`已安装程序（${items.length} 项，只读）：`]
    for (const item of items) {
      const version = item.version ? ` ${item.version}` : ''
      const publisher = item.publisher ? `（${item.publisher}）` : ''
      lines.push(`- ${item.name ?? ''}${version}${publisher}`)
    }
    return lines.join('\n')
  }

  private formatServices(items: Array<Record<string, string>>): string {
    if (items.length === 0) return '没有读取到服务（仅支持 Windows，或没有权限）。'
    const lines = [`服务（${items.length} 项，只读）：`]
    for (const item of items) {
      const name = item.name ?? ''
      const display = item.display_name ?? ''
      const label = display ? `${display}（${name}）` : name
      lines.push(`- ${label}：${item.status ?? ''} / ${item.start_type ?? ''}`)
    }
    return lines.join('\n')
  }

  private formatProcesses(items: Array<Record<string, unknown>>): string {
    if (items.length === 0) return '没有读取到进程（可能没有权限）。'
    const lines = [`进程（按内存排序，共 ${items.length} 项；只读，不含命令行）：`]
    for (const item of items) {
      lines.push(
        `- ${String(item.name ?? '')}（PID ${Number(item.pid ?? 0)}）：` +
          `${formatBytes(Number(item.memory ?? 0))}`
      )
    }
    return lines.join('\n')
  }
}
