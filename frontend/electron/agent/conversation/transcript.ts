/**
 * 任务对话记录（transcript）落盘（2026-10-25；2026-12-28 改为前缀保真存储）。
 *
 * 与 store.ts 的分工：
 *  - store.ts 存「回看视图」（步骤、待办、总结），给人看；
 *  - 这里存「模型上下文」（user / assistant / toolResult / 中途 system），
 *    重启后据此重建 Agent，任务才能继续聊，而不只是回看。
 *
 * 2026-12-28：预算内原样保存（思考/图片/工具结果/工具参数都不再逐条裁剪），
 * 大字段（长文本、图片 base64、长工具参数）落到 `<id>.assets/` 内容寻址文件，
 * 读取时原样还原——保证「发给模型的内容 = 落盘内容 = 恢复重放内容」，
 * 重启后续聊能命中 DeepSeek 前缀缓存（类比 Claude Code / Codex 的做法）。
 * 只有总字符/条数超预算时才从最旧处丢到最近一条 user 并插入概要走显式压缩。
 */
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'

/** 文件格式版本（v1 = 旧裁剪格式，仍可读；v2 = 资源文件 + 原样还原） */
export const TRANSCRIPT_VERSION = 2
const LEGACY_TRANSCRIPT_VERSION = 1
/** 单个任务 transcript 的字符预算（约 10 万 token；模型窗口 1M，给提示词与输出留足余量） */
export const MAX_TRANSCRIPT_CHARS = 400_000
/** 单任务保留的消息条数上限 */
export const MAX_TRANSCRIPT_MESSAGES = 1000
/** 单个字段超过该长度时落独立资源文件（不塞进 JSON，读取时原样还原） */
const MAX_INLINE_CHARS = 4_000
/** 概要消息上限 */
const MAX_RECAP_CHARS = 2_000
/** 资源目录后缀：`<id>.assets/` */
const ASSETS_SUFFIX = '.assets'
const ASSET_FILE_SUFFIX = '.txt'

export interface TranscriptSaveResult {
  /** 真正写了文件（没有可存的消息时为 false） */
  saved: boolean
  /** 因预算/条数上限被丢弃的消息条数 */
  dropped: number
}

/**
 * transcript 目录（由调用方传 userData 下的路径）。
 *
 * 这里不直接 import electron：离线单测在纯 Node 里跑，静态引入 electron 会捆进
 * CJS 入口导致 ESM 下 `require` 失败。
 */
export function transcriptDir(userData: string): string {
  return join(userData, 'agent-transcripts')
}

function transcriptFile(id: string, dir: string): string {
  return join(dir, `${id}.json`)
}

function assetsDir(id: string, dir: string): string {
  return join(dir, `${id}${ASSETS_SUFFIX}`)
}

export function hasTranscript(id: string, dir: string): boolean {
  return Boolean(id) && existsSync(transcriptFile(id, dir))
}

/** 是否为某个任务的旧段归档文件（`<id>.seg<段号>.json`；2026-12-30） */
function isSegmentTranscriptName(id: string, name: string): boolean {
  return Boolean(id) && name.startsWith(`${id}.seg`) && name.endsWith('.json')
}

export function deleteTranscript(id: string, dir: string): void {
  try {
    rmSync(transcriptFile(id, dir), { force: true })
    rmSync(assetsDir(id, dir), { recursive: true, force: true })
    // 旧段（压缩前）归档的上下文一并删除（2026-12-30）
    for (const name of readdirSync(dir)) {
      if (isSegmentTranscriptName(id, name)) rmSync(join(dir, name), { force: true })
    }
  } catch (err) {
    console.warn('[agent] 删除对话记录失败：', (err as Error).message)
  }
}

/**
 * 把当前 transcript（压缩前全量上下文）归档为旧段文件 `<id>.seg<段号>.json`（2026-12-30）。
 * 仅留档（旧段只读回看用 steps；assets 内容寻址共享当前任务的资产目录）。
 */
export function archiveTranscript(id: string, segmentIndex: number, dir: string): boolean {
  const from = transcriptFile(id, dir)
  if (!existsSync(from)) return false
  try {
    mkdirSync(dir, { recursive: true })
    copyFileSync(from, join(dir, `${id}.seg${segmentIndex}.json`))
    return true
  } catch (err) {
    console.warn('[agent] 旧段对话记录归档失败：', (err as Error).message)
    return false
  }
}

