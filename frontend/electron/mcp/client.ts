/**
 * MCP stdio 客户端（2026-12-26）：JSON-RPC 2.0，按行分隔消息。
 *
 * 只实现任务模式需要的子集：initialize / notifications/initialized / tools/list / tools/call。
 * 不依赖 @modelcontextprotocol/sdk（少一个运行时依赖）：协议层就是换行分隔 JSON。
 *
 * 进程由本模块 spawn（shell:false），stdout 逐行解析 JSON-RPC 响应，stderr 留尾部用于报错。
 * 超时/进程退出/中止都会让挂起的调用 reject，不会让任务无限等待。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface McpContentBlock {
  type?: string
  text?: string
  data?: string
  mimeType?: string
  [key: string]: unknown
}

export interface McpCallResult {
  content?: McpContentBlock[]
  isError?: boolean
  [key: string]: unknown
}

export interface McpClientOptions {
  command: string
  args: string[]
  env?: Record<string, string>
  cwd?: string
  /** 日志/错误前缀（如 mcp:playwright） */
  label: string
  onClose?: () => void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  method: string
}

const INIT_TIMEOUT_MS = 20_000
const LIST_TIMEOUT_MS = 20_000
const CALL_TIMEOUT_MS = 120_000

export class McpStdioClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private buffer = ''
  private stderrTail: string[] = []
  private closing = false
  private closed = false
  private initialized = false

  constructor(private readonly options: McpClientOptions) {}

  get label(): string {
    return this.options.label
  }

  get alive(): boolean {
    return this.child !== null && !this.closed
  }

  async start(): Promise<void> {
    if (this.child) return
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...(this.options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true
    })
    this.child = child
    this.closed = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onData(chunk))
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue
        this.stderrTail.push(line.trim().slice(0, 500))
      }
      if (this.stderrTail.length > 40) this.stderrTail.splice(0, this.stderrTail.length - 40)
    })
    child.on('error', (err) => this.onExit(`启动失败：${err.message}`))
    child.on('exit', (code, signal) => this.onExit(`进程退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`))

    try {
      await this.request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'ai-desktop-pet', version: '1.0.0' }
        },
        INIT_TIMEOUT_MS
      )
      this.notify('notifications/initialized', {})
      this.initialized = true
    } catch (err) {
      await this.close()
      throw err
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    this.ensureReady()
    const result = (await this.request('tools/list', {}, LIST_TIMEOUT_MS)) as { tools?: McpToolInfo[] }
    const tools = Array.isArray(result?.tools) ? result.tools : []
    return tools.filter(
      (tool): tool is McpToolInfo => Boolean(tool) && typeof tool.name === 'string' && tool.name.length > 0
    )
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    this.ensureReady()
    if (signal?.aborted) throw new Error('MCP 工具调用已中止')
    const result = (await this.request('tools/call', { name, arguments: args ?? {} }, CALL_TIMEOUT_MS)) as McpCallResult
    return result ?? {}
  }

  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    const child = this.child
    this.child = null
    this.closed = true
    this.failPending(new Error('MCP 客户端已关闭'))
    if (child) {
      try {
        child.stdin.end()
      } catch {
        /* ignore */
      }
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      // 兜底：2 秒后强制结束（避免子进程残留）
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      }, 2000)
      killTimer.unref?.()
    }
    this.options.onClose?.()
  }

  /** 进程退出时同步清理（应用 will-quit 用，不能等 Promise） */
  killNow(): void {
    this.closing = true
    const child = this.child
    this.child = null
    this.closed = true
    this.failPending(new Error('应用退出，MCP 客户端已停止'))
    try {
      child?.kill('SIGKILL')
    } catch {
      /* ignore */
    }
    this.options.onClose?.()
  }

  // ---------------------------------------------------------------- 内部

  private ensureReady(): void {
    if (!this.child || this.closed || !this.initialized) {
      throw new Error('MCP 客户端尚未连接')
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const child = this.child
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('MCP 连接已断开'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP ${method} 超时（${Math.round(timeoutMs / 1000)} 秒）`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, method })
      const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
      try {
        child.stdin.write(line)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`MCP 写入失败：${(err as Error).message}`))
      }
    })
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const child = this.child
    if (!child || !child.stdin.writable) return
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    } catch {
      /* 通知丢失不致命 */
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue // 非 JSON 输出（日志等）忽略
      }
      if (typeof message.id !== 'number') continue // 通知/进度事件
      const pending = this.pending.get(message.id)
      if (!pending) continue
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      const error = message.error
      if (error && typeof error === 'object') {
        const e = error as { message?: string; code?: number }
        pending.reject(new Error(`MCP ${pending.method} 失败${e.code !== undefined ? ` [${e.code}]` : ''}：${e.message ?? '未知错误'}`))
      } else {
        pending.resolve(message.result)
      }
    }
  }

  private onExit(reason: string): void {
    if (this.closed && this.closing) return
    this.closed = true
    this.child = null
    const tail = this.stderrTail.slice(-3).join(' | ')
    this.failPending(new Error(`${reason}${tail ? `：${tail}` : ''}`))
    this.options.onClose?.()
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }
}
