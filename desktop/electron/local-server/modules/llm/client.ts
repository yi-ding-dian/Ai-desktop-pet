/**
 * OpenAI 兼容 LLM 客户端（对齐 Python 端 modules/llm/openai_compat.py 的对话流式能力）：
 * - 流式 SSE 解析（正文 / reasoning_content / tool_calls 分片 / usage / finish_reason）；
 * - 工具调用（tools / tool_choice 透传）；stream_options 被拒自动去掉重试；
 * - 超时、重试、错误码翻译（LlmError，已脱敏）；支持外部 AbortSignal 打断。
 */
import { getActiveLlmKey, type SecretLookupDeps } from '../../shared/secrets'
import type { AppConfigData } from '../../shared/config'
import {
  LlmError,
  type ChatMessage,
  type Chunk,
  type LLMProvider,
  type TokenUsage,
  type ToolCallDelta
} from '../chat/types'

export const DEFAULT_TIMEOUT_MS = 60_000
export const DEFAULT_MAX_RETRIES = 2
export const NOT_CONFIGURED_MESSAGE = '还没有配置 AI 服务，打开设置里选一个服务商即可'
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504])

export interface OpenAICompatProviderOptions {
  base_url: string
  model: string
  temperature?: number
  max_tokens?: number
  keyProvider: () => Promise<string | null>
  timeoutMs?: number
  maxRetries?: number
  /** 测试注入 fetch */
  fetchImpl?: typeof fetch
}

export interface StreamChatOptions {
  model?: string
  temperature?: number | null
  max_tokens?: number | null
  tools?: Array<Record<string, unknown>>
  tool_choice?: unknown
  stream_options?: unknown
  signal?: AbortSignal
  [key: string]: unknown
}

function abortError(): Error {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

export function isAbortError(err: unknown): boolean {
  const name = (err as { name?: string } | undefined)?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

function messagePayload(message: ChatMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    const payload: Record<string, unknown> = { role: 'tool', content: message.content }
    if (message.tool_call_id) payload.tool_call_id = message.tool_call_id
    return payload
  }
  if (!message.images || message.images.length === 0) {
    const payload: Record<string, unknown> = { role: message.role, content: message.content }
    if (message.tool_calls && message.tool_calls.length > 0) {
      payload.tool_calls = message.tool_calls
    }
    return payload
  }
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: message.content }]
  for (const url of message.images) {
    content.push({ type: 'image_url', image_url: { url } })
  }
  const payload: Record<string, unknown> = { role: message.role, content }
  if (message.tool_calls && message.tool_calls.length > 0) payload.tool_calls = message.tool_calls
  return payload
}

function safeDetail(text: string, limit = 160): string {
  const normalized = (text || '').replace(/\s+/g, ' ').trim()
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized
}

function extractUsage(raw: Record<string, unknown>): TokenUsage | null {
  const usage = raw.usage
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  const record = usage as Record<string, unknown>
  const prompt = Number(record.prompt_tokens ?? 0) || 0
  const output = Number(record.completion_tokens ?? 0) || 0
  if (prompt <= 0 && output <= 0) return null
  const hit = record.prompt_cache_hit_tokens
  const miss = record.prompt_cache_miss_tokens
  const details = record.prompt_tokens_details
  let cached: number | undefined
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    const value = (details as Record<string, unknown>).cached_tokens
    if (value !== undefined && value !== null) cached = Number(value) || 0
  }
  const cacheRead = hit !== undefined && hit !== null ? Number(hit) || 0 : cached ?? 0
  const inputMiss =
    miss !== undefined && miss !== null ? Number(miss) || 0 : Math.max(prompt - cacheRead, 0)
  return {
    input: Math.max(0, inputMiss),
    output: Math.max(0, output),
    cache_read: Math.max(0, cacheRead)
  }
}

