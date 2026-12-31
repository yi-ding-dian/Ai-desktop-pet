/**
 * 任务模式上下文压缩（2026-12-25）：两级策略。
 *
 * 1. microcompact（轻清理，不调用模型）：早期工具结果换成一行占位，保留最近
 *    KEEP_RECENT_TOOL_RESULTS 个完整结果；挂在 buildAgent 的 transformContext 上，
 *    每次请求前自动执行（不影响 agent.state.messages 本身，只影响发给模型的请求）。
 *    请求路径启用「阈值 + 批量」：未清理的旧结果合计超过 MICROCOMPACT_TRIGGER_CHARS 才
 *    集中清一次，避免每新增一个工具结果就改写历史前缀导致前缀缓存（DeepSeek 自动缓存）失效。
 * 2. full compact（整段压缩）：较早对话交模型生成摘要，替换为「摘要 + 最近若干轮原文」。
 *    手动（任务页「压缩上下文」，可选结构化/简要摘要/仅清理工具结果 + 保留轮数）与
 *    自动（上下文占用 ≥ COMPACT_THRESHOLD，下一轮开始前）共用。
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
/** 手动压缩可选的保留轮数（2026-12-30；默认 2，0 = 全部进摘要不保留原文） */
export const COMPACT_KEEP_TURN_OPTIONS = [0, 1, 2, 3, 5] as const
/** 手动压缩的最小上下文：绝对下限 20k tokens，或模型窗口的 5%（取大者；2026-12-30） */
export const COMPACT_MIN_CONTEXT_TOKENS = 20_000
export const COMPACT_MIN_CONTEXT_RATIO = 0.05
/**
 * 保留原文部分的字符上限（约 13k token）：从最后一轮往前累加，超上限就把更早的
 * 整轮舍去进摘要（不拆轮、不截断轮内消息）；当前最近 1 轮无论多大都保留。
 */
export const COMPACT_MAX_RECENT_CHARS = 40_000

export const CLEARED_TOOL_RESULT_TEXT =
  '[早期工具输出已清理以节省上下文；需要时请重新执行工具]'

/** 提醒类注入消息的文本前缀（以 user 消息注入；与 runtime/reminders-bridge 一致） */
export const INJECTED_NOTICE_PREFIX = '（系统提醒）'
/** 压缩摘要消息的开头标记（同样不算用户轮次；2026-12-30） */
export const COMPACT_SUMMARY_MARK = 'This session is being continued from a previous conversation'
export const COMPACT_SUMMARY_PREFIX =
  `${COMPACT_SUMMARY_MARK} that ran out of context. ` +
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

export const COMPACT_BRIEF_SYSTEM_PROMPT = `你是对话摘要助手。请把给出的对话压缩成一份简要摘要，让另一个模型（没有之前的上下文）能继续完成同样的工作。

要求（用中文）：
- 只输出摘要正文，不要加开场白或结束语，不要调用工具；
- 必须包含以下小节（没有内容的写「无」）：
1. 目标：用户的原始请求与当前目标
2. 进展：已完成的关键步骤与结论
3. 文件：修改/查阅过的文件路径与改动要点
4. 待办下一步：尚未完成的任务与可执行的下一步
- 保留具体路径、命令、参数与结论；不要编造对话中没有的信息。`

export type CompactSummaryMode = 'structured' | 'brief'

/** 摘要模式对应的系统提示词（2026-12-30）：结构化（详细 9 节）/ 简要（4 项） */
export function compactSystemPrompt(mode: CompactSummaryMode): string {
  return mode === 'brief' ? COMPACT_BRIEF_SYSTEM_PROMPT : COMPACT_SYSTEM_PROMPT
}

export const COMPACT_INSTRUCTION = '请对以上整个对话生成摘要（只输出摘要正文）。'

type Loose = Record<string, unknown>

function roleOf(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const role = (message as Loose).role
  return typeof role === 'string' ? role : ''
}

/** 消息正文文本（字符串或文本块拼接；不含 thinking/toolCall） */
function messageText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const content = (message as Loose).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is Loose => Boolean(block) && typeof block === 'object')
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('')
}

/**
 * 是否为注入的非用户 user 消息（系统提醒 / 上一次压缩摘要；2026-12-30）。
 * 切轮时跳过它们，让「保留 N 轮原文」与界面「第 N 轮」口径一致。
 */
export function isInjectedUserMessage(message: AgentMessage): boolean {
  if (roleOf(message) !== 'user') return false
  const text = messageText(message).trimStart()
  return (
    text.startsWith(INJECTED_NOTICE_PREFIX) || text.startsWith(COMPACT_SUMMARY_MARK)
  )
}

