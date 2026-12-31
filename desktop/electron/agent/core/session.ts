/** 任务服务的会话模型、常量与通用小工具。 */
import type { Agent } from '@earendil-works/pi-agent-core'
import type { TokenPrice } from '../model/pricing'
import type {
  AgentAttachment,
  AgentQuestionRequest,
  AgentState,
  AgentStep,
  AgentTaskSegment,
  AgentUsage,
  ExecutionMode
} from '../types'

/** 确认卡等待上限（ms）：到点按拒绝处理 */
export const APPROVAL_TIMEOUT_MS = 120_000
/** 单任务单轮总时长上限（ms） */
export const TASK_TIMEOUT_MS = 30 * 60 * 1000
/** 步骤数量上限（超出丢最旧的已结束步骤） */
export const MAX_STEPS = 200
/** 单条步骤正文上限（字符；2026-12-25 12,000 → 60,000：思考过程太长时不再过早截断） */
export const MAX_STEP_DETAIL = 60_000
/** 单个任务保留的来源条数上限（跨多次搜索按 URL 去重后） */
export const MAX_SOURCES = 60
/** 状态推送节流（ms） */
export const PUSH_THROTTLE_MS = 120
/** 落盘防抖（ms） */
export const SAVE_DEBOUNCE_MS = 1500
/** 单轮最多附件数（与对话模式一致） */
export const MAX_ATTACHMENTS = 3
/** 图片附件上限（字节）与文本附件内联上限（字符） */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const MAX_INLINE_TEXT = 20_000
export const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

/** 最多保留多少个「可续聊」的 Agent（超出按最久未用释放，只影响续聊，不影响回看） */
export const MAX_LIVE_AGENTS = 5

export interface LlmKeyPayload {
  key: string
  baseUrl: string
  model: string
}

export type StateListener = (state: AgentState) => void
export type TasksListener = (tasks: import('../types').AgentTaskSummary[]) => void

export interface PendingApproval {
  id: string
  timer: NodeJS.Timeout
  resolve: (allow: boolean) => void
}

/** 待回答的提问（在途时 state.question 同步展示） */
export interface PendingQuestion {
  id: string
  resolve: (answer: string | null) => void
}

/** 一条已发送但尚未被模型处理的插话（2026-12-30） */
export interface PendingSteer {
  /** round 步骤 id */
  stepId: string
  /** 交给 pi-agent steering 队列的消息对象（引用匹配注入事件） */
  message: unknown
  /** 用户原始输入（撤回时回填输入框） */
  text: string
  /** 该轮附件（撤回时回填附件栏） */
  attachments: AgentAttachment[]
}

