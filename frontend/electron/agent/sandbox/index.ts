/**
 * bash 沙箱运行时（2026-12-25）：bwrap 探测、开关持久化、缓存目录准备。
 *
 * 开关双写与宠物跟随窗口一致：后端 config.toml `[agent].sandbox` 是配置真相源，
 * 设置窗保存时经 IPC 调 saveAgentSandboxEnabled 写 `userData/agent-sandbox.json`，
 * 启动时先读它（建 Agent 前就可能需要）。bwrap 不可用或非 Linux 时自动降级：
 * bash 照旧在宿主执行，策略与之前一致，轨迹里标 unavailable。
 */
import { app } from 'electron'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  buildBwrapArgs,
  type CacheBind,
  type SandboxState
} from './plan'
import { buildWindowsSpawn, probeWindowsSandbox } from './win32'
import type { SandboxSpawn } from '../tools/shell'

/** 当前开关（默认开；建任务前由 initAgentSandbox 读取持久化值） */
let enabled = true
/** bwrap 探测结果（null = 还没探测过；结果缓存到进程结束） */
let available: boolean | null = null
let unavailableReason = ''

function storePath(): string {
  return join(app.getPath('userData'), 'agent-sandbox.json')
}

/**
 * 探测沙箱后端是否真的可用（Linux: bwrap；Windows: AppContainer helper；
 * 结果缓存到进程结束）。其他平台直接不可用。
 */
function probe(): boolean {
  if (available !== null) return available
  if (process.platform === 'linux') {
    const result = spawnSync(
      'bwrap',
      [
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--unshare-pid',
        '--unshare-net',
        '--',
        '/bin/true'
      ],
      { timeout: 4000, windowsHide: true }
    )
    if (result.error || result.status !== 0) {
      available = false
      unavailableReason = result.error ? '未找到 bwrap' : `bwrap 探测失败（退出码 ${result.status}）`
    } else {
      available = true
    }
    return available
  }
  if (process.platform === 'win32') {
    const result = probeWindowsSandbox()
    available = result.available
    unavailableReason = result.reason
    return available
  }
  available = false
  unavailableReason = '当前平台不支持命令沙箱（仅 Linux / Windows）'
  return false
}

/** 后端名（日志用） */
function backendName(): string {
  if (process.platform === 'linux') return 'bwrap'
  if (process.platform === 'win32') return 'AppContainer'
  return 'sandbox'
}

/** 启动时读取持久化开关并探测沙箱后端（app ready 后调用） */
export function initAgentSandbox(): boolean {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as { enabled?: unknown }
    if (typeof raw?.enabled === 'boolean') enabled = raw.enabled
  } catch {
    /* 首次运行/文件损坏：保持默认 true */
  }
  const ok = probe()
  console.log(
    `[sandbox] 启动：开关=${enabled ? '开' : '关'} ${backendName()}=${
      ok ? '可用' : `不可用（${unavailableReason}）`
    }`
  )
  return enabled
}

/** 当前状态（策略与工具执行时实时读取，设置窗切换后下一次 bash 调用生效） */
export function getAgentSandboxState(): SandboxState {
  return { enabled, available: probe() }
}

/** 不可用原因（设置/日志用） */
export function getAgentSandboxUnavailableReason(): string {
  probe()
  return unavailableReason
}

/** 写入并更新开关（设置窗保存时经 IPC 调用） */
export function saveAgentSandboxEnabled(value: boolean): void {
  enabled = value
  try {
    writeFileSync(storePath(), JSON.stringify({ enabled: value }), 'utf8')
  } catch (err) {
    console.warn('[sandbox] 持久化失败（本次会话仍生效）：', err)
  }
}

/** 沙箱内可写的家目录缓存子目录 → userData 下的独立持久目录 */
const CACHE_SUBDIRS = ['.cache', '.npm', '.local', '.config']

function prepareCacheBinds(): CacheBind[] {
  const home = homedir()
  if (!home) return []
  const base = join(app.getPath('userData'), 'agent-sandbox', 'home')
  const binds: CacheBind[] = []
  for (const sub of CACHE_SUBDIRS) {
    const guest = join(home, sub)
    const host = join(base, sub.replace(/^\./, ''))
    try {
      mkdirSync(host, { recursive: true })
      // 目标路径必须在只读根上存在才能被 bind 覆盖；缺失时在真实家目录建空目录
      if (!existsSync(guest)) mkdirSync(guest, { recursive: true })
      binds.push({ host, guest })
    } catch {
      /* 创建失败就跳过该项（家目录不可写等） */
    }
  }
  // Playwright 浏览器缓存只读挂载：任务做界面验证时要能在沙箱里启动无头浏览器。
  // 沙箱内 ~/.cache 指向独立的 agent-sandbox/home/cache（上面刚 bind），宿主浏览器不在这里；
  // 先在该缓存目录里建挂载点，再把宿主 ~/.cache/ms-playwright 只读覆盖上去。
  try {
    const hostPlaywright = join(home, '.cache', 'ms-playwright')
    if (existsSync(hostPlaywright)) {
      const mountpoint = join(base, 'cache', 'ms-playwright')
      if (existsSync(join(base, 'cache'))) {
        mkdirSync(mountpoint, { recursive: true })
        binds.push({ host: hostPlaywright, guest: join(home, '.cache', 'ms-playwright'), readOnly: true })
      }
    }
  } catch {
    /* 挂载失败就跳过（没有浏览器时浏览器验证会失败，模型会如实说明） */
  }
  return binds
}

/** 构建沙箱启动参数（Linux bwrap / Windows AppContainer helper）；不可用返回 null（调用方退回宿主执行）。 */
export function buildBashSpawn(
  command: string,
  cwd: string,
  mode: 'sandbox' | 'sandbox-net'
): SandboxSpawn | null {
  if (!probe()) return null
  if (process.platform === 'win32') return buildWindowsSpawn(command, cwd, mode)
  return {
    command: 'bwrap',
    args: buildBwrapArgs({
      command,
      cwd,
      network: mode === 'sandbox-net',
      cacheBinds: prepareCacheBinds()
    })
  }
}
