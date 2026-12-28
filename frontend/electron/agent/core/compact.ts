/**
 * 任务模式上下文压缩（2026-12-25）：两级策略。
 *
 * 1. microcompact（轻清理，不调用模型）：早期工具结果换成一行占位，保留最近
 *    KEEP_RECENT_TOOL_RESULTS 个完整结果；挂在 buildAgent 的 transformContext 上，
 *    每次请求前自动执行（不影响 agent.state.messages 本身，只影响发给模型的请求）。
 *    请求路径启用「阈值 + 批量」：未清理的旧结果合计超过 MICROCOMPACT_TRIGGER_CHARS 才
 *    集中清一次，避免每新增一个工具结果就改写历史前缀导致前缀缓存（DeepSeek 自动缓存）失效。
 * 2. full compact（整段压缩）：较早对话交模型生成结构化摘要，替换为「摘要 + 最近一轮原文」。
 *    手动（任务页「压缩上下文」）与自动（上下文占用 ≥ COMPACT_THRESHOLD，下一轮开始前）共用。
 *
 * 纯函数（无 Electron 依赖），离线自测见 compact.test.ts。
 */
import type { AgentMessage } from '@earendil-works/pi-agent-core'

/** 自动压缩阈值：上下文占用达到 95% 时在下一轮开始前触发（2026-12-26 从 80% 调到 95%） */
export const COMPACT_THRESHOLD = 0.95
/** 每次请求前保留最近多少个工具结果完整（其余达到阈值后批量轻清理） */
export const KEEP_RECENT_TOOL_RESULTS = 8
/**
 * 轻清理的触发阈值：保留区之外未清理的工具结果正文合计超过这么多字符（约 15k token）
 * 才批量清一次。不设阈值就变成每新增一个结果都改写历史前缀，前缀缓存反复失效。
 */
export const MICROCOMPACT_TRIGGER_CHARS = 60_000
/** 生成摘要时输入的最近工具结果保留数（比正常请求更少，省摘要自身的 token） */
export const COMPACT_INPUT_KEEP_TOOL_RESULTS = 2
/** 整段压缩后最近轮次里每轮保留的工具结果数 */
export const COMPACT_KEEP_TOOL_RESULTS = 2
/** 整段压缩后最多保留最近几轮原文（按 user 消息切轮；2026-12-25） */
export const COMPACT_KEEP_RECENT_TURNS = 2
/**
 * 保留原文部分的字符上限（约 13k token）：从最后一轮往前累加，超上限就把更早的
 * 整轮舍去进摘要（不拆轮、不截断轮内消息）；当前最近 1 轮无论多大都保留。
 */
export const COMPACT_MAX_RECENT_CHARS = 40_000

export const CLEARED_TOOL_RESULT_TEXT =
  '[早期工具输出已清理以节省上下文；需要时请重新执行工具]'

export const COMPACT_SUMMARY_PREFIX =
  'This session is being continued from a previous conversation that ran out of context. ' +
  'The summary below covers the earlier portion of the conversation.\n\n'
export const COMPACT_SUMMARY_SUFFIX =
  '\n\n（以上是较早对话的摘要；后面是最近对话原文。请基于摘要与最近消息继续工作，不要重复已完成的工作。）'

export const COMPACT_SYSTEM_PROMPT = `你是对话摘要助手。请把给出的对话压缩成一份详细摘要，让另一个模型（没有之前的上下文）能无缝继续完成同样的工作。

要求（用中文）：
- 只输出摘要正文，不要加开场白或结束语，不要调用工具；
- 必须包含以下小节（没有内容的写「无」）：
1. 用户的原始请求与意图
2. 关键技术概念
3. 涉及的文件与代码（路径、改了什么、关键片段要点）
4. 遇到的错误与修复
5. 问题解决过程
6. 用户的所有消息（非工具调用，保留原意）
7. 待办任务
8. 当前工作进展
9. 下一步（可执行的下一步）
- 保留具体路径、命令、参数与结论；不要编造对话中没有的信息。`

export const COMPACT_INSTRUCTION = '请对以上整个对话生成摘要（只输出摘要正文）。'