/** 一个任务的运行期状态（Agent 重启后为 null，仅可回看） */
export interface Session {
  state: AgentState
  agent: Agent | null
  /** 当前执行模式（策略每次调用时读取，支持任务内切换） */
  mode: ExecutionMode
  createdAt: number
  updatedAt: number
  /** 用户追问轮次（round step 用） */
  round: number
  /** 模型调用轮次（turn_start 递增） */
  turn: number
  /** 只有工具调用、没有正文的轮次：usage 暂存到工具行 */
  turnTokens: Map<number, { input: number; output: number }>
  /** 用户附上的文件原路径（read_file 只读放行） */
  attachmentPaths: string[]
  /** 首轮任务附件元数据（2026-12-25；展示用） */
  attachments: AgentAttachment[]
  /** 当前模型单价（null = 未知模型，不做费用估算） */
  price: TokenPrice | null
  /** 本轮已估算费用（人民币元） */
  roundCost: number
  /** 本轮统计起点（一次用户消息 → 模型跑完为止） */
  roundStartedAt: number
  roundCalls: number
  roundInput: number
  roundOutput: number
  roundCache: number
  /** 本轮模型生成时长合计（ms；turn_start → message_end，不含工具执行） */
  roundGenMs: number
  /** 本轮是否调用过 todo（计划模式下据此判断「真的产出了计划」，纯聊天不进 planned） */
  roundPlanned: boolean
  /** 标准模式下本任务是否已确认过「动手」（首次写/改/删强制确认一次） */
  firstWriteConfirmed: boolean
  /** 当前这一轮模型调用的起始时刻（0 = 未在生成中） */
  turnStartedAt: number
  pending: PendingApproval | null
  pendingQuestion: PendingQuestion | null
  /** 确认与提问共用一条链：同一任务不会同时出现两张卡 */
  interactionChain: Promise<unknown>
  /** 运行中插话（steer）里尚未被模型处理的消息：round 步骤 id → 记录（撤回/清理用；2026-12-30） */
  pendingSteers: Map<string, PendingSteer>
  /** 已归档的旧段完整快照（按段号升序；压缩切段时存入；重启时从 agent-segments 加载；2026-12-30） */
  segments: AgentTaskSegment[]
  taskTimer: NodeJS.Timeout | null
  running: boolean
  /** 后台完成、用户尚未查看（点开/回到任务页即清除；不落盘） */
  hasUpdate: boolean
  /** 落盘/内存里有可用于恢复的对话记录（重启后仍能继续聊） */
  hasTranscript: boolean
  /** 自动压缩上下文开关（设置 → 任务；建 Agent 时从配置读取，默认 true） */
  autoCompact: boolean
  /** 正在压缩上下文（防并发；state.compacting 同步给 UI） */
  compacting: boolean
  /** 执行时长计时起点（0 = 未在计时；只统计 preparing/running；2026-12-28） */
  activeSince: number
}

export function zeroUsage(): AgentUsage {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cost: 0 }
}

export function emptyState(): AgentState {
  return {
    id: '',
    status: 'idle',
    task: '',
    workspace: '',
    mode: 'standard',
    steps: [],
    todos: [],
    usage: zeroUsage(),
    resumable: false,
    sources: []
  }
}

/**
 * 用户可见轮次的起点（2026-12-30）：
 *  - 第 1 段：第 1 轮 = 首轮任务原话（占 1），之后每个追问 +1 → 起点 1；
 *  - 段≥2（压缩切出的新段）：没有首轮任务，第 1 个追问就是第 1 轮 → 起点 0。
 */
export function roundBaseOf(state: Pick<AgentState, 'segmentIndex'>): number {
  return (state.segmentIndex ?? 1) > 1 ? 0 : 1
}

/** 当前用户可见轮次号（trace/记录用）：segments.round + 起点 */
export function uiRoundOf(session: Pick<Session, 'round' | 'state'>): number {
  return session.round + roundBaseOf(session.state)
}

/** 从旧记录的文件路径推断附件元数据（只需展示文件名/是否图片；ref 丢失） */
function legacyAttachmentsFromPaths(paths: string[]): AgentAttachment[] {
  const imageExts = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
  return paths
    .filter((path) => typeof path === 'string' && path.length > 0)
    .map((path) => {
      const name = path.split(/[\\/]/).pop() || path
      const dot = name.lastIndexOf('.')
      const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
      return { path, name, kind: imageExts.has(ext) ? 'image' : 'other' } as AgentAttachment
    })
}

/** 把持久化/旧渲染侧传来的模式归一化（未知值回退标准）。 */
export function normalizeMode(value: unknown): ExecutionMode {
  return value === 'auto' || value === 'full' || value === 'plan' || value === 'standard'
    ? value
    : 'standard'
}

/** 错误文案脱敏：去掉可能的 Key 片段 */
export function sanitizeError(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    .replace(/Bearer\s+[A-Za-z0-9._-]{6,}/gi, 'Bearer ***')
    .slice(0, 1000)
}

export function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/**
 * 收尾所有还在 running 的步骤（2026-10-24）。
 *
 * 取消/失败/恢复时会话不再接收 Agent 事件，若不主动关闭，思考/工具步骤会一直
 * 显示“正在思考…”转圈。标成 failed + endedAt，让 UI 停在终态。
 */
