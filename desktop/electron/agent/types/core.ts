/**
 * 任务模式（2026-10-23）：主进程与「任务」面板共用的纯类型。
 *
 * 本文件不 import 任何运行时（同 ipc/channels 的约定），preload / 渲染侧可安全引用。
 */

/**
 * 执行模式（2026-10-24；全自动 2026-12-25）：
 * - standard：工作区内读写删免确认；工作区外写/改/删确认；bash 一律确认；
 * - auto：工作区内读写删免确认；工作区外写/改/删确认；bash 沙箱内自动（联网/出沙箱确认）、致命命令确认；
 * - full：全自动（完全信任）：不弹确认，工作区内外写/改/删与提权都放行；危险命令直接拒绝；
 * - plan：只读，只产出计划与待办，结束后停在 planned。
 */
export type ExecutionMode = 'standard' | 'auto' | 'full' | 'plan'

/** bash 单次调用的实际执行位置（2026-12-25；确认卡 / 轨迹 / 审计用） */
export type BashSandboxMode = 'sandbox' | 'sandbox-net' | 'host' | 'unavailable'

/** 任务状态：preparing = 取 Key / 建 Agent；waiting = 等用户处理（确认/回答） */
export type AgentStatus =
  | 'idle'
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting'
  | 'planned'
  | 'done'
  | 'failed'
  | 'cancelled'

/** 任务在等待什么：确认卡或提问卡 */
export type AgentWaitingKind = 'approval' | 'question'

/** 后台任务需要用户处理（主进程弹通知 / 任务列表角标） */
export interface AgentAttention {
  id: string
  task: string
  kind: AgentWaitingKind
}

export type AgentStepKind =
  | 'text'
  | 'thinking'
  | 'tool'
  | 'todo'
  | 'error'
  | 'round'
  | 'stats'
  /** 系统提示行（如「上下文已压缩」；2026-12-25） */
  | 'notice'
  /** 用户提交提问卡的回答（title = 提交内容；2026-12-31） */
  | 'question_answer'
export type AgentStepStatus = 'running' | 'done' | 'failed' | 'blocked'

/** 步骤流里的一行（工具调用 / 思考 / 文本 / 错误） */
/** 一次模型调用的用量（逐步累加到任务的 usage 上） */
export interface AgentUsage {
  /** 模型调用次数 */
  calls: number
  /** 未命中缓存的输入 token */
  input: number
  output: number
  /** 命中缓存的输入 token */
  cacheRead: number
  /** 估算费用（人民币元；模型未知时为 0） */
  cost: number
}

export type AgentStepDiffLineKind = 'add' | 'del' | 'ctx' | 'meta'

export interface AgentStepDiffLine {
  kind: AgentStepDiffLineKind
  text: string
  /** 改动前文件里的行号（1 起；新增行没有；无法定位时为缺省） */
  oldLine?: number
  /** 改动后文件里的行号（1 起；删除行没有；无法定位时为缺省） */
  newLine?: number
}

/** 文件修改步骤的 diff 摘要（2026-12-25；任务面板展示“改了什么”） */
export interface AgentStepDiff {
  path?: string
  lines: AgentStepDiffLine[]
  added: number
  deleted: number
  /** 因记录行数上限被省略的行数（缺省 = 未截断） */
  omitted?: number
}

/** 工具调用对工作区文件的影响类型（2026-12-27；文件标签页变更过滤用） */
export type AgentFileChangeKind = 'created' | 'modified' | 'deleted'

/** 工具调用触及的文件（相对工作区、正斜杠；仅记录工作区内的路径） */
export interface AgentFileChange {
  path: string
  change: AgentFileChangeKind
}