/** 清理没有对应任务的旧 transcript（任务被裁掉/删除后遗留）。 */
export function pruneTranscripts(knownIds: readonly string[], dir: string): void {
  const known = new Set(knownIds)
  try {
    for (const name of readdirSync(dir)) {
      // 上次写一半留下的临时文件直接清掉
      if (name.endsWith('.tmp')) {
        rmSync(join(dir, name), { force: true })
        continue
      }
      if (name.endsWith(ASSETS_SUFFIX)) {
        const id = name.slice(0, -ASSETS_SUFFIX.length)
        if (!known.has(id)) rmSync(join(dir, name), { recursive: true, force: true })
        continue
      }
      if (!name.endsWith('.json')) continue
      const base = basename(name, '.json')
      // 旧段归档文件名 <id>.segN.json 按所属任务判断（2026-12-30）
      const segMatch = /^(.*)\.seg\d+$/.exec(base)
      const ownerId = segMatch ? segMatch[1] : base
      if (known.has(ownerId)) continue
      rmSync(join(dir, name), { force: true })
    }
  } catch (err) {
    // 目录还不存在属于正常情况
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[agent] 清理对话记录失败：', (err as Error).message)
    }
  }
}

/** 读任务记录；文件不存在返回 []，存在但损坏返回 null（调用方决定是否报错）。 */
export function loadTranscript(id: string, dir: string): AgentMessage[] | null {
  const file = transcriptFile(id, dir)
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: unknown
      messages?: unknown
    }
    if (
      (raw?.version !== TRANSCRIPT_VERSION && raw?.version !== LEGACY_TRANSCRIPT_VERSION) ||
      !Array.isArray(raw.messages)
    ) {
      return null
    }
    const filtered = raw.messages.filter(
      (item): item is AgentMessage =>
        Boolean(item && typeof item === 'object' && typeof (item as { role?: unknown }).role === 'string')
    )
    const assets = assetsDir(id, dir)
    const messages =
      raw.version === TRANSCRIPT_VERSION ? filtered.map((item) => restoreMessage(item, assets)) : filtered
    // 防御旧文件/手工改过的文件：开头的系统提示一律不认（恢复时按当天配置重建）；
    // 带 transcriptRecap 标记的概要保留（它就是文件的第一条 system）。
    let start = 0
    while (start < messages.length) {
      const item = messages[start] as LooseMessage
      if (item.role !== 'system' || item.transcriptRecap === true) break
      start += 1
    }
    return start > 0 ? messages.slice(start) : messages
  } catch (err) {
    console.warn('[agent] 对话记录读取失败：', (err as Error).message)
    return null
  }
}

function readAsset(assets: string, ref: string): string | null {
  try {
    return readFileSync(join(assets, `${ref}${ASSET_FILE_SUFFIX}`), 'utf8')
  } catch {
    return null
  }
}

/** 把落盘时的资源引用还原成原始内容（缺失资源用稳定占位，不阻断恢复） */
function restoreMessage(raw: AgentMessage, assets: string): AgentMessage {
  const msg = { ...(raw as Loose) } as Loose
  if (typeof msg.contentRef === 'string') {
    msg.content = readAsset(assets, msg.contentRef) ?? '[历史内容文件缺失]'
    delete msg.contentRef
  }
  if (Array.isArray(msg.content)) {
    msg.content = msg.content.map((block) => restoreBlock(block, assets))
  }
  return msg as unknown as AgentMessage
}

function restoreBlock(block: unknown, assets: string): unknown {
  if (!block || typeof block !== 'object') return block
  const item = { ...(block as Loose) }
  if (typeof item.textRef === 'string') {
    item.text = readAsset(assets, item.textRef) ?? '[历史内容文件缺失]'
    delete item.textRef
  }
  if (typeof item.thinkingRef === 'string') {
    item.thinking = readAsset(assets, item.thinkingRef) ?? '[历史思考内容文件缺失]'
    delete item.thinkingRef
  }
  if (typeof item.dataRef === 'string') {
    const data = readAsset(assets, item.dataRef)
    delete item.dataRef
    if (data === null) {
      return { type: 'text', text: '[历史图片已丢失]' }
    }
    item.data = data
  }
  if (typeof item.argumentsRef === 'string') {
    const serialized = readAsset(assets, item.argumentsRef)
    delete item.argumentsRef
    if (serialized === null) {
      item.arguments = {}
    } else {
      try {
        item.arguments = JSON.parse(serialized) as unknown
      } catch {
        item.arguments = {}
      }
    }
  }
  return item
}

