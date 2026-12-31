/**
 * pi-agent-core 接入层（2026-10-23）。
 *
 * 这里只做三件事：建模型、建 Agent、把 Key 显式传给每次调用。
 * 主循环、工具调度、参数校验、审批闸门全部由 pi-agent-core 提供。
 */
import {
  Agent,
  type AgentMessage,
  type AgentOptions,
  type AgentTool
} from '@earendil-works/pi-agent-core'
import { createModels, type Message } from '@earendil-works/pi-ai'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici'
import { buildAgentSystemPrompt } from './prompt'
import { COMPACT_INSTRUCTION, COMPACT_SYSTEM_PROMPT } from './compact'
import type { ExecutionMode } from '../types'

/** 任务模式支持的思考强度（与 DeepSeek 模型的 thinkingLevelMap 对齐） */
export type TaskThinkingLevel = 'low' | 'high' | 'max'
const THINKING_LEVELS: TaskThinkingLevel[] = ['low', 'high', 'max']

/** 模型请求传输层超时与重试（对齐 Claude Code / Codex 的分层做法：2026-12-29） */
/** 单次请求总超时（与 OpenAI SDK 默认 10 分钟一致） */
const MODEL_TIMEOUT_MS = 600_000
/** 等待响应头上限：正常几秒内返回；网关/上游卡死时早超时早重试，不再干等 5 分钟 */
const MODEL_HEADERS_TIMEOUT_MS = 180_000
/** 流式读取空档超时：只要持续有 chunk 就不会触发 */
const MODEL_BODY_TIMEOUT_MS = 300_000
/** pi-ai 传输层重试次数（超时/连接错误/429/5xx，指数退避） */
const MODEL_MAX_RETRIES = 3

type ModelFetch = typeof globalThis.fetch

/** 自定义 undici fetch：把 headersTimeout/bodyTimeout 调到与 SDK 超时匹配（在浏览器环境返回 undefined） */
function buildModelFetch(): ModelFetch | undefined {
  if (typeof process === 'undefined' || !process.versions?.node) return undefined
  const dispatcher = new UndiciAgent({
    headersTimeout: MODEL_HEADERS_TIMEOUT_MS,
    bodyTimeout: MODEL_BODY_TIMEOUT_MS,
    connectTimeout: 30_000
  })
  return ((input: Parameters<ModelFetch>[0], init?: Parameters<ModelFetch>[1]) =>
    undiciFetch(input as never, { ...(init as Record<string, unknown>), dispatcher } as never)) as ModelFetch
}

/** 连接池单例：整个进程复用一个 dispatcher，避免每次请求新建连接池 */
let cachedModelFetch: ModelFetch | undefined
let modelFetchReady = false
function getModelFetch(): ModelFetch | undefined {
  if (!modelFetchReady) {
    cachedModelFetch = buildModelFetch()
    modelFetchReady = true
  }
  return cachedModelFetch
}

/** 模型请求统一附加参数：自定义 fetch + 超时 + 传输层重试 */
function modelRequestOptions(): {
  fetch: ModelFetch | undefined
  timeoutMs: number
  maxRetries: number
} {
  return {
    fetch: getModelFetch(),
    timeoutMs: MODEL_TIMEOUT_MS,
    maxRetries: MODEL_MAX_RETRIES
  }
}

/** 配置值归一化：未知值回退 high */
export function normalizeThinkingLevel(value: unknown): TaskThinkingLevel {
  return value === 'low' || value === 'max' ? value : 'high'
}

/**
 * 当前模型支持的思考强度（用于顶部切换菜单）。
 *
 * DeepSeek 各模型的 thinkingLevelMap 不同：deepseek-flash 支持 low/high/max，
 * deepseek-v4-pro 只支持 high/max。未知模型按模板（官方首个模型）取。
 */
export function thinkingLevelsForModel(modelId: string): TaskThinkingLevel[] {
  const known = deepseekProvider().getModels()
  const wanted = (modelId || '').trim()
  const template = known.find((item) => item.id === wanted) ?? known[0]
  const map = template?.thinkingLevelMap as Record<string, string | null> | undefined
  if (!map) return [...THINKING_LEVELS]
  return THINKING_LEVELS.filter((level) => map[level] != null)
}

