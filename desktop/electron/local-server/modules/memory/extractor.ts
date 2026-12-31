/**
 * 记忆提取（对齐 Python 端 modules/memory/extractor.py）：
 * 对话记录 → 提示词 → 注入的补全回调 → 容错 JSON 解析 → 去重 → 入库（记忆 + 画像）。
 */
import { MAX_KEY_LEN, MAX_VALUE_LEN, type ProfileStore } from './profile'
import {
  KIND_VALUES,
  MAX_MEMORY_TEXT_LEN,
  SIMILARITY_THRESHOLD,
  similarity,
  type Memory,
  type MemoryStore
} from './store'

export const EXTRACT_MAX_MEMORIES = 8
export const EXTRACT_MAX_PROFILE_ITEMS = 8
export const TRANSCRIPT_MAX_MESSAGES = 40
const DEFAULT_IMPORTANCE = 0.5
const CODEBLOCK_RE = /```(?:json)?\s*([\s\S]*?)```/gi

export interface MessageLike {
  role: string
  content: string
}

export type CompleteFn = (prompt: string) => Promise<string>

export interface ExtractedMemory {
  text: string
  kind: string
  importance: number
}

export interface ExtractedProfile {
  key: string
  value: string
}

export interface ExtractionResult {
  ok: boolean
  added: Memory[]
  duplicates: number
  forgotten: number
  profile_keys: string[]
  note: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function loadJsonLoose(raw: string): unknown {
  const text = (raw || '').trim()
  if (!text) return undefined
  const candidates: string[] = [text]
  CODEBLOCK_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CODEBLOCK_RE.exec(text)) !== null) candidates.push(match[1])
  for (const [openCh, closeCh] of [
    ['[', ']'],
    ['{', '}']
  ] as const) {
    const start = text.indexOf(openCh)
    const end = text.lastIndexOf(closeCh)
    if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate)
    } catch {
      continue
    }
  }
  return undefined
}

function parseMemoryItem(item: unknown): ExtractedMemory | null {
  if (!isRecord(item)) return null
  const text = String(item.text ?? '')
    .trim()
    .slice(0, MAX_MEMORY_TEXT_LEN)
  if (!text) return null
  let kind = String(item.kind ?? '')
  if (!(KIND_VALUES as readonly string[]).includes(kind)) kind = 'fact'
  let importance = Number(item.importance ?? DEFAULT_IMPORTANCE)
  if (!Number.isFinite(importance)) importance = DEFAULT_IMPORTANCE
  importance = Math.max(0, Math.min(1, importance))
  return { text, kind, importance }
}

function parseProfileItem(item: unknown): ExtractedProfile | null {
  if (!isRecord(item)) return null
  const key = String(item.key ?? '')
    .trim()
    .slice(0, MAX_KEY_LEN)
  const value = String(item.value ?? '')
    .trim()
    .slice(0, MAX_VALUE_LEN)
  if (!key || !value) return null
  return { key, value }
}

export function parseExtraction(raw: string): [ExtractedMemory[], ExtractedProfile[]] {
  try {
    const data = loadJsonLoose(raw)
    if (data === undefined) {
      if ((raw || '').trim()) console.warn('[local-server] 记忆提取输出不是有效 JSON，已忽略本次提取')
      return [[], []]
    }
    let memoriesRaw: unknown
    let profileRaw: unknown
    if (Array.isArray(data)) {
      memoriesRaw = data
      profileRaw = []
    } else if (isRecord(data)) {
      memoriesRaw = data.memories ?? []
      profileRaw = data.profile ?? []
    } else {
      console.warn('[local-server] 记忆提取输出结构异常，已忽略')
      return [[], []]
    }
    const memories: ExtractedMemory[] = []
    if (Array.isArray(memoriesRaw)) {
      for (const item of memoriesRaw.slice(0, EXTRACT_MAX_MEMORIES)) {
        const parsed = parseMemoryItem(item)
        if (parsed) memories.push(parsed)
      }
    }
    const profiles: ExtractedProfile[] = []
    if (Array.isArray(profileRaw)) {
      for (const item of profileRaw.slice(0, EXTRACT_MAX_PROFILE_ITEMS)) {
        const parsed = parseProfileItem(item)
        if (parsed) profiles.push(parsed)
      }
    }
    return [memories, profiles]
  } catch (err) {
    console.error('[local-server] 记忆提取输出解析异常：', (err as Error).message)
    return [[], []]
  }
}