interface AssetWriter {
  dir: string
  refs: Set<string>
  ready: boolean
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/** 写入内容寻址资源文件（相同内容复用同一文件），返回引用 id */
function putAsset(writer: AssetWriter, text: string): string {
  const hash = hashText(text)
  const name = `${hash}${ASSET_FILE_SUFFIX}`
  writer.refs.add(name)
  if (!writer.ready) {
    mkdirSync(writer.dir, { recursive: true })
    writer.ready = true
  }
  const file = join(writer.dir, name)
  if (!existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  }
  return hash
}

/** 删除本次保存未引用的旧资源（历史被裁剪/内容更新后留下的文件） */
function pruneUnusedAssets(writer: AssetWriter): void {
  let names: string[]
  try {
    names = readdirSync(writer.dir)
  } catch {
    return
  }
  for (const name of names) {
    if (writer.refs.has(name)) continue
    if (!name.endsWith(ASSET_FILE_SUFFIX) && !name.endsWith('.tmp')) continue
    try {
      rmSync(join(writer.dir, name), { force: true })
    } catch {
      /* 单个资源清理失败不影响本次保存 */
    }
  }
}

/** 把超出内联阈值的字段换成资源引用（读取时 restoreBlock 原样还原） */
function encodeMessage(raw: AgentMessage, writer: AssetWriter): AgentMessage {
  const msg = { ...(raw as Loose) } as Loose
  if (typeof msg.content === 'string') {
    if (msg.content.length > MAX_INLINE_CHARS) {
      msg.contentRef = putAsset(writer, msg.content)
      msg.content = ''
    }
  } else if (Array.isArray(msg.content)) {
    msg.content = msg.content.map((block) => encodeBlock(block, writer))
  }
  return msg as unknown as AgentMessage
}

function encodeBlock(block: unknown, writer: AssetWriter): unknown {
  if (!block || typeof block !== 'object') return block
  const item = { ...(block as Loose) }
  if (item.type === 'text' && typeof item.text === 'string' && item.text.length > MAX_INLINE_CHARS) {
    item.textRef = putAsset(writer, item.text)
    item.text = ''
    return item
  }
  if (
    item.type === 'thinking' &&
    typeof item.thinking === 'string' &&
    item.thinking.length > MAX_INLINE_CHARS
  ) {
    item.thinkingRef = putAsset(writer, item.thinking)
    item.thinking = ''
    return item
  }
  if (item.type === 'image' && typeof item.data === 'string' && item.data.length > 0) {
    // 图片 base64 一律落资源文件，不塞进 transcript JSON
    item.dataRef = putAsset(writer, item.data)
    item.data = ''
    return item
  }
  if (item.type === 'toolCall') {
    let serialized = ''
    try {
      serialized = JSON.stringify(item.arguments) ?? ''
    } catch {
      serialized = ''
    }
    if (serialized.length > MAX_INLINE_CHARS) {
      item.argumentsRef = putAsset(writer, serialized)
      item.arguments = {}
    }
  }
  return item
}

/**
 * 保存任务记录（整文件原子写）。
 *
 * @param recap 有消息被预算裁掉时，写在最前面的概要（由调用方用任务/步骤生成）
 */
export function saveTranscript(
  id: string,
  messages: readonly AgentMessage[],
  recap: string,
  dir: string
): TranscriptSaveResult {
  const cleaned = sanitizeMessages(messages)
  const { kept, dropped } = trimMessages(cleaned, MAX_TRANSCRIPT_CHARS, MAX_TRANSCRIPT_MESSAGES)
  if (kept.length === 0) return { saved: false, dropped }

  const base: AgentMessage[] =
    dropped > 0 && recap.trim()
      ? [
          {
            role: 'system',
            content: clip(recap, MAX_RECAP_CHARS),
            timestamp: Date.now(),
            // 标记：旧概要在重新裁剪时丢弃，避免多次恢复后概要越滚越多
            transcriptRecap: true
          } as unknown as AgentMessage,
          // 旧概要不能留在新概要后面（防止概要叠加）
          ...kept.filter(
            (item) =>
              !(
                (item as LooseMessage).role === 'system' &&
                (item as Loose).transcriptRecap === true
              )
          )
        ]
      : kept

  const writer: AssetWriter = { dir: assetsDir(id, dir), refs: new Set(), ready: false }
  try {
    const stored = base.map((message) => encodeMessage(message, writer))
    mkdirSync(dir, { recursive: true })
    const file = transcriptFile(id, dir)
    const tmp = `${file}.tmp`
    const body = JSON.stringify({ version: TRANSCRIPT_VERSION, savedAt: Date.now(), messages: stored })
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, file)
    pruneUnusedAssets(writer)
    return { saved: true, dropped }
  } catch (err) {
    console.warn('[agent] 对话记录写入失败：', (err as Error).message)
    return { saved: false, dropped }
  }
}

// ------------------------------------------------------------------ 清理 / 压缩

type Loose = Record<string, unknown>
type LooseMessage = Loose & { role?: unknown }

/**
 * 把运行中的消息变成可落盘、可恢复的形状（不修改原数组/对象；2026-12-28）：
 *  - 只去掉最前面的基座 system（恢复时按当前配置重建；历史里的中途 system/概要保留）；
 *  - toolResult 去掉只给界面看的 details / nestedCalls；
 *  - 内容（思考/图片/工具结果/参数）原样保留，交由 encodeMessage 把大字段落资源文件；
 *  - 末尾「有 toolCall 没有结果」的半轮整段丢掉，避免恢复后请求被 API 拒绝。
 */