export interface AgentStep {
  id: string
  kind: AgentStepKind
  /** 属于第几轮模型调用（1 起；用于把思考/工具/正文归到同一次回复） */
  turn?: number
  /** 工具执行的完整命令（bash 用；行内展示 + 悬浮提示 + 右键复制） */
  command?: string
  /** kind='stats' 时：本轮用量汇总（含本轮结束时的上下文占用快照） */
  stats?: {
    calls: number
    input: number
    output: number
    cacheRead: number
    /** 本轮估算费用（人民币元；模型未知时缺省） */
    cost?: number
    /** 本轮所有模型调用的生成时长合计（turn_start → message_end，不含工具执行） */
    generationMs?: number
    contextUsed?: number
    contextWindow?: number
    /** 该轮结束时的任务累计用量快照（2026-12-30；底部统计「任务累计」行用） */
    task?: {
      input: number
      output: number
      cacheRead: number
      cost?: number
    }
  }
  /** 本次模型调用的 token 用量（只挂在正文或该轮首个工具步骤上） */
  tokens?: { input: number; output: number }
  /** 面板主文案，如「修改 src/auth.ts」 */
  title: string
  /** kind='round' 时：这一轮追问带的附件（2026-12-25；重启恢复后仍可展示） */
  attachments?: AgentAttachment[]
  /** kind='round' 且是运行中插话、模型尚未处理时：已进队列等待（可撤回；2026-12-30） */
  pendingSteer?: boolean
  /** 过程精简模式下常显（不折叠；压缩切段提示用；2026-12-30） */
  pinned?: boolean
  /** 次要信息（参数摘要 / 结果首行 / 错误原因） */
  detail?: string
  /** 文件修改步骤的 diff 摘要（edit_file / write_file；2026-12-25） */
  diff?: AgentStepDiff
  /** 本步骤触及的工作区文件与变更类型（edit_file / write_file / delete_path；2026-12-27） */
  fileChange?: AgentFileChange
  status: AgentStepStatus
  startedAt: number
  endedAt?: number
}

export type AgentTodoStatus = 'pending' | 'active' | 'done'

/** 模型自己维护的待办清单（`todo` 工具整表替换） */
export interface AgentTodoItem {
  id: string
  text: string
  status: AgentTodoStatus
}

/** 联网搜索/抓取的结构化来源（与对话模式的 sources 同构，悬浮卡片共用） */
export interface AgentSourceItem {
  index: number
  title: string
  url: string
  snippet: string
  site_name: string
  date: string
}

/** 一次「向用户提问」（ask_user 工具）：模型阻塞等待用户选择或自由输入 */
export interface AgentQuestionRequest {
  id: string
  /** 要问用户的问题（一两句话） */
  question: string
  /** 2–4 个选项（用户也可以自行输入“其他”） */
  options: string[]
  /** 发起时间（ms），面板显示用 */
  createdAt: number
}

/** ask_user 的回答：answer 为空串表示用户没答（取消/中止） */
export interface AgentQuestionAnswerPayload {
  id: string
  answer: string
}

/** 切换执行模式 */
export interface AgentSetModePayload {
  id: string
  mode: ExecutionMode
}

/** 标记文件改动已处理到第几轮（2026-12-29；round 为用户轮次，1 起） */
export interface AgentAckChangesPayload {
  /** 任务 id；缺省 = 当前任务 */
  id?: string
  round: number
}

/** 撤回一条尚未被模型处理的插话（2026-12-30；stepId 为 round 步骤 id） */
export interface AgentRetractFollowUpPayload {
  /** 任务 id；缺省 = 当前任务 */
  id?: string
  stepId: string
}

/** 取消最近一次「标记本轮次已处理」（2026-12-30） */
export interface AgentUnackChangesPayload {
  /** 任务 id；缺省 = 当前任务 */
  id?: string
}

/**
 * 手动压缩方式（2026-12-30）：
 *  - structured：结构化摘要（默认，9 小节详细摘要）
 *  - brief：简要摘要（4 项精简摘要）
 */
export type AgentCompactMode = 'structured' | 'brief'

/** 手动压缩上下文（2026-12-30 从 id 扩成可带方式与保留轮数） */
export interface AgentCompactPayload {
  /** 任务 id */
  id: string
  /** 压缩方式；缺省 structured */
  mode?: AgentCompactMode
  /** 保留最近原文轮数（0/1/2/3/5，默认 2）；仅摘要方式有效 */
  keepTurns?: number
}

export interface AgentRetractFollowUpResult {
  ok: boolean
  error?: string
  /** 撤回成功：原始追问文本（回填输入框用） */
  text?: string
  /** 撤回成功：原始附件（回填附件栏用） */
  attachments?: AgentAttachment[]
}

/** 一次「标记本轮已处理」的批次（2026-12-29）：从上次批次之后一轮到 toRound 的改动一次归档 */
export interface AgentAckBatch {
  /** 本批次归档到的用户轮次（含此轮及之前未归档的轮次） */
  toRound: number
  /** 点击时间（ms；旧数据兜底为 0） */
  at: number
}

/** 计划任务「按此执行」：只能切到可执行的模式 */
export interface AgentExecutePlanPayload {
  id: string
  mode: Exclude<ExecutionMode, 'plan'>
}