export function finalizeRunningSteps(steps: AgentStep[], at: number = Date.now()): void {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]
    if (step.status !== 'running') continue
    step.endedAt = at
    // 被中止的空思考占位（还没等到内容就取消）直接移除：正常完成时 closeThinking 也会删空思考，
    // 否则会留下「执行过程已折叠 1 步：思考 1」这种空步骤（2026-12-29）
    if (step.kind === 'thinking' && (step.detail ?? '').trim() === '') {
      steps.splice(index, 1)
      continue
    }
    step.status = 'failed'
  }
}

/** 新建一个空白会话（start 与懒加载各用一次）。 */
export function createSession(
  id: string,
  task: string,
  workspace: string,
  now: number,
  mode: ExecutionMode = 'standard'
): Session {
  return {
    state: {
      id,
      status: 'queued',
      task,
      workspace,
      mode,
      startedAt: now,
      activeMs: 0,
      segmentIndex: 1,
      segmentStartedAt: now,
      segments: [],
      steps: [],
      todos: [],
      usage: zeroUsage(),
      resumable: false,
      sources: []
    },
    agent: null,
    mode,
    createdAt: now,
    updatedAt: now,
    round: 0,
    turn: 0,
    turnTokens: new Map(),
    attachmentPaths: [],
    attachments: [],
    price: null,
    roundCost: 0,
    roundStartedAt: now,
    roundCalls: 0,
    roundInput: 0,
    roundOutput: 0,
    roundCache: 0,
    roundGenMs: 0,
    roundPlanned: false,
    firstWriteConfirmed: false,
    turnStartedAt: 0,
    pending: null,
    pendingQuestion: null,
    interactionChain: Promise.resolve(),
    pendingSteers: new Map(),
    segments: [],
    taskTimer: null,
    running: false,
    hasUpdate: false,
    hasTranscript: false,
    autoCompact: true,
    compacting: false,
    activeSince: 0
  }
}

/**
 * 从落盘记录恢复（2026-10-25 起支持续聊）。
 *
 * Agent 不在这里建（需要 Key/网络）：只要 transcript 文件在，`hasTranscript`
 * 由服务层标上，首次追问时再按记录重建 Agent。
 */
