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
  }
  /** 本次模型调用的 token 用量（只挂在正文或该轮首个工具步骤上） */
  tokens?: { input: number; output: number }
  /** 面板主文案，如「修改 src/auth.ts」 */
  title: string
  /** kind='round' 时：这一轮追问带的附件（2026-12-25；重启恢复后仍可展示） */
  attachments?: AgentAttachment[]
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

/** 工作区输入校验结果（agent:validate-workspace） */
export interface AgentWorkspaceCheck {
  ok: boolean
  /** 校验通过后的 realpath */
  path?: string
  error?: string
}

/** 工作区目录列表的一项（agent:list-dir；只读浏览用，2026-12-27） */
export interface WorkspaceDirEntry {
  name: string
  isDir: boolean
  /** 字节数（目录为 0；符号链接失效时为 0） */
  size: number
  /** 修改时间（毫秒时间戳；链接失效时为 0） */
  mtime: number
  isSymlink?: boolean
  /** 符号链接目标不存在 */
  linkBroken?: boolean
}

/** 工作区目录列表结果（相对 workspace realpath） */
export interface WorkspaceDirListing {
  /** 解析后的工作区 realpath（后续请求以它为准） */
  workspace: string
  /** 相对工作区的目录路径（正斜杠；根目录为 ''） */
  rel: string
  entries: WorkspaceDirEntry[]
  /** 条目数超过上限被截断（只返回前 N 项） */
  truncated?: boolean
}

/** agent:list-dir 的结果包装（失败给出可直接展示的原因） */
export type WorkspaceDirResult =
  | { ok: true; listing: WorkspaceDirListing }
  | { ok: false; error: string }

/**
 * agent:dir-size 的结果（文件夹总大小；2026-12-27，对齐 svn-git directory-size）：
 * partial=true 表示超出文件数 / 耗时上限提前停止，size 只是已统计部分。
 */
export type WorkspaceDirSizeResult =
  | { ok: true; size: number; files: number; partial?: boolean }
  | { ok: false; error: string }

/** 工作区文件名搜索命中项（agent:search-files；2026-12-27；只搜文件不搜目录） */
export interface WorkspaceSearchItem extends WorkspaceDirEntry {
  /** 相对工作区路径（正斜杠） */
  rel: string
}

/** agent:search-files 的结果包装 */
export type WorkspaceSearchResult =
  | { ok: true; items: WorkspaceSearchItem[]; truncated?: boolean }
  | { ok: false; error: string }

/** 文件内容搜索命中（agent:search-content；2026-12-27） */
export interface WorkspaceContentHit {
  /** 相对工作区路径（正斜杠） */
  path: string
  /** 命中所在行号（1 起） */
  line: number
  /** 命中行内容（截断后；命中点在行尾时从命中点前开窗） */
  text: string
}

/** agent:search-content 的结果包装 */
export type WorkspaceContentResult =
  | { ok: true; hits: WorkspaceContentHit[]; truncated?: boolean }
  | { ok: false; error: string }

/** 行数筛选运算符：gte = ≥（无符号默认）、gt = >、lt = < */
export type LineOperator = 'gte' | 'gt' | 'lt'

/** 行数筛选命中的文件（agent:search-lines） */
export interface WorkspaceLineMatch {
  rel: string
  name: string
  /** 文件行数 */
  lines: number
  size: number
  mtime: number
}

/** agent:search-lines 的结果包装 */
export type WorkspaceLineScanResult =
  | { ok: true; items: WorkspaceLineMatch[]; scanned: number; truncated?: boolean }
  | { ok: false; error: string }

/** agent:read-file 的结果（文件标签预览：文本带编码/行尾信息，图片给 data URL；2026-12-27） */
export type WorkspaceFileRead =
  | {
      ok: true
      kind: 'text'
      /** 正文（已把 CRLF 归一为 LF；保存时按 eol 还原） */
      text: string
      size: number
      mtime: number
      encoding: 'utf-8' | 'gbk'
      eol: 'lf' | 'crlf'
      /** 是否允许编辑（仅 UTF-8 文本可编辑；GBK 只读预览） */
      editable: boolean
    }
  | { ok: true; kind: 'image'; dataUrl: string; size: number; mtime: number }
  | { ok: false; error: string; kind?: 'binary' | 'tooLarge' | 'unsupported' }