export function sanitizeMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  const list = messages.filter(
    (item): item is AgentMessage =>
      Boolean(item && typeof item === 'object' && typeof (item as LooseMessage).role === 'string')
  )
  // 只去掉第一条基座 system：loadTranscript 之后 Agent 会重新 prepend 新的 system，
  // 而紧随其后的 transcriptRecap/中途 system 属于历史前缀，必须保留。
  let start = 0
  if (list.length > 0 && (list[0] as LooseMessage).role === 'system') start = 1

  const out: AgentMessage[] = []
  for (const raw of list.slice(start)) {
    const role = (raw as LooseMessage).role
    if (role === 'system') {
      out.push({ ...(raw as Loose) } as AgentMessage)
      continue
    }
    if (role === 'user') {
      out.push(cloneWithContent(raw as Loose))
      continue
    }
    if (role === 'assistant') {
      out.push(cloneWithContent(raw as Loose))
      continue
    }
    if (role === 'toolResult') {
      // details / nestedCalls 只给界面看，不发给模型，不落盘
      const rest: Loose = { ...(raw as Loose) }
      delete rest.details
      delete rest.nestedCalls
      out.push(cloneWithContent(rest))
      continue
    }
    // 未知 role：不猜，直接丢弃
  }
  return dropDanglingTail(out)
}

function cloneWithContent(raw: Loose): AgentMessage {
  const content = raw.content
  return {
    ...raw,
    content: Array.isArray(content)
      ? content.map((block) =>
          block && typeof block === 'object' ? { ...(block as Loose) } : block
        )
      : content
  } as AgentMessage
}

/** 末尾半轮工具调用（应用被关掉/中止时）整段丢弃。 */
export function dropDanglingTail(messages: AgentMessage[]): AgentMessage[] {
  const out = messages.slice()
  for (;;) {
    let lastAssistant = -1
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if ((out[i] as LooseMessage).role === 'assistant') {
        lastAssistant = i
        break
      }
    }
    if (lastAssistant < 0) break
    const calls = toolCallIds(out[lastAssistant])
    if (calls.length === 0) break
    const answered = new Set<string>()
    for (let i = lastAssistant + 1; i < out.length; i += 1) {
      const item = out[i] as LooseMessage
      if (item.role === 'toolResult' && typeof item.toolCallId === 'string') {
        answered.add(item.toolCallId)
      }
    }
    if (calls.every((id) => answered.has(id))) break
    out.splice(lastAssistant)
  }
  return out
}

function toolCallIds(message: AgentMessage): string[] {
  const content = (message as LooseMessage).content
  if (!Array.isArray(content)) return []
  return content
    .filter((block): block is Loose => Boolean(block && typeof block === 'object'))
    .filter((block) => block.type === 'toolCall' && typeof block.id === 'string')
    .map((block) => block.id as string)
}

/** 从末尾保留消息直到超出预算，然后把开头对齐到最近一条 user/system 消息。 */
export function trimMessages(
  messages: readonly AgentMessage[],
  maxChars: number,
  maxCount: number
): { kept: AgentMessage[]; dropped: number } {
  if (messages.length === 0) return { kept: [], dropped: 0 }
  let start = messages.length
  let used = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const size = estimateChars(messages[i])
    const first = start === messages.length
    if (!first && (used + size > maxChars || messages.length - i > maxCount)) break
    used += size
    start = i
  }
  // 不能从工具结果/助手消息中间开始：对齐到最近一条 user（或概要 system）
  let aligned = start
  while (aligned < messages.length) {
    const role = (messages[aligned] as LooseMessage).role
    if (role === 'user' || role === 'system') break
    aligned += 1
  }
  if (aligned >= messages.length) {
    // 末尾这段本身没有 user（例如只剩最后一条助手回复）：向前找最近的 user，
    // 宁可略微超预算，也要保住最后一条用户消息及其回复
    let fallback = -1
    for (let i = start - 1; i >= 0; i -= 1) {
      const role = (messages[i] as LooseMessage).role
      if (role === 'user' || role === 'system') {
        fallback = i
        break
      }
    }
    if (fallback < 0) {
      // 整段都没有 user/system：放弃，避免留下孤立的工具结果
      return { kept: [], dropped: messages.length }
    }
    aligned = fallback
  }
  return { kept: messages.slice(aligned), dropped: aligned }
}

/** 字符预算估算：图片 base64 不计入（按固定标记），其它原样按 JSON 长度 */
function estimateChars(message: AgentMessage): number {
  try {
    return JSON.stringify(message, (key, value) => {
      if (key === 'data' && typeof value === 'string' && value.length > 256) {
        return `<image:${value.length}>`
      }
      return value
    }).length
  } catch {
    return 0
  }
}

// ------------------------------------------------------------------ 小工具

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
