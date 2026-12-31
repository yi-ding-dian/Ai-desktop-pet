/**
 * Windows 命令沙箱运行时（2026-12-25）：AppContainer 探测 + 启动规格构建。
 *
 * Windows 没有 bubblewrap 这种命令行沙箱，这里用 Win32 AppContainer：
 *  - 固定 profile 名（AiDesktopPetAgentSandbox）→ 受限 SID；
 *  - 经 PowerShell helper（resources/sandbox/appcontainer-helper.ps1，内嵌 C# P/Invoke）
 *    创建 profile、icacls 授权目录、以 AppContainer 能力 CreateProcessW 启动 cmd；
 *  - 默认不授予任何网络能力（断网）；network=true 时授予 internetClient（S-1-15-3-1）；
 *  - 沙箱内 USERPROFILE/APPDATA/TEMP 重定向到 userData/agent-sandbox/win-home。
 *
 * 文件授权策略：工作区与沙箱 home 授 Modify；Electron/Node 所在目录 + PATH 中的
 * 工具链目录授 RX（首次递归 icacls /T，之后新文件靠目录 ACE 继承；已递归目录记在
 * userData/agent-sandbox/win-acl.json，删掉该文件可强制重授）。
 *
 * 注意：探测与授权必须在真实 Windows 环境验证；非 Windows 上 probe 直接不可用。
 */
import { app } from 'electron'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  WINDOWS_SANDBOX_PROFILE,
  buildWindowsSandboxEnv,
  collectWindowsReadOnlyDirs,
  type WindowsAclEntry,
  type WindowsSandboxConfig
} from './plan'
import type { SandboxSpawn } from '../tools/shell'

/** 探测超时（创建 profile + 授权临时目录 + 启动一次 cmd，通常 1–3 秒） */
const PROBE_TIMEOUT_MS = 25_000
/** 运行配置文件保留时长（清理旧的 run-*.json） */
const RUN_FILE_TTL_MS = 60 * 60 * 1000
/** ACL 递归授权缓存上限（防止无限增长） */
const MAX_ACL_CACHE = 200

let probed: boolean | null = null
let probeReason = ''

/** helper 脚本路径（dev: appPath/resources/sandbox；打包: resources/sandbox） */
export function windowsHelperPath(): string {
  const dir = app.isPackaged
    ? join(process.resourcesPath, 'sandbox')
    : join(app.getAppPath(), 'resources', 'sandbox')
  return join(dir, 'appcontainer-helper.ps1')
}

/** 探测 AppContainer 是否可用（结果缓存到进程结束；非 Windows 直接不可用） */
export function probeWindowsSandbox(): { available: boolean; reason: string } {
  if (probed !== null) return { available: probed, reason: probeReason }
  if (process.platform !== 'win32') {
    probed = false
    probeReason = '仅 Windows 支持 AppContainer 沙箱'
    return { available: false, reason: probeReason }
  }
  const helper = windowsHelperPath()
  if (!existsSync(helper)) {
    probed = false
    probeReason = `缺少 AppContainer helper 脚本（${helper}）`
    return { available: false, reason: probeReason }
  }
  try {
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-Probe'],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' }
    )
    if (result.error || result.status !== 0) {
      probed = false
      const detail = (
        result.error?.message ??
        (result.stderr && result.stderr.trim()) ??
        (result.stdout && result.stdout.trim()) ??
        ''
      )
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 300)
      probeReason = `AppContainer 探测失败${detail ? `：${detail}` : `（退出码 ${result.status ?? '?'}）`}`
      return { available: false, reason: probeReason }
    }
    probed = true
    probeReason = ''
    return { available: true, reason: '' }
  } catch (err) {
    probed = false
    probeReason = `AppContainer 探测异常：${(err as Error).message}`
    return { available: false, reason: probeReason }
  }
}

// ------------------------------------------------------------------ ACL 缓存

function aclCachePath(): string {
  return join(app.getPath('userData'), 'agent-sandbox', 'win-acl.json')
}

function loadAclCache(): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(aclCachePath(), 'utf8')) as { recursiveDone?: unknown }
    if (Array.isArray(raw?.recursiveDone)) {
      return new Set(raw.recursiveDone.filter((item): item is string => typeof item === 'string'))
    }
  } catch {
    /* 首次运行/文件损坏：空缓存（会重新做一次递归授权） */
  }
  return new Set()
}

function saveAclCache(cache: Set<string>): void {
  try {
    const file = aclCachePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ recursiveDone: [...cache].slice(-MAX_ACL_CACHE) }),
      'utf8'
    )
  } catch (err) {
    console.warn('[sandbox-win] ACL 缓存写入失败（下次会重新递归授权）：', (err as Error).message)
  }
}

function toAclEntries(
  dirs: string[],
  cache: Set<string>,
  marked: string[]
): WindowsAclEntry[] {
  return dirs.map((path) => {
    const key = path.toLowerCase()
    const recursive = !cache.has(key)
    if (recursive) marked.push(key)
    return { path, recursive }
  })
}

function pruneRunDir(dir: string): void {
  try {
    const now = Date.now()
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('run-') || !name.endsWith('.json')) continue
      const file = join(dir, name)
      try {
        if (now - statSync(file).mtimeMs > RUN_FILE_TTL_MS) rmSync(file, { force: true })
      } catch {
        /* 忽略单个文件 */
      }
    }
  } catch {
    /* 忽略清理失败 */
  }
}

/**
 * 构建 Windows 沙箱启动规格：写一份运行配置 JSON（命令原文不走命令行参数，
 * 避免 Windows 引号/元字符转义问题），由 PowerShell helper 读取并启动。
 * 不可用时返回 null（调用方退回宿主执行）。
 */
export function buildWindowsSpawn(
  command: string,
  cwd: string,
  mode: 'sandbox' | 'sandbox-net'
): SandboxSpawn | null {
  if (!probeWindowsSandbox().available) return null
  const base = join(app.getPath('userData'), 'agent-sandbox')
  const homeDir = join(base, 'win-home')
  const env = buildWindowsSandboxEnv(homeDir)
  const dirs = new Set<string>([...Object.values(env), base, join(base, 'win-run')])
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* 创建失败让后续执行暴露错误 */
    }
  }
  const runDir = join(base, 'win-run')
  pruneRunDir(runDir)

  const cache = loadAclCache()
  const marked: string[] = []
  const readWriteDirs = toAclEntries([cwd, homeDir], cache, marked)
  const readOnlyDirs = toAclEntries(
    collectWindowsReadOnlyDirs({
      execDir: dirname(process.execPath),
      pathEnv: process.env.Path ?? process.env.PATH,
      exists: (dir) => existsSync(dir),
      systemRoot: process.env.SystemRoot ?? process.env.windir
    }),
    cache,
    marked
  )
  if (marked.length > 0) {
    for (const key of marked) cache.add(key)
    saveAclCache(cache)
  }

  const config: WindowsSandboxConfig = {
    command,
    cwd,
    network: mode === 'sandbox-net',
    profileName: WINDOWS_SANDBOX_PROFILE,
    readWriteDirs,
    readOnlyDirs
  }
  const configPath = join(
    runDir,
    `run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  )
  try {
    writeFileSync(configPath, JSON.stringify(config), 'utf8')
  } catch (err) {
    console.warn('[sandbox-win] 写入运行配置失败：', (err as Error).message)
    return null
  }
  return {
    command: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      windowsHelperPath(),
      '-Config',
      configPath
    ],
    env
  }
}
