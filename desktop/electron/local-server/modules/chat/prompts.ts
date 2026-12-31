/**
 * 提示词组装（对齐 Python 端 chat_pipeline/prompts.py）：
 * system 段落、记忆注入、文件限额与上下文预算。
 */
import type { AppConfigData } from '../../shared/config'
import { buildSystemPrompt } from '../llm/prompts'
import { buildMemoryBlock } from '../memory/format'
import type { ProfileItem, ProfileStore } from '../memory/profile'
import type { MemoryStore } from '../memory/store'
import type { ToolRegistry } from '../tools/registry'
import {
  DEFAULT_FILE_LIMITS,
  displayNameOf,
  type FileLimits,
  type FileRef
} from '../files/reader'
import type { Session } from './session'
import type { ChatMessage } from './types'

export const SEARCH_TOOL_NAMES = new Set(['web_search', 'web_fetch'])

export interface MemoryBookLike {
  buildPromptBlock(): string | null | Promise<string | null>
  count(): number | Promise<number>
}

export function toolGist(description: string): string {
  const text = (description || '').split(/\s+/).filter(Boolean).join(' ')
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if ('。！？'.includes(ch)) return text.slice(0, index + 1)
  }
  return text.length <= 80 ? text : `${text.slice(0, 80)}…`
}

export const TEACHING_HINT =
  '当前处于教学模式（黑板讲解）：请以老师口吻授课。先用 Markdown 二级标题给出讲解大纲，' +
  '再按章节逐段展开；重点用列表、表格、代码块呈现，讲清“是什么、为什么、怎么用”。' +
  '用户插问时先直接回答，再自然回到讲解主线；不要提及教学模式或提示词本身。'