export interface AgentBuildOptions {
  apiKey: string
  /** 聊天设置里的端点；空 = 用 DeepSeek 官方 */
  baseUrl: string
  /** 聊天设置里的模型名 */
  model: string
  /** 执行模式（决定系统提示词里的权限说明） */
  mode: ExecutionMode
  /** 思考强度（任务模式；缺省 high） */
  thinkingLevel?: TaskThinkingLevel
  tools: AgentTool[]
  beforeToolCall: NonNullable<AgentOptions['beforeToolCall']>
  /**
   * 重启后恢复的历史消息（transcript.ts 读回）。
   *
   * 不能放进 initialState.messages：那样构造函数会把历史开头的 system 当提示词，
   * 反而不再注入当天的系统提示与最新工具声明。这里先按最新配置建 Agent，
   * 再把历史追加到新 system 消息之后。
   */
  history?: AgentMessage[]
  /** 长期记忆摘要索引（memory.ts buildMemoryIndexBlock；拼在 system 提示末尾） */
  memoryIndex?: string
  /** 有 MCP 工具时追加的简短说明（mcp/tools.ts MCP_SYSTEM_HINT；没有工具时不传） */
  mcpHint?: string
  /** 可用技能索引（skills.ts buildSkillsIndexBlock；按需加载正文用） */
  skillsIndex?: string
}

export interface BuiltAgent {
  agent: Agent
  /** 实际使用的模型 id（面板展示用） */
  modelId: string
  /** 模型上下文窗口（token；未知为 0） */
  contextWindow: number
}

/**
 * 用聊天已配置的 Key/端点/模型建一个 Agent。
 *
 * 走 DeepSeek 的 OpenAI 兼容协议：自定义端点只替换 baseUrl，协议保持一致；
 * Key 通过 streamFn 每次显式传入，不写进程环境变量（避免泄漏给子进程）。
 */
export function buildAgent(options: AgentBuildOptions): BuiltAgent {
  const provider = deepseekProvider()
  const known = provider.getModels()
  const wanted = (options.model || '').trim()

  // 以官方模型定义为模板（上下文窗口 / 兼容位），只替换 id 与 baseUrl
  const template = known.find((item) => item.id === wanted) ?? known[0]
  if (!template) throw new Error('pi-ai 没有可用的 DeepSeek 模型定义')

  const model = {
    ...template,
    id: wanted || template.id,
    baseUrl: (options.baseUrl || '').trim() || template.baseUrl
  }

  const models = createModels()
  models.setProvider(provider)

  const agent = new Agent({
    initialState: {
      systemPrompt: buildAgentSystemPrompt(options.mode, options.memoryIndex, options.mcpHint, {
        skillsIndex: options.skillsIndex
      }),
      model,
      tools: options.tools,
      // 开启推理：模型会返回 reasoning_content，面板里的「思考过程」才有内容（2026-10-24）
      thinkingLevel: options.thinkingLevel ?? 'high'
    },
    // 只读工具同批并发；写/改/删/命令/问/MCP 工具标了 sequential，同批含它们时 pi-agent 自动串行（2026-12-28）
    toolExecution: 'parallel',
    streamFn: (ctxModel, context, streamOptions) =>
      models.streamSimple(ctxModel, context, {
        ...(streamOptions ?? {}),
        ...modelRequestOptions(),
        apiKey: options.apiKey
      }),
    // 请求前不改写历史（2026-12-25 成本优化）：microcompact 每轮清旧工具结果会不断改写
    // 消息前缀，导致 DeepSeek 前缀缓存失效（复测 turn 9 total 45k→19.5k、cacheRead 40.8k→4.3k，
    // 之后 30+ 轮 input 12-28k 未缓存）。现在历史只追加，让缓存稳定命中；上下文占用到 80% 时
    // 由 service.compactSession 自动整段摘要压缩兜底（轮内轻清理仍在 buildCompactedMessages 内）。
    beforeToolCall: options.beforeToolCall
  })

  if (options.history && options.history.length > 0) {
    agent.state.messages = [...agent.state.messages, ...options.history]
  }

  return { agent, modelId: model.id, contextWindow: model.contextWindow ?? 0 }
}