export function formatTranscript(
  messages: readonly MessageLike[],
  limit = TRANSCRIPT_MAX_MESSAGES
): string {
  const labels: Record<string, string> = { user: '用户', assistant: '宠物', system: '系统' }
  const lines: string[] = []
  for (const message of messages.slice(-limit)) {
    const content = (message.content ?? '').trim()
    if (!content) continue
    const role = labels[message.role] ?? String(message.role)
    lines.push(`${role}：${content}`)
  }
  return lines.join('\n')
}

export class MemoryExtractor {
  private readonly store: MemoryStore
  private readonly profileStore: ProfileStore
  private readonly complete: CompleteFn
  private readonly prompt: string
  private readonly threshold: number
  private readonly isForgotten?: (text: string) => boolean | Promise<boolean>

  constructor(options: {
    store: MemoryStore
    profileStore: ProfileStore
    complete: CompleteFn
    prompt: string
    similarityThreshold?: number
    isForgotten?: (text: string) => boolean | Promise<boolean>
  }) {
    this.store = options.store
    this.profileStore = options.profileStore
    this.complete = options.complete
    this.prompt = options.prompt
    this.threshold = options.similarityThreshold ?? SIMILARITY_THRESHOLD
    this.isForgotten = options.isForgotten
  }

  async extract(messages: readonly MessageLike[]): Promise<ExtractionResult> {
    const transcript = formatTranscript(messages)
    if (!transcript) {
      return { ok: true, added: [], duplicates: 0, forgotten: 0, profile_keys: [], note: '无对话内容，跳过' }
    }
    const prompt = `${this.prompt}\n\n---\n\n## 对话记录\n\n${transcript}`
    let raw: string
    try {
      raw = await this.complete(prompt)
    } catch (err) {
      console.warn('[local-server] 记忆提取失败（调用模型出错）：', (err as Error).message)
      return { ok: false, added: [], duplicates: 0, forgotten: 0, profile_keys: [], note: 'LLM 调用失败' }
    }
    const [extracted, profiles] = parseExtraction(raw || '')
    return this.apply(extracted, profiles)
  }

  private async apply(
    extracted: ExtractedMemory[],
    profiles: ExtractedProfile[]
  ): Promise<ExtractionResult> {
    const added: Memory[] = []
    let duplicates = 0
    let forgotten = 0
    const batchTexts: string[] = []
    for (const item of extracted) {
      if (this.isForgotten && (await Promise.resolve(this.isForgotten(item.text)))) {
        forgotten += 1
        continue
      }
      if ((await this.store.findSimilar(item.text, this.threshold)) !== null) {
        duplicates += 1
        continue
      }
      if (batchTexts.some((text) => similarity(item.text, text) >= this.threshold)) {
        duplicates += 1
        continue
      }
      added.push(await this.store.add(item.text, item.kind, item.importance))
      batchTexts.push(item.text)
    }
    const profileKeys: string[] = []
    for (const profile of profiles) {
      await this.profileStore.set(profile.key, profile.value)
      profileKeys.push(profile.key)
    }
    console.log(
      `[local-server] 记忆提取完成：新增 ${added.length} 条 / 跳过重复 ${duplicates} 条 / 跳过已遗忘 ${forgotten} 条 / 画像更新 ${profileKeys.length} 项`
    )
    return {
      ok: true,
      added,
      duplicates,
      forgotten,
      profile_keys: profileKeys,
      note: ''
    }
  }
}
