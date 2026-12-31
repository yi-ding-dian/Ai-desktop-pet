/**
 * LLM 流消费与降级重放（对齐 Python 端 chat_pipeline/stream.py）。
 */
import { EmotionTagParser, type Part } from './emotion'
import {
  LlmError,
  type ChatMessage,
  type LLMProvider,
  type TokenUsage
} from './types'
import { markToolsUnsupported } from './tool-orchestrator'

export interface ToolAccumulatorItem {
  id: string | null
  name: string | null
  arguments: string
}

export class StreamRunner {
  finishReason = ''
  usage: TokenUsage | null = null
  private readonly provider: LLMProvider
  private readonly parser: EmotionTagParser
  private readonly cleanParts: string[]
  private readonly toolAcc: Record<number, ToolAccumulatorItem>
  private readonly emit: (parts: Part[]) => Promise<string | null>
  private readonly reasoning: (text: string) => Promise<void>

  constructor(options: {
    provider: LLMProvider
    parser: EmotionTagParser
    cleanParts: string[]
    toolAcc: Record<number, ToolAccumulatorItem>
    emit: (parts: Part[]) => Promise<string | null>
    reasoning: (text: string) => Promise<void>
  }) {
    this.provider = options.provider
    this.parser = options.parser
    this.cleanParts = options.cleanParts
    this.toolAcc = options.toolAcc
    this.emit = options.emit
    this.reasoning = options.reasoning
  }

  async consume(
    messages: ChatMessage[],
    opts: Record<string, unknown> = {}
  ): Promise<string | null> {
    let lastEmotion: string | null = null
    this.finishReason = ''
    this.usage = null
    for await (const chunk of this.provider.streamChat(messages, opts)) {
      if (chunk.finish_reason) this.finishReason = chunk.finish_reason
      if (chunk.usage) this.usage = chunk.usage
      if (chunk.reasoning) await this.reasoning(chunk.reasoning)
      if (chunk.text) {
        const emotion = await this.emit(this.parser.feed(chunk.text))
        if (emotion !== null) lastEmotion = emotion
      }
      const delta = chunk.tool_delta
      if (delta) {
        const acc = (this.toolAcc[delta.index] ??= { id: null, name: null, arguments: '' })
        if (delta.id) acc.id = delta.id
        if (delta.name) acc.name = delta.name
        if (delta.arguments) acc.arguments += delta.arguments
      }
    }
    return lastEmotion
  }

  async consumeWithFallback(
    messages: ChatMessage[],
    requestOpts: Record<string, unknown>,
    options: { useTools: boolean }
  ): Promise<LlmError | null> {
    let firstError: LlmError | null = null
    let error: LlmError
    try {
      await this.consume(messages, requestOpts)
      return null
    } catch (err) {
      if (!(err instanceof LlmError)) throw err
      firstError = err
      error = err
    }
    const noOutput = (): boolean =>
      this.cleanParts.length === 0 && Object.keys(this.toolAcc).length === 0
    if (!(options.useTools && error.code === 'LLM_BAD_REQUEST' && noOutput())) {
      return error
    }
    if ('tool_choice' in requestOpts) {
      console.warn(
        `[local-server] tool_choice 被拒（${error.code}），摘除后保留 tools 重试：${error.message}`
      )
      delete requestOpts.tool_choice
      try {
        await this.consume(messages, requestOpts)
        return null
      } catch (err) {
        if (!(err instanceof LlmError)) throw err
        if (!(err.code === 'LLM_BAD_REQUEST' && noOutput())) return err
        error = err
      }
    }
    console.warn(
      `[local-server] 工具请求被拒（${error.code}），疑似网关/模型不支持 tools；摘除 tools 重放本轮：${error.message}`
    )
    markToolsUnsupported()
    delete requestOpts.tools
    try {
      await this.consume(messages, requestOpts)
      return null
    } catch (err) {
      if (!(err instanceof LlmError)) throw err
      console.warn(`[local-server] 摘除 tools 重放仍失败（${err.code}）：${err.message}`)
      return firstError
    }
  }
}
