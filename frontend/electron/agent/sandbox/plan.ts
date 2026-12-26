/**
 * bash 沙箱纯逻辑（2026-12-25）：执行位置判定与 bubblewrap 参数构造。
 *
 * 不依赖 Electron / fs，便于 node 离线自测；运行时（探测 bwrap、准备缓存目录、
 * 持久化开关）在 ./index.ts。
 *
 * 沙箱边界：根只读、仅工作区可写、/tmp 独立、默认断网；家目录的缓存子目录
 * （~/.cache ~/.npm ~/.local ~/.config）绑到 userData 下的独立可写目录。
 * 已知限制：没有 X11/Wayland/DBus，GUI 程序需 outside 出沙箱。
 */
import type { BashSandboxMode } from '../types'

/** 沙箱运行时状态（开关 + 是否真的可用） */
export interface SandboxState {
  /** 设置里「命令沙箱」开关 */
  enabled: boolean
  /** Linux 且 bwrap 实际探测可用 */
  available: boolean
}

/** bash 提权参数（来自工具调用 args） */
export interface BashSandboxArgs {
  /** 沙箱内放行联网（默认断网；需要确认） */
  network?: boolean
  /** 离开沙箱在宿主执行（需要确认） */
  outside?: boolean
}

export interface CacheBind {
  /** 宿主侧沙箱缓存目录（userData/agent-sandbox/home/...） */
  host: string
  /** 沙箱内挂载到的真实路径（如 /home/xxx/.cache） */
  guest: string
  /** 只读挂载（--ro-bind；如宿主浏览器缓存，沙箱内可读不可改） */
  readOnly?: boolean
}

export interface BwrapOptions {
  command: string
  cwd: string
  network: boolean
  cacheBinds?: CacheBind[]
}

/** Windows 沙箱（AppContainer）目录授权条目（2026-12-25） */
export interface WindowsAclEntry {
  path: string
  /** 首次授权需递归（icacls /T）；之后新建文件靠目录 ACE 继承 */
  recursive: boolean
}

/** 传给 resources/sandbox/appcontainer-helper.ps1 -Config 的 JSON 结构 */
export interface WindowsSandboxConfig {
  command: string
  cwd: string
  network: boolean
  profileName: string
  readWriteDirs: WindowsAclEntry[]
  readOnlyDirs: WindowsAclEntry[]
}

/** 固定 AppContainer profile 名（helper 创建/按名派生 SID） */
export const WINDOWS_SANDBOX_PROFILE = 'AiDesktopPetAgentSandbox'

/**
 * Windows 沙箱内的 HOME / TEMP：重定向到 userData/agent-sandbox/win-home 下的
 * 独立目录（helper 已对其授权），不碰真实用户目录。
 */
export function buildWindowsSandboxEnv(homeDir: string): Record<string, string> {
  const appData = `${homeDir}\\AppData`
  const temp = `${homeDir}\\Temp`
  return {
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: `${appData}\\Roaming`,
    LOCALAPPDATA: `${appData}\\Local`,
    TEMP: temp,
    TMP: temp
  }
}

/**
 * Windows 只读工具链目录：Electron/Node 所在目录 + PATH 各目录（AppContainer 默认
 * 无法读用户/Program Files 下的工具链，需要逐个授权只读）。
 *
 * 过滤：只接受盘符绝对路径、跳过驱动器根与 Windows 系统目录（System32 /
 * SysWOW64 / WinSxS / Windows 本身——假定系统目录对 AppContainer 默认可读，
 * 递归授权太慢）；大小写不敏感去重；最多 32 项。
 */
export function collectWindowsReadOnlyDirs(options: {
  execDir: string
  pathEnv: string | undefined
  exists: (dir: string) => boolean
  systemRoot?: string
}): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const root = (options.systemRoot ?? 'C:\\Windows').trim().replace(/[\\/]+$/, '').toLowerCase()
  const skip = new Set([
    root,
    `${root}\\system32`,
    `${root}\\syswow64`,
    `${root}\\winsxs`,
    `${root}\\system32\\driverstore`
  ])
  const add = (raw: string): void => {
    const dir = raw.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '')
    if (!dir) return
    if (!/^[A-Za-z]:\\/.test(dir)) return
    if (/^[A-Za-z]:\\?$/.test(dir)) return
    const key = dir.toLowerCase()
    if (seen.has(key) || skip.has(key)) return
    let ok = false
    try {
      ok = options.exists(dir)
    } catch {
      ok = false
    }
    if (!ok) return
    seen.add(key)
    result.push(dir)
  }
  add(options.execDir)
  for (const dir of (options.pathEnv ?? '').split(';')) add(dir)
  return result.slice(0, 32)
}

/** 本次 bash 调用的实际执行位置（确认卡 / 轨迹 / 审计用）。 */
export function resolveBashSandbox(
  args: BashSandboxArgs,
  state: SandboxState
): BashSandboxMode {
  if (!state.enabled) return 'host'
  if (!state.available) return 'unavailable'
  if (args.outside === true) return 'host'
  if (args.network === true) return 'sandbox-net'
  return 'sandbox'
}

/** 是否在沙箱内执行（sandbox / sandbox-net）。 */
export function isSandboxedMode(mode: BashSandboxMode): boolean {
  return mode === 'sandbox' || mode === 'sandbox-net'
}

/** 是否请求了提权（联网 / 出沙箱）且沙箱确实生效——需要确认。 */
export function requestsElevation(args: BashSandboxArgs, state: SandboxState): boolean {
  if (!state.enabled || !state.available) return false
  return args.network === true || args.outside === true
}

/** 执行位置中文标签。 */
export function sandboxModeLabel(mode: BashSandboxMode): string {
  switch (mode) {
    case 'sandbox':
      return '沙箱内 · 断网'
    case 'sandbox-net':
      return '沙箱内 · 联网'
    case 'host':
      return '沙箱外（宿主）'
    case 'unavailable':
      return '沙箱不可用（宿主执行）'
  }
}

/**
 * bwrap 参数（不含 bwrap 本身）：根只读、工作区可写、/tmp 独立、默认断网。
 *
 * 顺序有讲究：先 --ro-bind / / 再挂 /dev /proc /tmp（覆盖只读根上的同名目录），
 * 最后绑缓存目录与工作区（工作区可能在缓存目录下，后绑的生效为可写）。
 * --unshare-cgroup-try 在旧内核上跳过而不是失败（bwrap 0.4+）。
 */
export function buildBwrapArgs(options: BwrapOptions): string[] {
  const args = [
    '--die-with-parent',
    '--new-session',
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
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try'
  ]
  if (!options.network) args.push('--unshare-net')
  for (const bind of options.cacheBinds ?? []) {
    args.push(bind.readOnly ? '--ro-bind' : '--bind', bind.host, bind.guest)
  }
  args.push(
    '--bind',
    options.cwd,
    options.cwd,
    '--chdir',
    options.cwd,
    '--',
    '/bin/bash',
    '-c',
    options.command
  )
  return args
}
