/**
 * 只读系统查询（对齐 Python 端 modules/system/windows.py）：
 * 启动项 / 已安装程序 / 服务 / 进程。固定 PowerShell 脚本（常量，不拼接用户输入），只读。
 */
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'

export class QueryFailedError extends Error {}

export const MAX_STARTUP_ITEMS = 100
export const MAX_INSTALLED_APPS = 200
export const MAX_SERVICES = 200
export const MAX_PROCESSES = 40

function truncate(value: unknown, limit = 300): string {
  const text = String(value ?? '').trim()
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

function isWindows(): boolean {
  return process.platform === 'win32'
}

function powershell(script: string, timeoutMs = 8000): Promise<string> {
  if (!isWindows()) return Promise.reject(new QueryFailedError('当前系统不支持读取这个信息'))
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const executable = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = truncate(stderr || err.message, 200)
          reject(new QueryFailedError(`系统查询失败：${detail || '未知错误'}`))
          return
        }
        resolve(String(stdout ?? ''))
      }
    )
  })
}

function jsonRows(raw: string): Array<Record<string, unknown>> {
  const text = (raw || '').trim()
  if (!text) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new QueryFailedError('系统查询结果解析失败')
  }
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (item): item is Record<string, unknown> =>
        typeof item === 'object' && item !== null && !Array.isArray(item)
    )
  }
  if (parsed && typeof parsed === 'object') return [parsed as Record<string, unknown>]
  return []
}

// ---------------------------------------------------------------- 启动项

const STARTUP_SCRIPT =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  "Get-CimInstance Win32_StartupCommand | Select-Object Name,Command,Location | ConvertTo-Json -Compress"

export async function startupItems(env: NodeJS.ProcessEnv = process.env): Promise<Array<Record<string, string>>> {
  if (!isWindows()) {
    // POSIX 上 Python 只读 APPDATA/ProgramData（通常不存在）→ 空
    void env
    return []
  }
  let rows: Array<Record<string, unknown>>
  try {
    rows = jsonRows(await powershell(STARTUP_SCRIPT))
  } catch {
    return []
  }
  const items: Array<Record<string, string>> = []
  for (const row of rows) {
    const name = truncate(row.Name, 120)
    if (!name) continue
    items.push({
      name,
      command: truncate(row.Command),
      source: truncate(row.Location || '启动项', 120)
    })
    if (items.length >= MAX_STARTUP_ITEMS) break
  }
  return items
}

// ---------------------------------------------------------------- 已安装程序

const APPS_SCRIPT =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  '$paths = @(' +
  "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
  "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'," +
  "'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'); " +
  'Get-ItemProperty $paths -ErrorAction SilentlyContinue | ' +
  'Where-Object { $_.DisplayName -and -not ($_.SystemComponent -eq 1) } | ' +
  "Select-Object DisplayName,DisplayVersion,Publisher,InstallLocation | ConvertTo-Json -Compress"

export async function installedApps(limit = MAX_INSTALLED_APPS): Promise<Array<Record<string, string>>> {
  if (!isWindows()) return []
  let rows: Array<Record<string, unknown>>
  try {
    rows = jsonRows(await powershell(APPS_SCRIPT))
  } catch {
    return []
  }
  const seen = new Set<string>()
  const result: Array<Record<string, string>> = []
  for (const row of rows) {
    const name = String(row.DisplayName ?? '').trim()
    if (!name) continue
    const version = String(row.DisplayVersion ?? '').trim()
    const key = `${name.toLowerCase()}|${version.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      name: truncate(name, 120),
      version: truncate(version, 60),
      publisher: truncate(row.Publisher ?? '', 120),
      location: truncate(row.InstallLocation ?? '')
    })
    if (result.length >= Math.max(1, limit)) break
  }
  return result
}

// ---------------------------------------------------------------- 服务

const SERVICES_SCRIPT =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  'Get-Service | Sort-Object DisplayName | ' +
  'Select-Object Name,DisplayName,' +
  "@{n='Status';e={$_.Status.ToString()}}," +
  "@{n='StartType';e={$_.StartType.ToString()}} | " +
  'ConvertTo-Json -Compress'

export async function listServices(limit = MAX_SERVICES): Promise<Array<Record<string, string>>> {
  const rows = jsonRows(await powershell(SERVICES_SCRIPT))
  const result: Array<Record<string, string>> = []
  for (const row of rows) {
    const name = String(row.Name ?? '').trim()
    if (!name) continue
    result.push({
      name: truncate(name, 120),
      display_name: truncate(row.DisplayName ?? '', 160),
      status: truncate(row.Status ?? '', 40),
      start_type: truncate(row.StartType ?? '', 40)
    })
    if (result.length >= Math.max(1, limit)) break
  }
  return result
}

// ---------------------------------------------------------------- 进程

const PROCESS_SCRIPT =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
  'Get-Process | Sort-Object WorkingSet64 -Descending | ' +
  "Select-Object -First 60 Id,ProcessName,@{n='Memory';e={$_.WorkingSet64}} | " +
  'ConvertTo-Json -Compress'

async function posixProcessRows(): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = []
  let pageSize = 4096
  try {
    pageSize = 4096
  } catch {
    pageSize = 4096
  }
  let names: string[]
  try {
    names = await fsp.readdir('/proc')
  } catch {
    return rows
  }
  for (const pidText of names) {
    if (!/^\d+$/.test(pidText)) continue
    let raw: string
    try {
      raw = await fsp.readFile(`/proc/${pidText}/stat`, 'utf-8')
    } catch {
      continue
    }
    const opening = raw.indexOf('(')
    const closing = raw.lastIndexOf(')')
    if (opening < 0 || closing <= opening) continue
    const name = raw.slice(opening + 1, closing)
    const fields = raw.slice(closing + 2).split(/\s+/)
    if (fields.length < 22) continue
    const rss = (Number.parseInt(fields[21], 10) || 0) * pageSize
    rows.push({ pid: Number(pidText), name, memory: Math.max(0, rss) })
  }
  rows.sort((a, b) => Number(b.memory ?? 0) - Number(a.memory ?? 0))
  return rows
}

export async function listProcesses(limit = MAX_PROCESSES): Promise<Array<Record<string, unknown>>> {
  let rows: Array<Record<string, unknown>>
  if (!isWindows()) {
    rows = await posixProcessRows()
  } else {
    try {
      rows = jsonRows(await powershell(PROCESS_SCRIPT))
    } catch {
      rows = []
    }
  }
  const result: Array<Record<string, unknown>> = []
  for (const row of rows) {
    const pid = Number.parseInt(String(row.Id ?? row.pid ?? 0), 10) || 0
    const name = String(row.ProcessName ?? row.name ?? '').trim()
    const memory = Number.parseInt(String(row.Memory ?? row.memory ?? 0), 10) || 0
    if (!name && pid <= 0) continue
    result.push({ pid, name: truncate(name, 120), memory })
    if (result.length >= Math.max(1, limit)) break
  }
  return result
}

void os