/** 是否为整段压缩生成的摘要消息（压缩后新一段的起点；2026-12-30） */
export function isCompactSummaryMessage(message: AgentMessage): boolean {
  if (roleOf(message) !== 'user') return false
  return messageText(message).trimStart().startsWith(COMPACT_SUMMARY_MARK)
}

/** 规范化手动压缩保留轮数：非数字回落默认 2，夹在 0~5 的整数 */
export function normalizeCompactKeepTurns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return COMPACT_KEEP_RECENT_TURNS
  const rounded = Math.floor(value)
  return Math.min(5, Math.max(0, rounded))
}

/** 手动压缩的最小上下文阈值（20k 或窗口的 5%，取大者） */
export function minCompactContextTokens(window?: number): number {
  const byRatio =
    typeof window === 'number' && Number.isFinite(window) && window > 0
      ? Math.ceil(window * COMPACT_MIN_CONTEXT_RATIO)
      : 0
  return Math.max(COMPACT_MIN_CONTEXT_TOKENS, byRatio)
}

/**
 * 手动压缩前校验上下文是否太短（2026-12-30）：太短返回提示文案，可压缩返回 null。
 * 自动压缩由 95% 阈值触发，不走这个检查。
 */
export function compactTooShortReason(used?: number, window?: number): string | null {
  const min = minCompactContextTokens(window)
  if (typeof used !== 'number' || !Number.isFinite(used) || used <= 0) {
    return `上下文较短（不足 ${formatCompactTokens(min)}），无需压缩`
  }
  if (used < min) {
    return `上下文较短（${formatCompactTokens(used)} < ${formatCompactTokens(min)}），无需压缩`
  }
  return null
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
 * 「轮」按最后几条真实 user 消息切分（从最后一条 user 起算一轮，一直到下一条 user 前）：
 *  - 系统提醒 / 上一次压缩摘要这类注入的 user 消息不算轮次边界（2026-12-30，与界面轮次一致）；
 *  - 存在上次压缩摘要时，只有摘要之后的「新段」轮次可被保留（跳过摘要后仍保留的旧段原文
 *    轮次 skipAfterSummaryTurns；压缩前轮次一律进新摘要，2026-12-30）；
 *  - 最多保留最近 maxRecentTurns 轮（默认 2；0 = 不保留原文，全部进摘要）；
 *    每轮内的旧工具结果再做一次轻清理；
 *  - 保留原文合计字符超过 maxRecentChars（默认 40k）时，从更早的轮次整轮舍去
 *    （进摘要；不拆轮、不截断轮内消息，保证 toolCall/toolResult 成对合法）；
 *  - 当前最近 1 轮无论多大都保留；没有 user 消息、当前段无轮次或 maxRecentTurns=0 时只保留摘要。
 */
export function buildCompactedMessages(
  messages: readonly AgentMessage[],
  summary: string,
  options: {
    maxRecentTurns?: number
    maxRecentChars?: number
    keepRecentToolResults?: number
    /** 上次压缩保留在摘要之后的旧段原文轮数（再次压缩时跳过的轮数；2026-12-30） */
    skipAfterSummaryTurns?: number
  } = {}
): { messages: AgentMessage[]; keptRecent: number; keptTurns: number; dropped: number } {
  let headEnd = 0
  while (headEnd < messages.length && roleOf(messages[headEnd]) === 'system') headEnd += 1
  const head = messages.slice(0, headEnd)
  const body = messages.slice(headEnd)

  const maxTurns = Math.max(0, Math.floor(options.maxRecentTurns ?? COMPACT_KEEP_RECENT_TURNS))
  const maxChars = Math.max(0, options.maxRecentChars ?? COMPACT_MAX_RECENT_CHARS)
  const keepToolResults = options.keepRecentToolResults ?? COMPACT_KEEP_TOOL_RESULTS

  // 真实用户轮次边界 + 最后一条压缩摘要位置：存在摘要时只算摘要后的新段，
  // 并跳过上次压缩保留的旧段原文轮次（压缩前不再保留原文；2026-12-30）
  const allUserIndexes: number[] = []
  let lastSummaryIndex = -1
  for (let i = 0; i < body.length; i += 1) {
    if (isCompactSummaryMessage(body[i])) lastSummaryIndex = i
    if (roleOf(body[i]) === 'user' && !isInjectedUserMessage(body[i])) allUserIndexes.push(i)
  }
  let userIndexes = allUserIndexes
  if (lastSummaryIndex >= 0) {
    const skip = Math.max(0, Math.floor(options.skipAfterSummaryTurns ?? 0))
    userIndexes = allUserIndexes.filter((index) => index > lastSummaryIndex).slice(skip)
  }
  let keptTurns = 0
  let start = -1
  let recent: AgentMessage[] = []
  if (maxTurns > 0 && userIndexes.length > 0) {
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