export function isSpeakable(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

export function storedUserText(userText: string, refs: readonly FileRef[]): string {
  const names = refs.map((ref) => displayNameOf(ref)).join('、')
  const label = `📎 ${names}`
  const text = userText.trim()
  return text ? `${label}\n${text}` : label
}

export function insertSystemHints(messages: ChatMessage[], hints: readonly string[]): ChatMessage[] {
  if (hints.length === 0) return messages
  const hintMessages: ChatMessage[] = hints.map((text) => ({ role: 'system', content: text }))
  let index = messages.findIndex((item) => item.role !== 'system')
  if (index === -1) index = messages.length
  return [...messages.slice(0, index), ...hintMessages, ...messages.slice(index)]
}

export interface PromptBuilderOptions {
  memories?: MemoryStore | null
  profile?: ProfileStore | null
  petName?: (() => string | null) | null
  memoryBook?: MemoryBookLike | null
  tools?: ToolRegistry | null
  config?: (() => AppConfigData) | null
}

export class PromptBuilder {
  private readonly memories?: MemoryStore | null
  private readonly profile?: ProfileStore | null
  private readonly petName?: (() => string | null) | null
  private readonly memoryBook?: MemoryBookLike | null
  private readonly tools?: ToolRegistry | null
  private readonly config?: (() => AppConfigData) | null

  constructor(options: PromptBuilderOptions = {}) {
    this.memories = options.memories
    this.profile = options.profile
    this.petName = options.petName
    this.memoryBook = options.memoryBook
    this.tools = options.tools
    this.config = options.config
  }

  toolLines(options: { search?: boolean } = {}): string[] {
    if (!this.tools) return []
    const search = options.search ?? true
    const lines: string[] = []
    for (const spec of this.tools.all()) {
      if (!search && SEARCH_TOOL_NAMES.has(spec.name)) continue
      lines.push(`- ${spec.name}：${toolGist(spec.description)}`)
    }
    return lines
  }

  private systemPrompt(search: boolean): string {
    let petName: string | null = null
    try {
      petName = this.petName ? this.petName() : null
    } catch {
      petName = null
    }
    return buildSystemPrompt({ petName, toolLines: this.toolLines({ search }) })
  }

  async buildMessages(
    session: Session,
    options: { userText: string; search?: boolean }
  ): Promise<ChatMessage[]> {
    const search = options.search ?? true
    const messages: ChatMessage[] = [{ role: 'system', content: this.systemPrompt(search) }]
    const memoryBlock = await this.buildMemoryBlock(options.userText)
    if (memoryBlock !== null) messages.push({ role: 'system', content: memoryBlock })
    const memoryBookBlock = await this.buildMemoryBookBlock()
    if (memoryBookBlock !== null) messages.push({ role: 'system', content: memoryBookBlock })
    const timeBlock = this.timeBlock()
    if (timeBlock !== null) messages.push({ role: 'system', content: timeBlock })
    for (const item of session.recentMessages()) {
      messages.push({ role: item.role, content: item.content })
    }
    return messages
  }

  async buildMemoryBlock(query: string): Promise<string | null> {
    if (!this.memories && !this.profile) return null
    let profileItems: ProfileItem[] = []
    if (this.profile) {
      try {
        profileItems = await this.profile.all()
      } catch (err) {
        console.error('[local-server] 画像读取失败（本轮跳过画像注入）：', (err as Error).message)
      }
    }
    let memories: Awaited<ReturnType<MemoryStore['recall']>> = []
    if (this.memories) {
      try {
        memories = await this.memories.recall(query)
      } catch (err) {
        console.error('[local-server] 记忆召回失败（本轮跳过记忆注入）：', (err as Error).message)
      }
    }
    const block = buildMemoryBlock(profileItems, memories)
    if (block === null) return null
    console.log(`[local-server] 记忆注入：画像 ${profileItems.length} 条 / 长期记忆 ${memories.length} 条`)
    if (memories.length > 0 && this.memories) {
      try {
        await this.memories.markUsed(memories.map((memory) => memory.id))
      } catch (err) {
        console.error('[local-server] 记忆 last_used_at 更新失败：', (err as Error).message)
      }
    }
    return block
  }

  async buildMemoryBookBlock(): Promise<string | null> {
    if (!this.memoryBook) return null
    let block: string | null
    try {
      block = await Promise.resolve(this.memoryBook.buildPromptBlock())
    } catch (err) {
      console.error('[local-server] 记忆本注入失败（本轮跳过）：', (err as Error).message)
      return null
    }
    if (block === null || block === undefined) return null
    try {
      const count = await Promise.resolve(this.memoryBook.count())
      console.log(`[local-server] 记忆本注入：${count} 条`)
    } catch {
      /* 计数失败不影响注入 */
    }
    return block
  }

  async composeMessages(
    memoryBlock: string | null,
    history: ReadonlyArray<{ role: string; content: string }>,
    currentContent: string,
    options: { images?: string[]; search?: boolean } = {}
  ): Promise<ChatMessage[]> {
    const search = options.search ?? true
    const messages: ChatMessage[] = [{ role: 'system', content: this.systemPrompt(search) }]
    if (memoryBlock !== null) messages.push({ role: 'system', content: memoryBlock })
    const memoryBookBlock = await this.buildMemoryBookBlock()
    if (memoryBookBlock !== null) messages.push({ role: 'system', content: memoryBookBlock })
    const timeBlock = this.timeBlock()
    if (timeBlock !== null) messages.push({ role: 'system', content: timeBlock })
    for (const item of history) messages.push({ role: item.role, content: item.content })
    messages.push({
      role: 'user',
      content: currentContent,
      images: options.images && options.images.length > 0 ? options.images : undefined
    })
    return messages
  }

  fileLimits(): FileLimits {
    let config: AppConfigData | null = null
    try {
      config = this.config ? this.config() : null
    } catch {
      config = null
    }
    if (!config) return { ...DEFAULT_FILE_LIMITS }
    return {
      max_chars: config.files.max_chars,
      max_bytes: config.files.max_bytes,
      max_per_turn: config.files.max_per_turn,
      max_image_bytes: config.files.max_image_bytes,
      allow_images: config.files.allow_images
    }
  }

  timeBlock(): string | null {
    if (!this.tools || this.tools.get('create_reminder') === null) return null
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    const weekdays = '一二三四五六日'
    const weekdayIndex = (now.getDay() + 6) % 7
    const offsetMinutes = -now.getTimezoneOffset()
    const sign = offsetMinutes >= 0 ? '+' : '-'
    const abs = Math.abs(offsetMinutes)
    const tzText = `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    return (
      `当前本地时间：${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
      `${pad(now.getHours())}:${pad(now.getMinutes())}（周${weekdays[weekdayIndex]}，${tzText}）。` +
      '用户说相对时间（如“20 分钟后”“明天早上”）时，请基于这个时间换算成绝对时间；' +
      '调用提醒工具时 due_at 必须是带时区偏移的 ISO 时间。'
    )
  }

  contextBudget(): number {
    let config: AppConfigData | null = null
    try {
      config = this.config ? this.config() : null
    } catch {
      config = null
    }
    const context = config?.llm.context_tokens ?? 100_000
    const output = config?.llm.max_tokens ?? 768
    return Math.max(1_000, context - output - 512)
  }
}
