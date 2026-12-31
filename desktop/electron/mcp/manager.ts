/**
 * MCP 服务器管理器（2026-12-26）：配置加载、按需启动/复用子进程、工具发现、调用路由。
 *
 * 生命周期：
 *  - 主进程启动时 init（配置路径 / 内置 Playwright 运行时路径 / 用 Electron 当 Node 启动）
 *  - 任务建 Agent 时 getAgentTools()：只启动已启用且当前任务需要的 server，拉取 tools/list，
 *    按白名单过滤后适配成 pi-agent-core 的 AgentTool（见 tools.ts）
 *  - 工具调用由 tools.ts 回到 callTool()：按 agent 工具名找回 server/tool，必要时重连
 *  - 设置保存 / 应用退出时关闭所有子进程
 *
 * 不 import electron（离线测试可直接构造/初始化）；electron 相关路径在 mcp/index.ts 注入。
 */
import { existsSync } from 'node:fs'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { McpStdioClient, type McpCallResult, type McpToolInfo } from './client'
import {
  loadMcpConfig,
  normalizeMcpConfig,
  playwrightArgsFor,
  saveMcpConfig,
  type McpConfig,
  type McpServerConfig,
  type McpServerStatus,
  type McpToolSummary
} from './config'
import { buildMcpAgentTool, mcpAgentToolName } from './tools'

export interface McpInitOptions {
  configPath: string
  /** 内置 Playwright MCP 入口 cli.js 的路径（打包后 resources/mcp/...，开发时 node_modules/...） */
  playwrightCliPath: string
  /** 运行内置 MCP 的 Node 可执行文件（Electron 下是 process.execPath） */
  nodeCommand: string
  /** 附加到内置进程的环境变量（Electron 下 { ELECTRON_RUN_AS_NODE: '1' }） */
  nodeEnv?: Record<string, string>
  /** 内置 Playwright MCP 的工作目录（避免 .playwright-mcp 产物落进应用/项目目录；缺省继承主进程 cwd） */
  builtinCwd?: string
}

interface ToolBinding {
  serverId: string
  serverName: string
  toolName: string
  trust: 'allow' | 'confirm'
}

export interface SpawnSpec {
  command: string
  args: string[]
  env?: Record<string, string>
  cwd?: string
}

export class McpManager {
  private options: McpInitOptions | null = null
  private config: McpConfig = { enabled: false, servers: [] }
  private loaded = false
  private clients = new Map<string, McpStdioClient>()
  private connecting = new Map<string, Promise<void>>()
  private bindings = new Map<string, ToolBinding>()
  private serverErrors = new Map<string, string>()
  /** 每个 server 最近一次 tools/list 的全部工具（含描述；设置页展开配置用；reload 时清空） */
  private availableTools = new Map<string, McpToolSummary[]>()

  init(options: McpInitOptions): void {
    this.options = options
    this.loaded = false
    this.closeAllClientsSync()
    this.ensureConfigLoaded()
  }

  isInitialized(): boolean {
    return this.options !== null
  }

  private ensureConfigLoaded(): McpConfig {
    if (this.loaded) return this.config
    if (!this.options) {
      this.config = { enabled: false, servers: [] }
      this.loaded = true
      return this.config
    }
    const result = loadMcpConfig(this.options.configPath)
    if (result.error) {
      console.warn('[mcp] 读取 mcp.json 失败，使用默认配置：', result.error)
    }
    this.config = result.config
    this.loaded = true
    return this.config
  }

  getConfig(): McpConfig {
    return this.ensureConfigLoaded()
  }

  /** 保存配置并断开现有连接（下一次任务/状态检测时按新配置重连） */
  setConfig(raw: unknown): { ok: boolean; config?: McpConfig; error?: string } {
    const normalized = normalizeMcpConfig(raw)
    try {
      if (!this.options) return { ok: false, error: 'MCP 管理器尚未初始化' }
      saveMcpConfig(this.options.configPath, normalized)
      this.config = normalized
      this.loaded = true
      this.reload()
      return { ok: true, config: normalized }
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }
  }

  /** 断开所有连接与绑定缓存（不删除配置文件） */
  reload(): void {
    this.closeAllClientsSync()
    this.bindings.clear()
    this.serverErrors.clear()
    this.availableTools.clear()
    this.connecting.clear()
  }

  /** 解析出启动参数；内置 Playwright 用 Electron 的 Node 模式 + 打包的 cli.js */
  resolveSpawn(server: McpServerConfig): SpawnSpec {
    if (server.preset === 'playwright') {
      const options = this.options
      if (!options) throw new Error('MCP 管理器尚未初始化')
      if (!options.playwrightCliPath || !existsSync(options.playwrightCliPath)) {
        throw new Error('内置 Playwright MCP 运行时不存在（请重新构建/安装应用）')
      }
      return {
        command: options.nodeCommand,
        args: [options.playwrightCliPath, ...playwrightArgsFor(server)],
        env: options.nodeEnv,
        cwd: server.cwd ?? options.builtinCwd
      }
    }
    if (!server.command) throw new Error(`MCP 服务器「${server.name}」缺少 command`)
    return { command: server.command, args: server.args ?? [], env: server.env, cwd: server.cwd }
  }

