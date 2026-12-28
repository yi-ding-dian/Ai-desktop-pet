/**
 * MCP 工具 → pi-agent-core AgentTool 适配（2026-12-26）。
 *
 * 名称：mcp__<serverId>__<toolName>（清洗成 [a-zA-Z0-9_-]；过长时截断 + 哈希后缀保证 ≤64 字符且唯一）。
 * 参数：直接使用 MCP 的 inputSchema（JSON Schema；pi-agent-core 与 TypeBox 的 schema 都是 JSON Schema）。
 * 结果：把 MCP content 展平成文本；图片只保留一行占位（不把 base64 灌进上下文）；单次结果截断到 40k 字符。
 */
import { createHash } from 'node:crypto'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { TSchema } from 'typebox'
import type { McpCallResult } from './client'

/** 单次 MCP 工具结果进入上下文的最大字符数（超出截断并提示） */
export const MAX_MCP_RESULT_CHARS = 40_000

/** 有 MCP 工具时追加到系统提示的简短说明（没有 MCP 工具时不加，避免白占 token） */
export const MCP_SYSTEM_HINT =
  '可用 MCP 工具（名称以 mcp__ 开头）：需要打开/操作浏览器或调用其他外部能力时调用这些工具。' +
  '界面/页面/交互改动的验证：优先复用项目已有 e2e/验证脚本；需要浏览器断言时写一个最小临时脚本一次跑完，' +
  'MCP 浏览器工具只用于快速查看/定位元素，不要用 MCP 一步步手点完整流程，也不要手点完再写脚本重复验证；' +
  '需要访问本地页面时，先用 bash 后台启动项目服务，再打开对应地址验证。'

function sanitize(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** 生成模型可见的 MCP 工具名（≤64 字符，符合函数名规则） */
export function mcpAgentToolName(serverId: string, toolName: string): string {
  const name = `mcp__${sanitize(serverId) || 'server'}__${sanitize(toolName) || 'tool'}`
  if (name.length <= 64) return name
  const hash = createHash('sha1').update(`${serverId}:${toolName}`).digest('hex').slice(0, 8)
  return `${name.slice(0, 55)}_${hash}`
}

function normalizeSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} }
  }
  if (schema.type !== 'object') {
    return { type: 'object', properties: {}, ...schema }
  }
  return schema
}

function clipResult(text: string): string {
  if (text.length <= MAX_MCP_RESULT_CHARS) return text
  return `${text.slice(0, MAX_MCP_RESULT_CHARS)}\n…（MCP 结果过长，已截断，原长 ${text.length} 字符）`
}

/** 把 MCP tools/call 的 content 数组展平成文本（图片→占位，resource→文本/链接，其余→JSON 摘要） */
export function renderMcpResult(result: McpCallResult): string {
  const content = Array.isArray(result?.content) ? result.content : []
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (block.type === 'image') {
      const bytes = typeof block.data === 'string' ? Math.round((block.data.length * 3) / 4) : 0
      parts.push(`[图片 ${typeof block.mimeType === 'string' ? block.mimeType : 'image'}，约 ${bytes} 字节（未写入上下文）]`)
      continue
    }
    if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource as { text?: unknown; uri?: unknown }
      if (typeof res.text === 'string') parts.push(res.text)
      else parts.push(`[资源 ${typeof res.uri === 'string' ? res.uri : ''}]`)
      continue
    }
    try {
      parts.push(JSON.stringify(block).slice(0, 1000))
    } catch {
      /* ignore */
    }
  }
  return parts.join('\n').trim()
}

export interface McpAgentToolOptions {
  agentName: string
  serverId: string
  serverName: string
  toolName: string
  description?: string
  inputSchema?: Record<string, unknown>
  /** 由 manager 注入（避免 tools ↔ manager 循环依赖） */
  callTool: (
    agentName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<McpCallResult>
}

/** 把单个 MCP 工具包装成 AgentTool（名称/描述/参数/执行） */
export function buildMcpAgentTool(options: McpAgentToolOptions): AgentTool {
  const schema = normalizeSchema(options.inputSchema)
  return {
    name: options.agentName,
    label: `MCP ${options.serverName}`,
    // 外部工具可能有副作用且无法判断只读性：同批有 MCP 调用时整批串行（2026-12-28）
    executionMode: 'sequential',
    description: `[MCP ${options.serverName}] ${options.description?.trim() || options.toolName}`,
    parameters: schema as unknown as TSchema,
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted) throw new Error('MCP 工具调用已中止')
      const result = await options.callTool(
        options.agentName,
        (params ?? {}) as Record<string, unknown>,
        signal
      )
      const text = renderMcpResult(result)
      if (result?.isError) throw new Error(text || 'MCP 工具返回错误')
      return {
        content: [{ type: 'text', text: clipResult(text || '（无输出）') }],
        details: { mcp: { serverId: options.serverId, tool: options.toolName } }
      }
    }
  }
}