function extractToolDeltas(delta: Record<string, unknown>): ToolCallDelta[] {
  const rawCalls = delta.tool_calls
  if (!Array.isArray(rawCalls)) return []
  const deltas: ToolCallDelta[] = []
  for (const raw of rawCalls) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const call = raw as Record<string, unknown>
    const fn =
      call.function && typeof call.function === 'object' && !Array.isArray(call.function)
        ? (call.function as Record<string, unknown>)
        : {}
    const deltaItem: ToolCallDelta = {
      index: Number.isFinite(Number(call.index)) ? Number(call.index) : 0
    }
    if (typeof call.id === 'string' && call.id) deltaItem.id = call.id
    if (typeof fn.name === 'string' && fn.name) deltaItem.name = fn.name
    if (typeof fn.arguments === 'string' && fn.arguments) deltaItem.arguments = fn.arguments
    deltas.push(deltaItem)
  }
  return deltas
}

function timeoutLabel(timeoutMs: number): string {
  const seconds = timeoutMs / 1000
  return Number.isInteger(seconds) ? String(seconds) : String(Number(seconds.toPrecision(4)))
}

export class OpenAICompatProvider implements LLMProvider {
  readonly baseUrl: string
  readonly model: string
  readonly temperature: number
  readonly maxTokens: number
  private readonly keyProvider: () => Promise<string | null>
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly fetchImpl: typeof fetch

  constructor(options: OpenAICompatProviderOptions) {
    this.baseUrl = options.base_url
    this.model = options.model
    this.temperature = options.temperature ?? 0.8
    this.maxTokens = options.max_tokens ?? 768
    this.keyProvider = options.keyProvider
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private translateHttp(status: number, detail: string): LlmError {
    if (status === 401) {
      return new LlmError('LLM_AUTH', 'API key 无效或无权限（401），请检查设置中的 key')
    }
    if (status === 403) {
      return new LlmError('LLM_AUTH', 'API key 被拒绝（403），请检查该 key 的权限')
    }
    if (status === 429) {
      return new LlmError('LLM_RATE_LIMIT', '触发服务商限流（429），请稍后重试')
    }
    if (status === 400 || status === 404 || status === 422) {
      return new LlmError('LLM_BAD_REQUEST', `请求被服务商拒绝：${safeDetail(detail)}`)
    }
    return new LlmError('LLM_UPSTREAM', `上游服务错误（HTTP ${status}）：${safeDetail(detail)}`)
  }

  private async responseDetail(response: Response): Promise<string> {
    try {
      const text = await response.text()
      try {
        const data = JSON.parse(text) as unknown
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const error = (data as Record<string, unknown>).error
          if (typeof error === 'string') return error
          if (error && typeof error === 'object' && !Array.isArray(error)) {
            const message = (error as Record<string, unknown>).message
            if (typeof message === 'string') return message
          }
        }
      } catch {
        /* 非 JSON 错误体 */
      }
      return text
    } catch {
      return ''
    }
  }