  private async ensureClient(server: McpServerConfig): Promise<McpStdioClient> {
    const existing = this.clients.get(server.id)
    if (existing?.alive) return existing
    const inFlight = this.connecting.get(server.id)
    if (inFlight) {
      await inFlight
      const client = this.clients.get(server.id)
      if (client?.alive) return client
    }
    const promise = (async () => {
      const spec = this.resolveSpawn(server)
      const client = new McpStdioClient({
        command: spec.command,
        args: spec.args,
        env: spec.env,
        cwd: spec.cwd,
        label: `mcp:${server.id}`,
        onClose: () => {
          if (this.clients.get(server.id) === client) this.clients.delete(server.id)
        }
      })
      await client.start()
      this.clients.set(server.id, client)
      this.serverErrors.delete(server.id)
    })()
    this.connecting.set(server.id, promise)
    try {
      await promise
    } catch (err) {
      this.serverErrors.set(server.id, (err as Error).message)
      throw err
    } finally {
      this.connecting.delete(server.id)
    }
    const client = this.clients.get(server.id)
    if (!client) throw new Error(`MCP 服务器「${server.name}」连接失败`)
    return client
  }

  /** 按白名单过滤：缺省 tools = 全部；显式 [] = 一个都不放开 */
  private toolsForServer(server: McpServerConfig, tools: McpToolInfo[]): McpToolInfo[] {
    if (server.tools === undefined) return tools
    const allow = new Set(server.tools)
    return tools.filter((tool) => allow.has(tool.name))
  }

  /** 记录完整工具列表（含描述）供设置页展示；返回摘要数组 */
  private rememberTools(serverId: string, tools: McpToolInfo[]): McpToolSummary[] {
    const summaries: McpToolSummary[] = tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {})
    }))
    this.availableTools.set(serverId, summaries)
    return summaries
  }

  /**
   * 为当前任务生成 MCP AgentTool 列表：
   *  - 总开关关闭 → 空；服务器禁用 → 跳过；
   *  - 连接失败不阻断任务（记错误并跳过该 server，后续状态接口可见）；
   *  - 成功时登记 agentToolName → server/tool 绑定，供策略（trust）、调用、描述使用。
   */
  async getAgentTools(): Promise<AgentTool[]> {
    const config = this.ensureConfigLoaded()
    this.bindings.clear()
    if (!config.enabled) return []
    const tools: AgentTool[] = []
    for (const server of config.servers) {
      if (!server.enabled) continue
      try {
        const client = await this.ensureClient(server)
        const all = await client.listTools()
        this.rememberTools(server.id, all)
        const list = this.toolsForServer(server, all)
        for (const tool of list) {
          const agentName = mcpAgentToolName(server.id, tool.name)
          this.bindings.set(agentName, {
            serverId: server.id,
            serverName: server.name,
            toolName: tool.name,
            trust: server.trust
          })
          tools.push(
            buildMcpAgentTool({
              agentName,
              serverId: server.id,
              serverName: server.name,
              toolName: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              callTool: (name, args, signal) => this.callTool(name, args, signal)
            })
          )
        }
      } catch (err) {
        const message = (err as Error).message || String(err)
        this.serverErrors.set(server.id, message)
        console.warn(`[mcp] 服务器「${server.name}」不可用：${message}`)
      }
    }
    return tools
  }

  /** 工具权限策略用：取某个 agent 工具名对应的信任级别与显示名（未注册返回 undefined） */
  trustForTool(agentToolName: string): { trust: 'allow' | 'confirm'; label: string } | undefined {
    const binding = this.bindings.get(agentToolName)
    if (!binding) return undefined
    return { trust: binding.trust, label: `${binding.serverName} · ${binding.toolName}` }
  }

  /** 执行一次 MCP 工具调用（按绑定找到 server/tool；连接丢失时自动重连一次） */
  async callTool(agentToolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const binding = this.bindings.get(agentToolName)
    if (!binding) throw new Error(`MCP 工具不可用：${agentToolName}`)
    const config = this.ensureConfigLoaded()
    const server = config.servers.find((item) => item.id === binding.serverId)
    if (!server || !server.enabled || !config.enabled) {
      throw new Error(`MCP 服务器「${binding.serverName}」未启用`)
    }
    const client = await this.ensureClient(server)
    return client.callTool(binding.toolName, args ?? {}, signal)
  }

  /** 设置页/状态查询：connect=true 时主动连接并拉取工具列表；onlyServerId 指定时只连该服务器（允许未启用时预览工具） */
  async getStatus(connect: boolean, onlyServerId?: string): Promise<McpServerStatus[]> {
    const config = this.ensureConfigLoaded()
    const out: McpServerStatus[] = []
    for (const server of config.servers) {
      let available = this.availableTools.get(server.id) ?? []
      let error = this.serverErrors.get(server.id)
      const shouldConnect = connect && (onlyServerId ? server.id === onlyServerId : config.enabled && server.enabled)
      if (shouldConnect) {
        try {
          const client = await this.ensureClient(server)
          available = this.rememberTools(server.id, await client.listTools())
          error = undefined
        } catch (err) {
          error = (err as Error).message || String(err)
        }
      }
      // 当前已放开的工具：按白名单从全部工具里过滤（未连接且无缓存时为空）
      const exposedNames =
        server.tools === undefined
          ? available.map((tool) => tool.name)
          : available.filter((tool) => new Set(server.tools).has(tool.name)).map((tool) => tool.name)
      out.push({
        id: server.id,
        name: server.name,
        ...(server.preset ? { preset: server.preset } : {}),
        enabled: server.enabled,
        trust: server.trust,
        running: this.clients.has(server.id),
        tools: exposedNames,
        availableTools: available,
        ...(error ? { error } : {})
      })
    }
    return out
  }

  private closeAllClientsSync(): void {
    for (const client of this.clients.values()) {
      try {
        client.killNow()
      } catch {
        /* ignore */
      }
    }
    this.clients.clear()
  }

  /** 应用退出时调用（同步杀子进程，避免阻塞退出） */
  shutdown(): void {
    this.closeAllClientsSync()
    this.bindings.clear()
    this.connecting.clear()
  }
}

/** 全局单例（主进程/任务 service 共用） */
export const mcpManager = new McpManager()