type Loose = Record<string, unknown>

function roleOf(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const role = (message as Loose).role
  return typeof role === 'string' ? role : ''
}

/** 去掉开头连续的 system 消息（压缩摘要/请求不需要旧 system 提示词） */
export function stripLeadingSystem(messages: readonly AgentMessage[]): AgentMessage[] {
  let start = 0
  while (start < messages.length && roleOf(messages[start]) === 'system') start += 1
  return messages.slice(start)
}

/** 工具结果是否已经被轻清理过（幂等判断） */
function isClearedToolResult(message: AgentMessage): boolean {
  const content = (message as Loose).content
  if (typeof content === 'string') return content === CLEARED_TOOL_RESULT_TEXT
  if (!Array.isArray(content)) return false
  const texts = content
    .filter((block): block is Loose => Boolean(block) && typeof block === 'object')
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
  return texts.length === 1 && texts[0] === CLEARED_TOOL_RESULT_TEXT
}

/**
 * 轻清理：把除最近 keep 个之外的 toolResult 正文替换成占位（保留 toolCallId/toolName/
 * isError 等结构，消息序列保持合法；不修改原数组与原对象）。
 *
 * 传 triggerChars 时改为「阈值 + 批量」：只有保留区外的未清理工具结果正文合计超过
 * triggerChars 才一次清掉（否则原样返回）；不传则保持逐次清理（压缩重组时用）。
 */
export function microcompactMessages(
  messages: readonly AgentMessage[],
  options: { keepRecentToolResults?: number; triggerChars?: number } = {}
): { messages: AgentMessage[]; cleared: number } {
  const keep = Math.max(0, options.keepRecentToolResults ?? KEEP_RECENT_TOOL_RESULTS)
  const triggerChars = options.triggerChars ?? Number.POSITIVE_INFINITY
  const keepIdx = new Set<number>()
  let seen = 0
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (roleOf(messages[i]) !== 'toolResult') continue
    if (seen < keep) {
      keepIdx.add(i)
      seen += 1
    }
  }
  // 阈值模式：保留区外没有积累到阈值就不动历史（保持前缀稳定，缓存可命中）
  if (Number.isFinite(triggerChars)) {
    let pendingChars = 0
    for (let i = 0; i < messages.length; i += 1) {
      if (keepIdx.has(i) || roleOf(messages[i]) !== 'toolResult') continue
      if (isClearedToolResult(messages[i])) continue
      pendingChars += estimateMessagesChars([messages[i]])
    }
    if (pendingChars <= triggerChars) return { messages: [...messages], cleared: 0 }
  }
  let cleared = 0
  const out = messages.map((message, index) => {
    if (roleOf(message) !== 'toolResult' || keepIdx.has(index)) return message
    if (isClearedToolResult(message)) return message
    cleared += 1
    const loose = message as Loose
    const content = loose.content
    if (typeof content === 'string') {
      return { ...loose, content: CLEARED_TOOL_RESULT_TEXT } as unknown as AgentMessage
    }
    return {
      ...loose,
      content: [{ type: 'text', text: CLEARED_TOOL_RESULT_TEXT }]
    } as unknown as AgentMessage
  })
  return { messages: out, cleared }
}

/**
 * 整段压缩后的消息重组：头部 system 保留 → 摘要（user 角色）→ 最近几轮原文。
 *
 * 「轮」按最后几条 user 消息切分（从最后一条 user 起算一轮，一直到下一条 user 前）：
 *  - 最多保留最近 maxRecentTurns 轮（默认 2）；每轮内的旧工具结果再做一次轻清理；
 *  - 保留原文合计字符超过 maxRecentChars（默认 40k）时，从更早的轮次整轮舍去
 *    （进摘要；不拆轮、不截断轮内消息，保证 toolCall/toolResult 成对合法）；
 *  - 当前最近 1 轮无论多大都保留；没有 user 消息时只保留摘要。
 */