/** agent:write-file 的结果（保存文本文件后的大小/时间） */
export type WorkspaceFileWriteResult =
  | { ok: true; size: number; mtime: number }
  | { ok: false; error: string }

/** agent:open-with-apps 检测到的外部程序（icon 为 PNG data URL，可缺省；2026-12-27） */
export interface OpenWithApp {
  name: string
  exec: string
  icon?: string
}

/** agent:open-with-apps 的结果 */
export interface OpenWithAppsResult {
  ok: boolean
  apps: OpenWithApp[]
  /** 是否提供「选择其他应用…」（Windows 系统「打开方式」选择器） */
  chooseOpen: boolean
  error?: string
}

/** agent:open-with 的结果 */
export interface OpenWithLaunchResult {
  ok: boolean
  error?: string
}

/**
 * 工作区文件写操作（2026-12-28）：文件标签页拖入复制 / 右键复制粘贴 / 删除 / 重命名 / 新建。
 */
export type WorkspaceConflictMode = 'overwrite' | 'rename' | 'skip'
export interface WorkspaceCopyItemResult {
  name: string
  ok: boolean
  skipped?: boolean
  targetRel?: string
  error?: string
}
export interface WorkspaceCopyResult {
  ok: boolean
  error?: string
  items?: WorkspaceCopyItemResult[]
}
export interface WorkspaceCopyConflictResult {
  ok: boolean
  error?: string
  conflicts?: string[]
}
export interface WorkspaceEntryResult {
  ok: boolean
  rel?: string
  error?: string
}
export interface WorkspaceTrashFailedItem {
  rel: string
  error: string
}
export interface WorkspaceTrashResult {
  ok: boolean
  error?: string
  trashUnavailable?: boolean
  failed?: WorkspaceTrashFailedItem[]
}
export type WorkspaceCreateKind = 'file' | 'dir'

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

/** 任务模式长期记忆（2026-12-24）：作用域 / 类型 */
export type MemoryScope = 'user' | 'project'
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'

/** 设置 → 记忆 页展示的单条记忆文件 */
export interface AgentMemoryItem {
  scope: MemoryScope
  /** 文件名去掉 .md */
  name: string
  description: string
  type: MemoryType
  updated: string
  /** 来源标记（自动复盘写入时含 taskId；2026-12-28） */
  source?: string
  /** 记忆文件绝对路径（点击用默认程序打开） */
  path: string
}

/** 自动复盘的记忆候选（2026-12-28）：apply 后带 applied/skipReason */
export interface AgentReflectionCandidate {
  scope: MemoryScope
  type: MemoryType
  name: string
  description: string
  content: string
  confidence: number
  applied: boolean
  skipReason?: string
}

/** 一次自动复盘记录（设置 → 记忆「自动复盘」列表用；费用单列，不计入任务费用） */
export interface AgentReflectionRecord {
  taskId: string
  taskTitle: string
  workspace: string
  at: number
  trigger: string
  status: 'done' | 'failed'
  model?: string
  durationMs?: number
  usage?: { input: number; output: number; cacheRead: number; cost?: number }
  summary?: string
  digestChars?: number
  digest?: string
  candidates?: AgentReflectionCandidate[]
  appliedCount?: number
  skippedCount?: number
  error?: string
}

/** 设置 → 记忆「自动复盘」整页数据（记录列表 + 累计费用 + 开关） */
export interface AgentLearningState {
  enabled: boolean
  records: AgentReflectionRecord[]
  totals: {
    count: number
    input: number
    output: number
    cacheRead: number
    cost: number
  }
}

/** 设置 → 记忆 页的一个分组（全局 / 某个工作区） */
export interface AgentMemoryGroup {
  scope: MemoryScope
  /** 分组标题：全局记忆 / 工作区路径 */
  title: string
  /** 项目分组对应的 workspace realpath（全局分组缺省） */
  workspace?: string
  /** 记忆目录绝对路径（打开目录用） */
  dir: string
  items: AgentMemoryItem[]
}