export function restoreSession(record: {
  id: string
  status: AgentState['status']
  task: string
  title?: string
  workspace: string
  model?: string
  createdAt: number
  updatedAt: number
  steps?: AgentStep[]
  todos?: AgentState['todos']
  usage?: AgentUsage
  sources?: AgentState['sources']
  mode?: ExecutionMode
  summary?: string
  error?: string
  attachmentPaths?: string[]
  /** 首轮附件元数据（2026-12-25；旧记录没有时按 attachmentPaths 兜底） */
  attachments?: AgentAttachment[]
  /** 累计执行时长（2026-12-28；旧记录缺省按墙钟总时长兜底） */
  activeMs?: number
  /** 文件改动已处理到第几轮（2026-12-29；旧记录没有） */
  ackedRound?: number
  /** 每次「标记本轮已处理」的批次记录（2026-12-29；旧记录没有） */
  ackedBatches?: Array<{ toRound: number; at: number }>
  /** 当前压缩段号（2026-12-30；旧记录没有 = 1） */
  segmentIndex?: number
  /** 当前段开始时间（2026-12-30；旧记录没有） */
  segmentStartedAt?: number
  /** 最近一次压缩实际保留在摘要之后的旧段原文轮数（2026-12-30；旧记录没有） */
  compactKeptTurns?: number
}): Session {
  const mode = normalizeMode(record.mode)
  const interrupted =
    record.status === 'queued' ||
    record.status === 'running' ||
    record.status === 'preparing' ||
    record.status === 'waiting'
  // 重启后未送达的插话（pendingSteer）自动移除：内存里的 steering 队列已随进程消失，留着会和上下文不一致（2026-12-30）
  const restoredSteps = (Array.isArray(record.steps) ? record.steps : []).filter(
    (step) => !(step && step.kind === 'round' && step.pendingSteer === true)
  )
  if (interrupted) finalizeRunningSteps(restoredSteps, record.updatedAt)
  // 追问步骤 id 是 round-N、思考步骤是 thinking-<turn>：重启后接着编号，
  // 避免和落盘的旧步骤撞名（撞了会重复渲染、历史定位也会指错）
  let restoredRound = 0
  let restoredTurn = 0
  for (const step of restoredSteps) {
    const match = /^round-(\d+)$/.exec(step.id)
    if (match) restoredRound = Math.max(restoredRound, Number(match[1]))
    if (typeof step.turn === 'number') restoredTurn = Math.max(restoredTurn, step.turn)
  }
  // 首轮附件元数据（2026-12-25）：新记录直接带；旧记录没有则用 attachmentPaths 兜底展示
  const restoredAttachments: AgentAttachment[] =
    Array.isArray(record.attachments) && record.attachments.length > 0
      ? record.attachments.map((item) => ({ ...item }))
      : legacyAttachmentsFromPaths(
          Array.isArray(record.attachmentPaths) ? record.attachmentPaths : []
        )
  return {
    state: {
      id: record.id,
      status: interrupted ? 'cancelled' : record.status,
      task: record.task,
      ...(record.title ? { title: record.title } : {}),
      workspace: record.workspace,
      model: record.model,
      mode,
      startedAt: record.createdAt,
      endedAt: record.updatedAt,
      activeMs:
        typeof record.activeMs === 'number'
          ? record.activeMs
          : Math.max(0, record.updatedAt - record.createdAt),
      steps: restoredSteps,
      todos: Array.isArray(record.todos) ? record.todos : [],
      // 旧记录没有 cost 字段：补默认值，避免累加时 NaN
      usage: { ...zeroUsage(), ...(record.usage ?? {}) },
      resumable: false,
      sources: Array.isArray(record.sources) ? record.sources : [],
      ...(restoredAttachments.length > 0 ? { attachments: restoredAttachments } : {}),
      summary: record.summary,
      ...(typeof record.ackedRound === 'number' && record.ackedRound > 0
        ? { ackedRound: record.ackedRound }
        : {}),
      ...(Array.isArray(record.ackedBatches) && record.ackedBatches.length > 0
        ? {
            ackedBatches: record.ackedBatches
              .filter(
                (item) =>
                  item &&
                  typeof item.toRound === 'number' &&
                  Number.isFinite(item.toRound) &&
                  item.toRound > 0
              )
              .map((item) => ({
                toRound: Math.floor(item.toRound),
                at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0
              }))
          }
        : {}),
      ...(typeof record.segmentIndex === 'number' && record.segmentIndex > 1
        ? { segmentIndex: Math.floor(record.segmentIndex) }
        : {}),
      ...(typeof record.segmentStartedAt === 'number' && record.segmentStartedAt > 0
        ? { segmentStartedAt: record.segmentStartedAt }
        : {}),
      ...(typeof record.compactKeptTurns === 'number'
        ? { compactKeptTurns: record.compactKeptTurns }
        : {}),
      error: interrupted
        ? record.status === 'queued'
          ? '应用重启，排队任务已取消'
          : '应用重启，任务已中断'
        : record.error
    },
    agent: null,
    mode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    round: restoredRound,
    turn: restoredTurn,
    turnTokens: new Map(),
    attachmentPaths: Array.isArray(record.attachmentPaths) ? [...record.attachmentPaths] : [],
    attachments: restoredAttachments,
    price: null,
    roundCost: 0,
    roundStartedAt: 0,
    roundCalls: 0,
    roundInput: 0,
    roundOutput: 0,
    roundCache: 0,
    roundGenMs: 0,
    roundPlanned: false,
    firstWriteConfirmed: false,
    turnStartedAt: 0,
    pending: null,
    pendingQuestion: null,
    interactionChain: Promise.resolve(),
    pendingSteers: new Map(),
    segments: [],
    taskTimer: null,
    running: false,
    hasUpdate: false,
    hasTranscript: false,
    autoCompact: true,
    compacting: false,
    activeSince: 0
  }
}