  async *streamChat(
    messages: ChatMessage[],
    options: StreamChatOptions = {}
  ): AsyncGenerator<Chunk, void, unknown> {
    const baseUrl = this.baseUrl.trim()
    if (!baseUrl) {
      throw new LlmError('LLM_NOT_CONFIGURED', NOT_CONFIGURED_MESSAGE)
    }
    const key = ((await this.keyProvider()) ?? '').trim()
    if (!key) {
      throw new LlmError('LLM_NO_KEY', '未配置 LLM API key，请在设置中填写后再试')
    }
    const externalSignal = options.signal
    if (externalSignal?.aborted) throw abortError()

    const tools = options.tools
    const toolChoice = options.tool_choice
    const temperature =
      'temperature' in options ? options.temperature : this.temperature
    const model = (options.model as string | undefined) ?? this.model
    const request: Record<string, unknown> = {
      model,
      messages: messages.map(messagePayload),
      stream: true
    }
    if (temperature !== null && temperature !== undefined) request.temperature = temperature
    if (options.max_tokens !== undefined && options.max_tokens !== null) {
      request.max_tokens = options.max_tokens
    }
    const streamOptions =
      'stream_options' in options ? options.stream_options : { include_usage: true }
    if (streamOptions) request.stream_options = streamOptions
    if (tools && tools.length > 0) {
      request.tools = tools
      if (toolChoice !== undefined && toolChoice !== null) request.tool_choice = toolChoice
    }

    const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
    const controller = new AbortController()
    let timedOut = false
    let timer: NodeJS.Timeout | undefined
    const resetTimer = (): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, this.timeoutMs)
    }
    const onExternalAbort = (): void => controller.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })

    let response: Response | null = null
    let streamOptionsRetried = false
    try {
      let attempt = 0
      while (true) {
        resetTimer()
        try {
          response = await this.fetchImpl(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${key}`,
              'Content-Type': 'application/json',
              Accept: 'text/event-stream'
            },
            body: JSON.stringify(request),
            signal: controller.signal
          })
        } catch (err) {
          if (externalSignal?.aborted) throw abortError()
          if (timedOut) {
            throw new LlmError(
              'LLM_TIMEOUT',
              `请求超时（${timeoutLabel(this.timeoutMs)}s），请检查网络或稍后重试`
            )
          }
          const retryable =
            err instanceof TypeError || (err as Error)?.name === 'TypeError' || true
          if (retryable && attempt < this.maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt))
            attempt += 1
            continue
          }
          throw new LlmError('LLM_NETWORK', '无法连接 LLM 服务，请检查网络与服务地址')
        }
        if (response.ok) break
        if (response.status === 400 && 'stream_options' in request && !streamOptionsRetried) {
          streamOptionsRetried = true
          delete request.stream_options
          continue
        }
        if (RETRYABLE_STATUS.has(response.status) && attempt < this.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 200 * 2 ** attempt))
          attempt += 1
          continue
        }
        const detail = await this.responseDetail(response)
        throw this.translateHttp(response.status, detail)
      }
      if (!response) {
        throw new LlmError('LLM_NETWORK', '无法连接 LLM 服务，请检查网络与服务地址')
      }

      const contentType = response.headers.get('content-type') ?? ''
      // 非流式 JSON 兜底（少数网关忽略 stream=true）
      if (contentType.includes('application/json')) {
        let data: Record<string, unknown>
        try {
          data = (await response.json()) as Record<string, unknown>
        } catch {
          throw new LlmError('LLM_UPSTREAM', 'LLM 调用失败：响应解析失败')
        }
        const choices = Array.isArray(data.choices) ? data.choices : []
        const first = (choices[0] ?? {}) as Record<string, unknown>
        const message = (first.message ?? {}) as Record<string, unknown>
        const content = typeof message.content === 'string' ? message.content : ''
        const reasoning =
          typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
        if (reasoning) yield { reasoning }
        const deltas = toolCalls
          .map((raw, index) => {
            if (!raw || typeof raw !== 'object') return null
            const call = raw as Record<string, unknown>
            const fn = (call.function ?? {}) as Record<string, unknown>
            const delta: ToolCallDelta = { index }
            if (typeof call.id === 'string') delta.id = call.id
            if (typeof fn.name === 'string') delta.name = fn.name
            if (typeof fn.arguments === 'string') delta.arguments = fn.arguments
            return delta
          })
          .filter((item): item is ToolCallDelta => item !== null)
        if (deltas.length > 0) {
          yield { text: content, tool_delta: deltas[0] }
          for (const extra of deltas.slice(1)) yield { text: '', tool_delta: extra }
        } else if (content) {
          yield { text: content }
        }
        yield {
          finished: true,
          finish_reason: typeof first.finish_reason === 'string' ? first.finish_reason : '',
          usage: extractUsage(data)
        }
        return
      }

      if (!response.body) throw new LlmError('LLM_UPSTREAM', 'LLM 调用失败：响应为空')
      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let finishReason = ''
      let usage: TokenUsage | null = null
      let done = false

      const processChunk = (payload: Record<string, unknown>): Chunk[] => {
        const out: Chunk[] = []
        const choices = Array.isArray(payload.choices) ? payload.choices : []
        const first = (choices[0] ?? {}) as Record<string, unknown>
        if (typeof first.finish_reason === 'string' && first.finish_reason) {
          finishReason = first.finish_reason
        }
        const extractedUsage = extractUsage(payload)
        if (extractedUsage) usage = extractedUsage
        const delta = (first.delta ?? {}) as Record<string, unknown>
        const text = typeof delta.content === 'string' ? delta.content : ''
        const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
        const toolDeltas = extractToolDeltas(delta)
        if (!text && !reasoning && toolDeltas.length === 0) return out
        if (reasoning) out.push({ reasoning })
        if (toolDeltas.length > 0) {
          out.push({ text, tool_delta: toolDeltas[0] })
          for (const extra of toolDeltas.slice(1)) out.push({ text: '', tool_delta: extra })
        } else if (text) {
          out.push({ text })
        }
        return out
      }

      while (!done) {
        resetTimer()
        let readResult: { done: boolean; value?: Uint8Array }
        try {
          readResult = await reader.read()
        } catch (err) {
          if (externalSignal?.aborted) throw abortError()
          if (timedOut) {
            throw new LlmError(
              'LLM_TIMEOUT',
              `请求超时（${timeoutLabel(this.timeoutMs)}s），请检查网络或稍后重试`
            )
          }
          throw new LlmError('LLM_NETWORK', '无法连接 LLM 服务，请检查网络与服务地址')
        }
        if (readResult.done) break
        buffer += decoder.decode(readResult.value, { stream: true })
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
          buffer = buffer.slice(newlineIndex + 1)
          newlineIndex = buffer.indexOf('\n')
          const trimmed = line.trim()
          if (!trimmed || trimmed.startsWith(':')) continue
          if (!trimmed.startsWith('data:')) continue
          const dataText = trimmed.slice(5).trim()
          if (dataText === '[DONE]') {
            done = true
            break
          }
          let payload: unknown
          try {
            payload = JSON.parse(dataText)
          } catch {
            continue
          }
          if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            for (const chunk of processChunk(payload as Record<string, unknown>)) {
              yield chunk
            }
          }
        }
      }
      // 处理尾部无换行的最后一行 data
      if (!done && buffer.trim()) {
        const trimmed = buffer.trim()
        if (trimmed.startsWith('data:')) {
          const dataText = trimmed.slice(5).trim()
          if (dataText !== '[DONE]') {
            try {
              const payload = JSON.parse(dataText) as unknown
              if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                for (const chunk of processChunk(payload as Record<string, unknown>)) {
                  yield chunk
                }
              }
            } catch {
              /* 忽略无法解析的尾帧 */
            }
          }
        }
      }
      yield { finished: true, finish_reason: finishReason, usage }
    } finally {
      if (timer) clearTimeout(timer)
      externalSignal?.removeEventListener('abort', onExternalAbort)
      try {
        controller.abort()
      } catch {
        /* ignore */
      }
    }
  }
}

/** 按当前配置构造对话 LLM provider（每轮重建，读取最新 config.toml 与 key）。 */
export function createProviderFromConfig(
  config: AppConfigData,
  options: { secretDeps?: SecretLookupDeps; fetchImpl?: typeof fetch } = {}
): OpenAICompatProvider {
  return new OpenAICompatProvider({
    base_url: config.llm.base_url,
    model: config.llm.model,
    temperature: config.llm.temperature,
    max_tokens: config.llm.max_tokens,
    keyProvider: () => getActiveLlmKey(config, options.secretDeps),
    fetchImpl: options.fetchImpl
  })
}