/**
 * 任务轨迹记录（2026-12-25）：userData/agent-traces/<taskId>.jsonl 每行一条，全量不裁剪。
 * round = 用户轮（首次提问=1，每次追问/按此执行 +1）；turn = 模型调用序号（与 AgentStep.turn 对齐）。
 */
export type AgentTraceRecord =
  | {
      type: 'task_start'
      at: number
      round: number
      task: string
      workspace: string
      model: string
      mode: ExecutionMode
      systemPrompt: string
    }
  | { type: 'user_message'; at: number; round: number; text: string; attachments?: string[] }
  | {
      type: 'follow_up'
      at: number
      round: number
      text: string
      attachments?: string[]
      steer?: boolean
    }
  | { type: 'turn_start'; at: number; round: number; turn: number }
  | {
      type: 'llm_response'
      at: number
      round: number
      turn: number
      durationMs: number
      input: number
      output: number
      cacheRead: number
      cacheWrite?: number
      cost?: number
      thinking?: string
      text?: string
      stopReason?: string
      errorMessage?: string
      /** 本次调用后的上下文占用（token）/ 上下文窗口（2026-12-25） */
      contextUsed?: number
      contextWindow?: number
    }
  | {
      type: 'tool_call'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      args: unknown
      /** bash 的实际执行位置（2026-12-25；非 bash 或缺省） */
      sandbox?: BashSandboxMode
    }
  | {
      type: 'tool_result'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      isError: boolean
      durationMs?: number
      output: string
      /** bash 的实际执行位置（取自工具返回的 details.sandbox） */
      sandbox?: BashSandboxMode
    }
  | {
      type: 'tool_decision'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      action: 'allow' | 'deny' | 'confirm'
      allowed?: boolean
      reason?: string
      /** bash 的执行位置（决策时按沙箱状态与 network/outside 参数计算） */
      sandbox?: BashSandboxMode
    }
  | { type: 'question'; at: number; round: number; id: string; question: string; options: string[] }
  | { type: 'question_answer'; at: number; round: number; id: string; answer: string | null }
  | {
      type: 'skill_loaded'
      at: number
      round: number
      name: string
      source: 'builtin' | 'user' | 'project'
      trigger: 'tool' | 'slash' | 'rule'
    }
  | { type: 'reminder'; at: number; round: number; kind: string; text: string }
  | {
      type: 'reflection'
      at: number
      round: number
      status: 'done' | 'failed'
      trigger?: string
      summary?: string
      model?: string
      durationMs?: number
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
      appliedCount?: number
      skippedCount?: number
      error?: string
    }
  | {
      type: 'todo'
      at: number
      round: number
      items: Array<{ text: string; status: string }>
    }
  | {
      type: 'round_end'
      at: number
      round: number
      turn: number
      status: string
      durationMs: number
      error?: string
      /** 本轮统计（与任务面板「本轮统计」一致；旧记录可能缺失，展示层可按 llm_response 聚合） */
      calls?: number
      genMs?: number
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
      contextUsed?: number
      contextWindow?: number
    }
  | {
      /** 上下文压缩（2026-12-25）：手动「压缩上下文」或超阈值自动压缩（摘要替换较早对话） */
      type: 'compact'
      at: number
      round: number
      reason: 'manual' | 'auto'
      beforeUsed?: number
      beforeWindow?: number
      afterUsed?: number
      keptRecent?: number
      /** 保留原文的轮数（按 user 消息切分；2026-12-25 加入，旧记录缺省按 1 轮理解） */
      keptTurns?: number
      dropped?: number
      summary: string
      durationMs?: number
      /** 摘要调用本身的用量（计入任务总用量/费用） */
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
    }
  | {
      type: 'task_summary'
      at: number
      round: number
      status: string
      mode: ExecutionMode
      model?: string
      calls: number
      tools: Record<string, number>
      errors: number
      input: number
      output: number
      cacheRead: number
      cost?: number
      durationMs: number
      /** 生成总时长（各次模型调用 durationMs 之和）与最终上下文占用（2026-12-25） */
      genMs?: number
      contextUsed?: number
      contextWindow?: number
    }