export type { AgentTool }

export interface SummarizeOptions {
  apiKey: string
  baseUrl: string
  model: string
  /** 要总结的对话消息（不含开头 system 更好；调用方已做轻清理） */
  messages: AgentMessage[]
  /** 摘要系统提示词（缺省结构化摘要；2026-12-30 支持简要摘要） */
  systemPrompt?: string
  signal?: AbortSignal
}

export interface SummarizeResult {
  summary: string
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
  durationMs: number
}

export interface CompletePromptOptions {
  apiKey: string
  baseUrl: string
  model: string
  systemPrompt: string
  userText: string
  signal?: AbortSignal
}

export interface CompletePromptResult {
  text: string
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
  durationMs: number
}

/** 单次无工具文本补全（2026-12-28：自动复盘用；与任务同模型/端点，低输出不阻塞任务） */
export async function completePrompt(options: CompletePromptOptions): Promise<CompletePromptResult> {
  const provider = deepseekProvider()
  const known = provider.getModels()
  const wanted = (options.model || '').trim()
  const template = known.find((item) => item.id === wanted) ?? known[0]
  if (!template) throw new Error('pi-ai 没有可用的 DeepSeek 模型定义')
  const model = {
    ...template,
    id: wanted || template.id,
    baseUrl: (options.baseUrl || '').trim() || template.baseUrl
  }
  const models = createModels()
  models.setProvider(provider)
  const startedAt = Date.now()
  const message = await models.completeSimple(
    model,
    {
      systemPrompt: options.systemPrompt,
      messages: [{ role: 'user', content: options.userText, timestamp: Date.now() } as Message]
    },
    { apiKey: options.apiKey, signal: options.signal, ...modelRequestOptions() }
  )
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    throw new Error(message.errorMessage || '模型调用失败')
  }
  const text = message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        Boolean(block) &&
        block.type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
    )
    .map((block) => block.text)
    .join('')
    .trim()
  const usage = message.usage
  return {
    text,
    usage: {
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0
    },
    durationMs: Date.now() - startedAt
  }
}

/**
 * 上下文压缩用的整段摘要（2026-12-25）：用当前任务同一模型/端点发一次不带工具的
 * 请求，要求按固定小节输出摘要（结构对齐 Claude Code 的 compact 摘要）。
 */
export async function summarizeConversation(options: SummarizeOptions): Promise<SummarizeResult> {
  const provider = deepseekProvider()
  const known = provider.getModels()
  const wanted = (options.model || '').trim()
  const template = known.find((item) => item.id === wanted) ?? known[0]
  if (!template) throw new Error('pi-ai 没有可用的 DeepSeek 模型定义')
  const model = {
    ...template,
    id: wanted || template.id,
    baseUrl: (options.baseUrl || '').trim() || template.baseUrl
  }
  const models = createModels()
  models.setProvider(provider)
  const startedAt = Date.now()
  const message = await models.completeSimple(
    model,
    {
      systemPrompt: options.systemPrompt ?? COMPACT_SYSTEM_PROMPT,
      messages: [
        ...(options.messages as unknown as Message[]),
        { role: 'user', content: COMPACT_INSTRUCTION, timestamp: Date.now() }
      ]
    },
    { apiKey: options.apiKey, signal: options.signal, ...modelRequestOptions() }
  )
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    throw new Error(message.errorMessage || '摘要生成失败')
  }
  const summary = message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        Boolean(block) &&
        block.type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
    )
    .map((block) => block.text)
    .join('')
    .trim()
  if (!summary) throw new Error('摘要为空，未压缩上下文')
  const usage = message.usage
  return {
    summary,
    usage: {
      input: usage?.input ?? 0,
      output: usage?.output ?? 0,
      cacheRead: usage?.cacheRead ?? 0,
      cacheWrite: usage?.cacheWrite ?? 0
    },
    durationMs: Date.now() - startedAt
  }
}
