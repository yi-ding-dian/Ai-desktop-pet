/**
 * MCP（Model Context Protocol）服务器配置（2026-12-26）。
 *
 * 配置落盘在 userData/mcp.json（与 config.toml 分开：MCP 服务器条目是用户可扩展的命令列表，
 * 带 env 等敏感字段，且由主进程直接读取/启动子进程，不经过后端配置服务）。
 *
 * 内置预设 `playwright`：运行时随应用打包（@playwright/mcp + playwright-core），
 * 由 Electron 以 Node 模式启动，不依赖用户电脑装 Node/npx；浏览器优先用系统 Chrome/Edge
 * （Windows 自带 Edge），否则用本机标准缓存里的 Chromium；都找不到时需下载（后续在设置里引导）。
 *
 * macOS 后续支持：lookup 里已留 darwin 分支位置（TODO）。
 * 本文件不 import electron，离线测试可直接引用。
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

export type McpTrust = 'allow' | 'confirm'

export interface McpServerConfig {
  id: string
  name: string
  /** 内置预设；目前只有 playwright */
  preset?: 'playwright'
  enabled: boolean
  /** 自动模式下是否免确认；其他模式（标准仍确认、计划拒绝、全自动放行）不受此项影响 */
  trust: McpTrust
  /** 自定义服务器：命令与参数（preset 时由主进程解析成内置运行时） */
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  /**
   * 只暴露这些 MCP 工具：
   * - 缺省（undefined）= 该服务器全部工具（兼容旧配置/手写配置）；
   * - 显式数组（含空数组 []）= 只放开名单里的工具；[] = 一个都不放开（2026-12-26）。
   */
  tools?: string[]
  /** 仅 playwright 预设：自定义浏览器可执行文件（缺省自动探测系统浏览器/本机缓存） */
  executablePath?: string
}

export interface McpConfig {
  enabled: boolean
  servers: McpServerConfig[]
}

/** 设置页展示用的工具摘要（MCP tools/list 里的 name + description） */
export interface McpToolSummary {
  name: string
  description?: string
}

export interface McpServerStatus {
  id: string
  name: string
  preset?: 'playwright'
  enabled: boolean
  trust: McpTrust
  running: boolean
  /** 当前已放开（按 tools 白名单过滤后）的工具名 */
  tools: string[]
  /** 该服务器全部可用工具（含描述；未连接且未缓存时为空数组），设置页展开配置用 */
  availableTools: McpToolSummary[]
  error?: string
}

/** Playwright 预设默认暴露的核心工具（6–8 个，schema 约占 1.5k–2.6k tokens，其余按需在配置里加） */
export const PLAYWRIGHT_DEFAULT_TOOLS = [
  'browser_navigate',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_wait_for',
  'browser_take_screenshot'
]

export const PLAYWRIGHT_DEFAULT_ARGS = ['--headless', '--isolated']

export function defaultMcpConfig(): McpConfig {
  return {
    enabled: true,
    servers: [
      {
        id: 'playwright',
        name: 'Playwright 浏览器',
        preset: 'playwright',
        enabled: true,
        trust: 'allow',
        args: [...PLAYWRIGHT_DEFAULT_ARGS],
        tools: [...PLAYWRIGHT_DEFAULT_TOOLS]
      }
    ]
  }
}