/** 一次待确认操作（写文件 / 改文件 / 跑命令） */
export interface AgentApprovalRequest {
  id: string
  tool: string
  /** 确认卡标题，如「修改文件 src/auth.ts」 */
  title: string
  /** bash 的完整命令 */
  command?: string
  /** 涉及的文件（工作区内相对路径，或工作区外绝对路径） */
  path?: string
  /** diff 或参数摘要（已截断） */
  preview?: string
  /** 危险命令启发式命中：确认卡标红 */
  dangerous: boolean
  /** 到期时间戳（ms）；到点自动拒绝 */
  expiresAt: number
}

/** 一条附件（用户亲手附上；不复制，主进程按原路径读取） */
export interface AgentAttachment {
  path: string
  name: string
  /** 仅用于界面显示；主进程会按扩展名重新判定 */
  kind: 'image' | 'text' | 'other'
  /** 正文引用名（图片1 / 文件1.pdf）：用户可写「这是什么 [图片1]」 */
  ref?: string
}

/** 面板渲染所需的完整状态（主进程节流推送） */
export interface AgentState {
  /** 任务 id（多任务列表里定位；空态为 ''） */
  id: string
  status: AgentStatus
  /** 本轮任务原话 */
  task: string
  /** 重命名后的显示名（2026-12-25；缺省用 task 原话；不改 task 本身） */
  title?: string
  /** 工作区绝对路径（用户通过原生对话框选定） */
  workspace: string
  /** 本任务实际使用的模型 id（旧记录可能没有） */
  model?: string
  /** 当前执行模式 */
  mode: ExecutionMode
  startedAt?: number
  endedAt?: number
  steps: AgentStep[]
  todos: AgentTodoItem[]
  /** 任务累计用量 */
  usage: AgentUsage
  /** 当前上下文占用（最近一次请求的输入 + 缓存 + 输出）与模型窗口 */
  context?: { used: number; window: number }
  /** 正在压缩上下文（2026-12-25；手动/自动压缩期间为 true，UI 禁用按钮） */
  compacting?: boolean
  /** 本次压缩开始时间（ms；仅 compacting 期间有值，前端据此刻计时长；2026-12-30） */
  compactStartedAt?: number
  /**
   * 当前压缩段号（1 起；每次压缩 +1；缺省 1；2026-12-30）。
   * 同一任务按压缩切段：段 1 第 1 轮=首轮任务；段≥2 无首轮任务，第 1 个追问=第 1 轮。
   */
  segmentIndex?: number
  /** 当前段开始时间（2026-12-30；段 1 = startedAt） */
  segmentStartedAt?: number
  /** 已归档的旧段摘要（按段号升序，不含当前段；2026-12-30） */
  segments?: AgentTaskSegmentSummary[]
  /** 最近一次压缩实际保留在摘要之后的旧段原文轮数（再次压缩时跳过这些轮次；2026-12-30） */
  compactKeptTurns?: number
  /** 当前任务还能不能继续追问（应用重启/被释放后为 false） */
  resumable: boolean
  /** 联网搜索/抓取收集到的来源（按 URL 去重；引用悬浮卡片用） */
  sources?: AgentSourceItem[]
  approval?: AgentApprovalRequest
  /** 当前等待用户回答的问题（ask_user；回答后清空） */
  question?: AgentQuestionRequest
  /** 累计执行时长（ms；只统计 preparing/running，不含等待用户与轮次间隔；2026-12-28） */
  activeMs?: number
  /** 当前执行段起点（仅执行中提供，用于前端实时累加；不落盘） */
  activeSince?: number
  /** 任务结束时的模型总结 */
  summary?: string
  /** 首轮任务附件（2026-12-25；展示用：缩略图/文件名；旧记录可能缺省） */
  attachments?: AgentAttachment[]
  /** 失败原因（已脱敏） */
  error?: string
  /** 文件改动已处理到第几轮（用户轮次 1 起；缺省/0 = 未处理；2026-12-29） */
  ackedRound?: number
  /** 每次「标记本轮已处理」的批次记录（按点击顺序；2026-12-29；旧数据只有 ackedRound） */
  ackedBatches?: AgentAckBatch[]
}

