/**
 * 对话域共享类型（对齐 Python 端 chat_pipeline/types.py 与 llm/provider.py 数据结构）。
 */

export interface ChatMessage {
  role: string
  content: string
  images?: string[]
  tool_calls?: Array<Record<string, unknown>>
  tool_call_id?: string | null
}

export interface ToolCallDelta {
  index: number
  id?: string
  name?: string
  arguments?: string
}

export interface TokenUsage {
  input: number
  output: number
  cache_read: number
}

export function promptTokens(usage: TokenUsage): number {
  return usage.input + usage.cache_read
}

export interface Chunk {
  text?: string
  finished?: boolean
  tool_delta?: ToolCallDelta | null
  reasoning?: string
  finish_reason?: string
  usage?: TokenUsage | null
}

export interface LlmErrorShape extends Error {
  code: string
}

export class LlmError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface TtsError extends Error {
  code: string
}

export class LlmTtsError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface TurnOptions {
  search: boolean
  teaching: boolean
}

export interface ReplySink {
  state(state: string): Promise<void>
  replyStart(messageId: string): Promise<void>
  messageSaved?(clientId: string, dbId: number, role: string): Promise<void>
  reasoning(messageId: string, text: string): Promise<void>
  token(messageId: string, text: string): Promise<void>
  sentence(messageId: string, index: number, text: string): Promise<void>
  emotion(messageId: string, emotion: string, intensity: number): Promise<void>
  replyEnd(
    messageId: string,
    fullText: string,
    options?: { interrupted?: boolean; stats?: Record<string, unknown> | null }
  ): Promise<void>
  toolStep?(messageId: string, step: Record<string, unknown>): Promise<void>
  toolCall?(toolId: string, name: string, args: Record<string, unknown>): Promise<void>
  error(code: string, message: string): Promise<void>
  sendBinary(frame: Buffer): Promise<void>
  notice?(code: string, message: string, level?: string): Promise<void>
  sources?(messageId: string, items: Array<Record<string, unknown>>): Promise<void>
}

export interface LLMProvider {
  streamChat(
    messages: ChatMessage[],
    options?: Record<string, unknown>
  ): AsyncGenerator<Chunk, void, unknown>
}