/** 服务器 id / 工具名清洗：只留 [a-zA-Z0-9_-]，与模型函数名规则一致 */
export function sanitizeSegment(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
  return out
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof k === 'string' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
      out[k] = String(v)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** 宽松归一化：坏条目丢弃/回退默认值，保证主进程不会被手改坏的 mcp.json 卡死 */
export function normalizeMcpConfig(raw: unknown): McpConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const enabled = obj.enabled !== false
  const list = Array.isArray(obj.servers) ? obj.servers : []
  const servers: McpServerConfig[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    const rawId = typeof s.id === 'string' && s.id.trim() ? s.id : typeof s.name === 'string' ? s.name : ''
    const id = sanitizeSegment(rawId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const preset = s.preset === 'playwright' ? 'playwright' : undefined
    const args = toStringArray(s.args)
    const tools = toStringArray(s.tools)
    servers.push({
      id,
      name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : id,
      ...(preset ? { preset } : {}),
      enabled: s.enabled !== false,
      trust: s.trust === 'allow' ? 'allow' : 'confirm',
      ...(typeof s.command === 'string' && s.command.trim() ? { command: s.command.trim() } : {}),
      ...(args ? { args } : {}),
      ...(toStringRecord(s.env) ? { env: toStringRecord(s.env) } : {}),
      ...(typeof s.cwd === 'string' && s.cwd.trim() ? { cwd: s.cwd.trim() } : {}),
      ...(tools ? { tools } : {}),
      ...(typeof s.executablePath === 'string' && s.executablePath.trim()
        ? { executablePath: s.executablePath.trim() }
        : {})
    })
  }
  return { enabled, servers }
}

/** 读取 mcp.json；文件不存在时生成默认（含 Playwright 预设）并返回 */
export function loadMcpConfig(configPath: string): { config: McpConfig; created: boolean; error?: string } {
  try {
    if (!existsSync(configPath)) {
      const config = defaultMcpConfig()
      saveMcpConfig(configPath, config)
      return { config, created: true }
    }
    const text = readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(text) as unknown
    return { config: normalizeMcpConfig(parsed), created: false }
  } catch (err) {
    // 语法损坏：不覆盖用户文件，退回默认（当前进程可用），错误给调用方记录
    return { config: defaultMcpConfig(), created: false, error: (err as Error).message }
  }
}

export function saveMcpConfig(configPath: string, config: McpConfig): void {
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8')
}

// ---------------------------------------------------------------- 浏览器探测

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function findInPath(names: string[]): string | null {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const name of names) {
    for (const dir of dirs) {
      const full = join(dir, name)
      if (isExecutable(full)) return full
    }
  }
  return null
}

function findExisting(candidates: string[]): string | null {
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

/** 扫描 Playwright 缓存目录里最新的完整 chromium（只依赖用户本机缓存结构，不依赖开发机路径） */
function findPlaywrightCachedChromium(): string | null {
  const cacheRoot = join(homedir(), '.cache', 'ms-playwright')
  if (!existsSync(cacheRoot)) return null
  try {
    const entries = readdirSync(cacheRoot)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    for (const entry of entries) {
      const hit = findExisting([
        join(cacheRoot, entry, 'chrome-linux64', 'chrome'),
        join(cacheRoot, entry, 'chrome-linux', 'chrome')
      ])
      if (hit) return hit
    }
  } catch {
    /* 目录不可读：忽略 */
  }
  return null
}

export interface DetectedBrowser {
  kind: 'browser' | 'executable'
  value: string
}

/**
 * 探测本机可用浏览器（Linux / Windows；macOS 后续支持留 TODO）。
 *  - 系统 Chrome/Edge 优先（Windows 基本自带 Edge，省掉浏览器下载）；
 *  - Linux 无系统 Chrome 时扫 Playwright 标准缓存里的 chromium；
 *  - 都没有返回 null，交给 Playwright MCP 默认逻辑（后续在设置里引导下载）。
 */
export function detectBrowser(platform: NodeJS.Platform = process.platform): DetectedBrowser | null {
  if (platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] ?? ''
    const edge = findExisting([
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData ? [join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : [])
    ])
    if (edge) return { kind: 'browser', value: 'msedge' }
    const chrome = findExisting([
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : [])
    ])
    if (chrome) return { kind: 'browser', value: 'chrome' }
    return null
  }
  if (platform === 'linux') {
    const chrome = findInPath(['google-chrome', 'google-chrome-stable'])
    if (chrome) return { kind: 'browser', value: 'chrome' }
    const chromium = findInPath(['chromium', 'chromium-browser'])
    if (chromium) return { kind: 'executable', value: chromium }
    const cached = findPlaywrightCachedChromium()
    if (cached) return { kind: 'executable', value: cached }
    return null
  }
  // macOS 后续支持：后续探测 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome 等，
  // 目前按平台降级为默认 chromium（Playwright MCP 自行处理）。
  return null
}

/** 解析 Playwright 预设最终启动参数：显式配置 > 系统浏览器/缓存探测 > 保持默认 */
export function playwrightArgsFor(
  server: McpServerConfig,
  platform: NodeJS.Platform = process.platform
): string[] {
  const base = server.args && server.args.length > 0 ? [...server.args] : [...PLAYWRIGHT_DEFAULT_ARGS]
  const hasBrowserFlag = base.some(
    (a) => a === '--browser' || a.startsWith('--browser=') || a === '--executable-path' || a.startsWith('--executable-path=')
  )
  if (hasBrowserFlag) return base
  if (server.executablePath) return [...base, '--executable-path', server.executablePath]
  const detected = detectBrowser(platform)
  if (!detected) return base
  return detected.kind === 'browser'
    ? [...base, '--browser', detected.value]
    : [...base, '--executable-path', detected.value]
}