export function buildCompactedMessages(
  messages: readonly AgentMessage[],
  summary: string,
  options: {
    maxRecentTurns?: number
    maxRecentChars?: number
    keepRecentToolResults?: number
  } = {}
): { messages: AgentMessage[]; keptRecent: number; keptTurns: number; dropped: number } {
  let headEnd = 0
  while (headEnd < messages.length && roleOf(messages[headEnd]) === 'system') headEnd += 1
  const head = messages.slice(0, headEnd)
  const body = messages.slice(headEnd)

  const maxTurns = Math.max(1, Math.floor(options.maxRecentTurns ?? COMPACT_KEEP_RECENT_TURNS))
  const maxChars = Math.max(0, options.maxRecentChars ?? COMPACT_MAX_RECENT_CHARS)
  const keepToolResults = options.keepRecentToolResults ?? COMPACT_KEEP_TOOL_RESULTS

  const userIndexes: number[] = []
  for (let i = 0; i < body.length; i += 1) {
    if (roleOf(body[i]) === 'user') userIndexes.push(i)
  }
  let keptTurns = 0
  let start = -1
  let recent: AgentMessage[] = []
  if (userIndexes.length > 0) {
    let chars = 0
    for (let turn = userIndexes.length - 1; turn >= 0; turn -= 1) {
      const from = userIndexes[turn]
      const to = turn + 1 < userIndexes.length ? userIndexes[turn + 1] : body.length
      const cleaned = microcompactMessages(body.slice(from, to), {
        keepRecentToolResults: keepToolResults
      }).messages
      const turnChars = estimateMessagesChars(cleaned)
      if (keptTurns === 0) {
        // 当前最近一轮无论多大都保留
        start = from
        keptTurns = 1
        chars = turnChars
        continue
      }
      if (keptTurns >= maxTurns) break
      if (chars + turnChars > maxChars) break
      start = from
      keptTurns += 1
      chars += turnChars
    }
    if (start >= 0) {
      recent = microcompactMessages(body.slice(start), {
        keepRecentToolResults: keepToolResults
      }).messages
    }
  }

  const summaryMessage = {
    role: 'user',
    content: `${COMPACT_SUMMARY_PREFIX}${summary.trim()}${COMPACT_SUMMARY_SUFFIX}`,
    timestamp: Date.now()
  } as unknown as AgentMessage

  return {
    messages: [...head, summaryMessage, ...recent],
    keptRecent: recent.length,
    keptTurns,
    dropped: body.length - recent.length
  }
}

/** 上下文占用是否达到自动压缩阈值 */
export function shouldAutoCompact(
  used: number | undefined,
  window: number | undefined,
  threshold: number = COMPACT_THRESHOLD
): boolean {
  if (typeof used !== 'number' || typeof window !== 'number') return false
  if (used <= 0 || window <= 0) return false
  return used / window >= threshold
}

/** 粗估消息字符数（内容文本 + 工具名；图片按 600 字符计） */
export function estimateMessagesChars(messages: readonly AgentMessage[]): number {
  let chars = 0
  const addBlock = (block: unknown): void => {
    if (!block || typeof block !== 'object') return
    const item = block as Loose
    if (item.type === 'text' && typeof item.text === 'string') {
      chars += item.text.length
    } else if (item.type === 'thinking' && typeof item.thinking === 'string') {
      chars += item.thinking.length
    } else if (item.type === 'toolCall') {
      chars += JSON.stringify(item.arguments ?? {}).length
    } else if (item.type === 'image') {
      chars += 600
    }
  }
  for (const message of messages) {
    const content = (message as Loose).content
    if (typeof content === 'string') chars += content.length
    else if (Array.isArray(content)) content.forEach(addBlock)
    const toolName = (message as Loose).toolName
    if (typeof toolName === 'string') chars += toolName.length
  }
  return chars
}

/** 粗估消息 token（字符 / 3；中文占比高时比 /4 保守；仅用于压缩后展示的即时估算） */
export function estimateMessagesTokens(messages: readonly AgentMessage[]): number {
  return Math.ceil(estimateMessagesChars(messages) / 3)
}

/** token 数紧凑展示（12.3k / 980） */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`
  return String(Math.round(count))
}