/** 左侧任务列表的一行（不含步骤明细） */
export interface AgentTaskSummary {
  id: string
  task: string
  /** 重命名后的显示名（缺省显示 task） */
  title?: string
  workspace: string
  createdAt: number
  updatedAt: number
  status: AgentStatus
  /** 当前执行模式 */
  mode: ExecutionMode
  /** 正在等用户处理什么（确认/回答）；不在 waiting 时缺省 */
  waitingFor?: AgentWaitingKind
  /** 排队位置（1 起）；不在排队时缺省 */
  queuePosition?: number
  /** 后台完成、用户尚未查看（点开后清除；不跨应用重启保留） */
  hasUpdate?: boolean
}

/**
 * 任务页顶部的模型/余额状态（2026-10-25）。
 *
 * 余额只对 DeepSeek 官方端点可用；自定义端点或未配置 Key 时
 * ``balanceSupported=false``，主进程保留上一次成功值并在 ``code/message`` 里说明原因。
 */
/** LLM 配置档案（任务页顶部模型切换菜单用；不含 Key，2026-12-25） */
export interface AgentLlmProfileOption {
  id: string
  name: string
  model: string
  baseUrl: string
  /** 该档案是否已保存 API Key */
  configured: boolean
}

export interface AgentLlmStatus {
  /** 配置里的模型名（任务运行中应优先用 AgentState.model） */
  model: string
  /** 当前配置的 API 地址（模型候选/配置显示用） */
  baseUrl: string
  configured: boolean
  /** 任务页顶部显示项（设置 → 任务；默认全部关闭） */
  showBalance: boolean
  showModel: boolean
  showCost: boolean
  /** 下次新任务使用的思考强度（low / high / max） */
  thinkingLevel: string
  /** 当前模型支持的思考强度（顶部菜单只列这些） */
  thinkingLevels: string[]
  /** 可用 LLM 配置档案列表（顶部切换配置用） */
  profiles: AgentLlmProfileOption[]
  /** 当前生效配置档案 id */
  activeProfile: string
  balanceSupported: boolean
  currency: string
  total: number | null
  granted: number | null
  toppedUp: number | null
  /** 最近一次成功拿到余额的时间（0 = 从未成功） */
  updatedAt: number
  /** 最近一次刷新结果：空串 = 成功 */
  code: string
  message: string
}

/** agent:start 的入参 */
export interface AgentStartPayload {
  task: string
  workspace: string
  attachments?: AgentAttachment[]
  /** 执行模式；缺省 standard（旧渲染侧不带也能用） */
  mode?: ExecutionMode
}

/** 宠物窗 → 任务页的草稿（2026-10-25：带文件的宠物消息统一转任务模式） */
export interface AgentTaskDraftPayload {
  /** 主进程补的草稿 id（同一份草稿只自动启动一次） */
  id?: string
  /** 宠物输入条里的文字（可空 = 只带文件） */
  text: string
  /** 本轮附件（主进程会再过滤一次） */
  attachments?: AgentAttachment[]
}

/** agent:follow-up 的入参 */
export interface AgentFollowUpPayload {
  text: string
  attachments?: AgentAttachment[]
}

/** agent:approve 的入参（allow=false 即拒绝） */
export interface AgentApprovePayload {
  id: string
  allow: boolean
}

/** 任务内压缩分段摘要（2026-12-30）：每次压缩把当前段归档为旧段，新段重新从第 1 轮计数 */
export interface AgentTaskSegmentSummary {
  /** 段号（1 起；旧段列表里不含当前段） */
  index: number
  startedAt: number
  endedAt: number
  /** 该段自己的用量（含该段末尾压缩摘要的调用；不含其他段） */
  usage: AgentUsage
  /** 该段用户轮数（第 1 段含首轮任务；后续段 = 追问数） */
  roundCount: number
  /** 该段结束时保留到下一段正文的轮数 */
  keptTurns?: number
  compactedAt?: number
  /** 该段末尾压缩的方式（缺省 structured） */
  mode?: 'structured' | 'brief'
}

/** 旧段完整快照（按需读取；消息流/历史回看用；2026-12-30） */
export interface AgentTaskSegment extends AgentTaskSegmentSummary {
  steps: AgentStep[]
  todos: AgentTodoItem[]
  ackedRound?: number
  ackedBatches?: AgentAckBatch[]
  /** 该段结束时的模型总结（压缩切段前的 summary；2026-12-30） */
  summary?: string
}

/** 读取任务压缩段快照（2026-12-30；旧段只读回看） */
export interface AgentGetSegmentPayload {
  /** 任务 id；缺省 = 当前任务 */
  id?: string
  index: number
}

export interface AgentGetSegmentResult {
  ok: boolean
  error?: string
  segment?: AgentTaskSegment
}
