/** 任务消息流：用户回合 / 思考 / 工具调用 / 回合统计 / 回答 / 待办 / 审批。 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import { copyCodeFromClick, renderMarkdownWithCitations } from '../../../board/markdown'
import type {
  AgentAttachment,
  AgentState,
  AgentStep,
  AgentTodoItem
} from '../../../../electron/ipc/channels'
import { formatCost, formatTokens } from '../../shared/format-value'
import { copyText } from '../../shared/clipboard'
import { formatClockTime } from '../../shared/time'
import { handleMarkdownClick } from '../../shared/link'
import { TASK_START_ID } from '../input/input-history'
import { MODE_HINTS } from '../new-task/TaskModeSelector'
import TaskAttachments from './TaskAttachments'
import TaskDiff from './TaskDiff'
import {
  buildFlowSegments,
  FOLDABLE_STEP_KINDS,
  lastTurnOf,
  summarizeFlowGroup
} from './flow-segments'

/** 消息底部：时间 · token · 复制 · 轨迹（与对话模式一致，时间常显、按钮悬浮浮现） */
function MessageMeta({
  at,
  outputTokens,
  copied,
  onCopy,
  onTrace
}: {
  at: number
  outputTokens?: number
  copied: boolean
  onCopy: () => void
  /** 助手回复专用：查看本轮轨迹（2026-12-25） */
  onTrace?: () => void
}): ReactElement {
  return (
    <div className="work-meta task-meta">
      <span className="work-time">{formatClockTime(at)}</span>
      {outputTokens !== undefined ? (
        <span className="task-meta-tokens">
          输出 {outputTokens < 0 ? '—' : formatTokens(outputTokens)} tokens
        </span>
      ) : null}
      <span className="work-actions">
        <button type="button" className="work-action" title="复制" onClick={onCopy}>
          {copied ? '已复制' : '复制'}
        </button>
        {onTrace ? (
          <button type="button" className="work-action" title="查看本轮轨迹" onClick={onTrace}>
            轨迹
          </button>
        ) : null}
      </span>
    </div>
  )
}

/** 思考过程：运行中默认展开并显示“正在思考…”，结束后默认收起 */
function ThinkingBlock({
  step,
  open,
  onToggle,
  now
}: {
  step: AgentStep
  open: boolean
  onToggle: () => void
  now: number
}): ReactElement {
  const running = step.status === 'running'
  const seconds = Math.max(0, Math.round((now - step.startedAt) / 1000))
  // 思考内容持续增长：块内自动跟随到底（用户手动上翻时暂停）
  const bodyRef = useRef<HTMLPreElement | null>(null)
  const stickRef = useRef(true)
  useLayoutEffect(() => {
    const el = bodyRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [step.detail, open])
  return (
    <div className={`task-think${open ? ' task-think-open' : ''}`}>
      <button type="button" className="task-think-head" onClick={onToggle}>
        <span className="task-think-arrow" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span>思考过程</span>
        {running ? <span className="task-think-live">正在思考… {seconds}s</span> : null}
        {!running && step.detail ? (
          <span className="task-think-meta">{step.detail.length} 字</span>
        ) : null}
      </button>
      {open ? (
        <pre
          className="task-think-body pui-scroll"
          ref={bodyRef}
          onScroll={(event) => {
            const el = event.currentTarget
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
        >
          {step.detail || (running ? '正在思考…' : '（这次没有输出思考内容）')}
        </pre>
      ) : null}
      {running && open ? (
        <div className="task-streaming">
          <span className="task-spinner" aria-hidden="true" />
          <span>正在输出…</span>
        </div>
      ) : null}
    </div>
  )
}

/** 工具调用：流程里的细行，点开看命令与结果 */
const AUTO_OPEN_SECONDS = 10
/** 折叠组展开时每次显示的步数（2026-12-25：分批展开，避免一次铺开上百步） */
const STEP_GROUP_PAGE_SIZE = 20

/** 运行时长：mm:ss（长命令比「47s」更易读） */
function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

function ToolRow({
  step,
  open,
  onToggle,
  onCommandMenu,
  now,
  onOpenFile,
  flash = false
}: {
  step: AgentStep
  open: boolean
  onToggle: () => void
  onCommandMenu: (command: string, x: number, y: number) => void
  now: number
  /** 「查看文件」：切到文件标签并定位到该文件（2026-12-27） */
  onOpenFile?: (path: string) => void
  /** 从文件页「在任务中查看」定位过来时的短暂高亮 */
  flash?: boolean
}): ReactElement {
  const running = step.status === 'running'
  const seconds = Math.max(0, ((step.endedAt ?? now) - step.startedAt) / 1000)
  const icon = running ? '▸' : step.status === 'failed' ? '✗' : '✓'
  // 长命令超过 10s 自动展开详情（每秒的「已运行 N 秒…」看得见），
  // 用户手动收起后本次运行不再自动展开；结束后恢复默认折叠。
  const [autoOpen, setAutoOpen] = useState(false)
  const userCollapsedRef = useRef(false)
  useEffect(() => {
    if (!running) {
      setAutoOpen(false)
      userCollapsedRef.current = false
      return
    }
    if (seconds >= AUTO_OPEN_SECONDS && !userCollapsedRef.current) setAutoOpen(true)
  }, [running, seconds])
  const showDetail = open || autoOpen
  /** 这一步改动的文件路径（工具开始前记下的 fileChange 优先；旧记录退回 diff.path） */
  const filePath = step.fileChange?.path || step.diff?.path || ''
  /** 工具行标题已含同一路径（如「写入文件 .verify-tmp/start-fixture.ps1」）→ diff 卡片头不再重复显示路径 */
  const titleHasPath =
    Boolean(filePath) &&
    step.title.replace(/\\/g, '/').includes(filePath.replace(/\\/g, '/'))
  /** 运行中只有「已运行 N 秒…」进度行（与工具行右侧的「运行中 mm:ss」重复）→ 不再显示详情 */
  const progressOnly = running && /^已运行 \d+ 秒…?$/.test((step.detail ?? '').trim())
  const changeKind = step.fileChange?.change ?? 'modified'
  const changeLetter =
    changeKind === 'created' ? 'A' : changeKind === 'deleted' ? 'D' : 'M'
  return (
    <div
      className={`task-tool task-tool-${step.status}${flash ? ' task-locate-flash' : ''}`}
      data-step-id={step.id}
    >
      <button
        type="button"
        className="task-tool-head"
        onClick={() => {
          if (autoOpen) userCollapsedRef.current = true
          setAutoOpen(false)
          onToggle()
        }}
        title={step.command ?? step.detail ?? ''}
        onContextMenu={(event) => {
          if (!step.command) return
          event.preventDefault()
          event.stopPropagation()
          onCommandMenu(step.command, event.clientX, event.clientY)
        }}
      >
        <span className="task-tool-icon" aria-hidden="true">
          {running ? <span className="task-spinner task-tool-spinner" /> : icon}
        </span>
        <span className="task-tool-title" title={step.title}>
          {step.title}
        </span>
        {step.command ? <span className="task-tool-cmd">{step.command}</span> : null}
        <span className={`task-tool-meta${running ? ' task-tool-meta-running' : ''}`}>
          {running ? `运行中 ${formatElapsed(seconds)}` : `${seconds.toFixed(1)}s`}
          {step.tokens ? ` · ${formatTokens(step.tokens.input)}/${formatTokens(step.tokens.output)}` : ''}
        </span>
      </button>
      {/* 修改/写入文件的 diff 摘要：默认直接显示（2026-12-25）；点路径或「查看文件 →」切到文件标签定位（2026-12-27） */}
      {step.diff ? (
        <TaskDiff
          diff={step.diff}
          hidePath={titleHasPath}
          onOpen={filePath && onOpenFile ? () => onOpenFile(filePath) : undefined}
        />
      ) : step.fileChange && onOpenFile ? (
        <button
          type="button"
          className="task-file-change"
          title="切到「文件」标签查看这个文件（2026-12-27）"
          onClick={() => onOpenFile(step.fileChange?.path ?? '')}
        >
          <span className={`task-file-change-kind kind-${changeKind}`}>{changeLetter}</span>
          <span className="task-file-change-path">{step.fileChange.path}</span>
          <span className="task-file-change-open">查看文件 →</span>
        </button>
      ) : null}
      {showDetail && step.detail && !progressOnly ? (
        <pre className="task-tool-detail pui-scroll">{step.detail}</pre>
      ) : null}
    </div>
  )
}

/** 窄窗口（<1500px）没有右侧空白时，沿用消息流内的待办卡片；宽屏/全屏改由右侧悬浮计划卡显示（CSS 切换） */
function TodoList({ items }: { items: AgentTodoItem[] }): ReactElement {
  const done = items.filter((item) => item.status === 'done').length
  const pct = items.length > 0 ? Math.round((done / items.length) * 100) : 0
  return (
    <div className="task-card task-inline-todos">
      <div className="task-card-head">
        <span className="task-card-title">待办</span>
        <span className="task-card-meta">
          {done}/{items.length}
        </span>
      </div>
      <div
        className="task-progress"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <span className="task-progress-fill" style={{ width: `${pct}%` }} />
      </div>
      <ul className="task-todos">
        {items.map((item) => (
          <li key={item.id} className={`task-todo task-todo-${item.status}`}>
            <span className="task-todo-mark" aria-hidden="true">
              {item.status === 'done' ? '✓' : item.status === 'active' ? '▸' : ''}
            </span>
            <span className="task-todo-text">{item.text}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** 单轮统计：耗时 / 调用次数 / token / 缓存命中率 / 费用 / 上下文占用 + 任务累计（固定在最终回答之后）。 */
function RoundStats({
  step,
  showCost,
  isLatest,
  active
}: {
  step: AgentStep
  showCost: boolean
  /** 是否是消息流里最后一个统计块（只有它显示「任务累计」） */
  isLatest: boolean
  /** 任务是否正在执行：执行中「任务累计」默认隐藏，悬浮统计块才显示 */
  active: boolean
}): ReactElement {
  const [hovered, setHovered] = useState(false)
  const stats = step.stats
  const seconds = Math.max(0, Math.round(((step.endedAt ?? step.startedAt) - step.startedAt) / 1000))
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  const ss = String(seconds % 60).padStart(2, '0')
  // 模型生成速度 = 本轮输出 tokens / 本轮各次调用的生成时长（不含工具执行）
  const generationMs = stats?.generationMs ?? 0
  const generationSeconds = Math.max(0, Math.round(generationMs / 1000))
  const gm = String(Math.floor(generationSeconds / 60)).padStart(2, '0')
  const gs = String(generationSeconds % 60).padStart(2, '0')
  const tokensPerSecond =
    generationMs > 0 && stats
      ? Math.round(stats.output / (generationMs / 1000))
      : 0
  // 命中率按「命中 / 全部输入」算（DeepSeek 的 input 已是未命中部分）；保留一位小数（2026-12-30）
  const promptTokens = stats ? stats.input + stats.cacheRead : 0
  const hitRate =
    stats && promptTokens > 0 ? ((stats.cacheRead / promptTokens) * 100).toFixed(1) : ''
  // 任务累计（快照）：只在最下方统计块显示；执行中默认隐藏、悬浮显示
  const task = stats?.task
  const taskPrompt = task ? task.input + task.cacheRead : 0
  const taskHitRate =
    task && taskPrompt > 0 ? ((task.cacheRead / taskPrompt) * 100).toFixed(1) : ''
  const showTaskLine = Boolean(task && isLatest && (!active || hovered))
  return (
    <div
      className="task-round-stats"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      本轮耗时 {mm}:{ss}
      {stats ? (
        <>
          <span className="task-stats-sep"> · </span>
          调用 {stats.calls} 次
          {generationMs > 0 ? (
            <>
              {/* 与「本轮耗时」差不到 1 秒（纯生成、无工具/等待）就不重复显示「生成」（2026-12-30） */}
              {Math.abs(seconds - generationSeconds) >= 1 ? (
                <>
                  <span className="task-stats-sep"> · </span>
                  生成 {gm}:{gs}
                </>
              ) : null}
              {tokensPerSecond > 0 ? (
                <>
                  <span className="task-stats-sep"> · </span>
                  {tokensPerSecond}token/s
                </>
              ) : null}
            </>
          ) : null}
          <span className="task-stats-sep"> · </span>
          未命中 {formatTokens(stats.input)} / 命中 {formatTokens(stats.cacheRead)}
          {promptTokens > 0 ? <>（{hitRate}%）</> : null} / 输出{' '}
          {formatTokens(stats.output)} tokens
          {showCost && typeof stats.cost === 'number' ? (
            <>
              <span className="task-stats-sep"> · </span>
              <span title="按 DeepSeek 官方价估算：高峰/低谷自动折算；法定节假日未单独扣除">
                费用 ≈{formatCost(stats.cost)}
              </span>
            </>
          ) : null}
          {stats.contextWindow && stats.contextUsed ? (
            <>
              <span className="task-stats-sep"> · </span>
              <span
                className={`task-context${
                  stats.contextUsed / stats.contextWindow >= 0.9
                    ? ' task-context-danger'
                    : stats.contextUsed / stats.contextWindow >= 0.7
                      ? ' task-context-warn'
                      : ''
                }`}
              >
                上下文 {formatTokens(stats.contextUsed)} /{' '}
                {formatTokens(stats.contextWindow)}（
                {Math.round((stats.contextUsed / stats.contextWindow) * 100)}%）
              </span>
            </>
          ) : null}
        </>
      ) : null}
      {showTaskLine && task ? (
        <>
          <br />
          任务累计：未命中 {formatTokens(task.input)} / 命中 {formatTokens(task.cacheRead)}
          {taskHitRate !== '' ? <>（{taskHitRate}%）</> : null} · 输出{' '}
          {formatTokens(task.output)} tokens
          {showCost && typeof task.cost === 'number' ? (
            <>
              <span className="task-stats-sep"> · </span>
              <span title="按 DeepSeek 官方价估算：高峰/低谷自动折算；法定节假日未单独扣除">
                费用 ≈{formatCost(task.cost)}
              </span>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** 提问卡：模型问你 2–4 选一。点选项只选中，可补充说明，点「提交」才提交。 */
function QuestionCard({
  question,
  onAnswer
}: {
  question: NonNullable<AgentState['question']>
  onAnswer?: (id: string, answer: string) => void
}): ReactElement {
  // 2026-10-26：不再点选项即提交——用户常常选完还想补一句，直接提交会抢跑。
  const [selected, setSelected] = useState<string | null>(null)
  const [extra, setExtra] = useState('')
  const answer = [selected, extra.trim()].filter(Boolean).join('\n补充：')
  const submit = (): void => {
    if (answer) onAnswer?.(question.id, answer)
  }
  return (
    <div className="task-question">
      <div className="task-question-head">
        <span className="task-approval-icon" aria-hidden="true">
          ✦
        </span>
        <span>需要你决定</span>
      </div>
      <div className="task-question-text">{question.question}</div>
      <div className="task-question-options">
        {question.options.map((option) => (
          <button
            key={option}
            type="button"
            className={`task-question-option${selected === option ? ' task-question-option-on' : ''}`}
            aria-pressed={selected === option}
            onClick={() => {
              // 拖选选项文字想复制时松手会顺带触发 click：有选区就不切换选中（2026-12-31）
              if ((window.getSelection()?.toString() ?? '').trim().length > 0) return
              setSelected(option)
            }}
          >
            {option}
          </button>
        ))}
      </div>
      <div className="task-question-other">
        <input
          className="task-question-input"
          value={extra}
          placeholder={
            selected
              ? '补充说明（可选），会和上面的选择一起提交'
              : '也可以直接输入你的答案'
          }
          onChange={(event) => setExtra(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              submit()
            }
          }}
        />
        <button
          type="button"
          className="task-btn task-btn-primary"
          disabled={answer.length === 0}
          onClick={submit}
        >
          提交
        </button>
      </div>
      <div className="task-approval-hint">选好可以再补充说明，点「提交」后才会继续</div>
    </div>
  )
}

export interface AgentFlowProps {
  task?: string
  workspace?: string
  /** 首轮任务附件（2026-12-25；任务开始区只读展示：图片缩略图/文件名） */
  attachments?: AgentAttachment[]
  flow: AgentStep[]
  todos: AgentTodoItem[]
  now: number
  expanded: Record<string, boolean>
  copiedId: string | null
  summary?: string
  endedAt?: number
  startedAt?: number
  error?: string
  approval?: AgentState['approval']
  remaining: number
  question?: AgentState['question']
  status?: AgentState['status']
  mode?: AgentState['mode']
  canExecutePlan?: boolean
  /** 历史定位后短暂高亮的锚点 id（TASK_START_ID 或 round 步骤 id） */
  flashId?: string | null
  /** 是否显示每轮费用（设置 → 任务；默认关闭） */
  showCost?: boolean
  onAnswer?: (id: string, answer: string) => void
  onExecutePlan?: (mode: 'standard' | 'auto' | 'full') => void
  /** 计划完成卡「继续追问」：聚焦底部输入框，继续在计划模式里讨论/改计划（2026-12-28） */
  onContinueAsk?: () => void
  /** 链接点击：与对话模式一致，交由工作窗内嵌浏览器打开 */
  onLinkClick?: (event: ReactMouseEvent<HTMLDivElement>) => void
  onToggle: (step: AgentStep) => void
  onCopy: (id: string, text: string) => void
  /** 查看本轮完整轨迹（助手回复底部「轨迹」按钮；参数为该轮最后一次模型调用的 turn） */
  onTrace?: (turn: number) => void
  onCommandMenu: (command: string, x: number, y: number) => void
  onApprove: (allow: boolean) => void
  /** 任务页「查看文件」：切到文件标签并定位到该文件（2026-12-27） */
  onOpenFile?: (path: string) => void
  /** 文件页「在任务中查看」定位不到步骤时递增：强制展开完整过程（2026-12-27） */
  focusFullTick?: number
  /** 撤回一条尚未被模型处理的插话（round 气泡旁「撤回」按钮；2026-12-30） */
  onRetractFollowUp?: (step: AgentStep) => void
}

export default function AgentFlow({
  task,
  workspace,
  attachments,
  flow,
  todos,
  now,
  expanded,
  copiedId,
  summary,
  endedAt,
  startedAt,
  error,
  approval,
  remaining,
  question,
  status,
  mode,
  canExecutePlan = false,
  flashId = null,
  showCost = false,
  onAnswer,
  onExecutePlan,
  onContinueAsk,
  onLinkClick,
  onToggle,
  onCopy,
  onTrace,
  onCommandMenu,
  onApprove,
  onOpenFile,
  focusFullTick,
  onRetractFollowUp
}: AgentFlowProps): ReactElement {
  // 计划完成卡「复制计划」短暂显示已复制（2026-12-28）
  const [planCopied, setPlanCopied] = useState(false)
  const planCopyTimerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (planCopyTimerRef.current !== null) window.clearTimeout(planCopyTimerRef.current)
    },
    []
  )
  const planCopyText = useMemo(() => {
    if (todos.length > 0) {
      return todos
        .map((item) => `- [${item.status === 'done' ? 'x' : ' '}] ${item.text}`)
        .join('\n')
    }
    return (summary ?? '').trim()
  }, [todos, summary])
  const handleCopyPlan = (): void => {
    if (!planCopyText) return
    copyText(planCopyText)
    setPlanCopied(true)
    if (planCopyTimerRef.current !== null) window.clearTimeout(planCopyTimerRef.current)
    planCopyTimerRef.current = window.setTimeout(() => {
      planCopyTimerRef.current = null
      setPlanCopied(false)
    }, 1400)
  }

  // 链接优先交给工作窗内嵌浏览器（与对话模式一致）；bridge 不可用时退回系统浏览器
  const handleLinkClick = onLinkClick ?? handleMarkdownClick
  // Markdown 区域点击：先看是不是代码块「复制」按钮（2026-12-24），不是再走链接处理
  const handleMdClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (copyCodeFromClick(event.target)) return
    handleLinkClick(event)
  }
  // summary 与已有 text 步骤重复时不再二次渲染；统计仍跟在每轮回答之后。
  // 落盘时步骤正文会被截断（store MAX_PERSISTED_DETAIL=1500），重启恢复后 text 步骤可能是
  // summary 的截断前缀——按前缀也算重复，否则计划/回答会在底部再显示一遍（2026-12-29）
  const summaryText = (summary ?? '').trim()
  const summaryDuplicated =
    summaryText !== '' &&
    flow.some((step) => {
      if (step.kind !== 'text') return false
      const text = (step.detail ?? '').trim()
      if (!text) return false
      if (text === summaryText) return true
      return text.length >= 200 && summaryText.startsWith(text)
    })

  // 步骤流自动折叠（2026-12-25）：精简模式默认开（记住到 localStorage）；旧过程自动收成摘要组，
  // 用户可手动展开组，或切到「过程：完整」看全部步骤。
  const [stepsDetail, setStepsDetail] = useState<boolean>(() => {
    try {
      return localStorage.getItem('pet.work.taskStepsDetail') === '1'
    } catch {
      return false
    }
  })
  // 折叠组展开进度：key → 已展开步数（0/缺省 = 收起；2026-12-25 分批展开，每次 20 步）
  const [expandedGroups, setExpandedGroups] = useState<Record<string, number>>({})
  useEffect(() => {
    // 切换任务时收起手动展开的折叠组
    setExpandedGroups({})
  }, [startedAt, task])
  // 从文件页「在任务中查看」跳过来：目标步骤被旧过程折叠时强制展开完整过程（2026-12-27）
  const fullTickRef = useRef(0)
  useEffect(() => {
    if (focusFullTick === undefined || focusFullTick === fullTickRef.current) return
    fullTickRef.current = focusFullTick
    if (focusFullTick > 0) {
      setStepsDetail(true)
      setExpandedGroups({})
    }
  }, [focusFullTick])
  const isActive =
    status === 'running' || status === 'waiting' || status === 'preparing' || status === 'queued'
  const activeTurn = useMemo(() => (isActive ? lastTurnOf(flow) : null), [flow, isActive])
  /** 消息流里最下方（最后一个）统计块的 id：只有它显示「任务累计」行 */
  const latestStatsId = useMemo(() => {
    for (let index = flow.length - 1; index >= 0; index -= 1) {
      if (flow[index].kind === 'stats') return flow[index].id
    }
    return null
  }, [flow])
  const segments = useMemo(
    () => buildFlowSegments(flow, { detail: stepsDetail, active: isActive, activeTurn }),
    [flow, stepsDetail, isActive, activeTurn]
  )
  const hasFoldableProcess = useMemo(
    () => flow.some((step) => FOLDABLE_STEP_KINDS.has(step.kind)),
    [flow]
  )
  const toggleStepsDetail = (): void => {
    setStepsDetail((previous) => {
      const next = !previous
      try {
        localStorage.setItem('pet.work.taskStepsDetail', next ? '1' : '0')
      } catch {
        /* 存储不可用：仅本次生效 */
      }
      return next
    })
  }

  /** 渲染单个步骤（折叠组内外共用；2026-12-25 从 flow.map 抽出） */
  const renderStep = (step: AgentStep): ReactElement | null => {
    if (step.kind === 'round') {
      return (
        <div
          className={`task-msg task-msg-user${flashId === step.id ? ' task-locate-flash' : ''}`}
          data-step-id={step.id}
          data-copy-text={step.title}
          key={step.id}
        >
          {step.attachments && step.attachments.length > 0 ? (
            <TaskAttachments files={step.attachments} />
          ) : null}
          <div className="task-bubble">{step.title}</div>
          {step.pendingSteer ? (
            <div className="task-msg-pending">
              <span className="task-msg-pending-text">已发送，等待模型处理…</span>
              {onRetractFollowUp ? (
                <button
                  type="button"
                  className="task-msg-retract"
                  title="撤回这条追问（内容与附件回到输入框）"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRetractFollowUp(step)
                  }}
                >
                  撤回
                </button>
              ) : null}
            </div>
          ) : null}
          <MessageMeta
            at={step.startedAt}
            copied={copiedId === step.id}
            onCopy={() => onCopy(step.id, step.title)}
          />
        </div>
      )
    }
    if (step.kind === 'question_answer') {
      // 用户提交提问卡的回答（2026-12-31）：右对齐小气泡留痕，文案格式如「选项\n补充：xxx」
      const text = step.title ?? ''
      return (
        <div
          className={`task-msg task-msg-user task-msg-answer${flashId === step.id ? ' task-locate-flash' : ''}`}
          data-step-id={step.id}
          data-copy-text={text}
          key={step.id}
        >
          <div className="task-answer-tag">你提交</div>
          <div className="task-bubble">{text}</div>
          <MessageMeta
            at={step.startedAt}
            copied={copiedId === step.id}
            onCopy={() => onCopy(step.id, text)}
          />
        </div>
      )
    }
    if (step.kind === 'thinking') {
      return (
        <ThinkingBlock
          key={step.id}
          step={step}
          now={now}
          open={expanded[step.id] ?? step.status === 'running'}
          onToggle={() => onToggle(step)}
        />
      )
    }
    if (step.kind === 'tool') {
      return (
        <ToolRow
          key={step.id}
          step={step}
          now={now}
          open={expanded[step.id] ?? false}
          onToggle={() => onToggle(step)}
          onCommandMenu={onCommandMenu}
          onOpenFile={onOpenFile}
          flash={flashId === step.id}
        />
      )
    }
    if (step.kind === 'stats') {
      return (
        <RoundStats
          key={step.id}
          step={step}
          showCost={showCost}
          isLatest={step.id === latestStatsId}
          active={isActive}
        />
      )
    }
    if (step.kind === 'notice') {
      // 旧数据文案兼容（2026-12-30）：已落盘的压缩提示不说「第 N 段」，渲染时转为「当前/较早对话」说法
      const legacySegmentNotice = /^上文已压缩，进入第 \d+ 段$/.test(step.title ?? '')
      const noticeTitle = legacySegmentNotice ? '上下文已压缩，已开始新一轮对话' : step.title
      const noticeDetail =
        legacySegmentNotice && step.detail
          ? step.detail.replace(/第 \d+ 段已归档/, '较早对话已归档')
          : step.detail
      return (
        <div className="task-notice" key={step.id}>
          <span className="task-notice-icon" aria-hidden="true">
            ✦
          </span>
          <span className="task-notice-title">{noticeTitle}</span>
          {noticeDetail ? <span className="task-notice-detail">{noticeDetail}</span> : null}
        </div>
      )
    }
    if (step.kind === 'text') {
      return (
        <div
          className="task-msg task-msg-assistant"
          key={step.id}
          data-copy-text={step.detail ?? ''}
        >
          {step.detail ? (
            <div
              className="md-body work-markdown task-md"
              onClick={handleMdClick}
              dangerouslySetInnerHTML={{
                __html: renderMarkdownWithCitations(step.detail)
              }}
            />
          ) : null}
          {step.status === 'running' ? (
            <div className="task-streaming">
              <span className="task-spinner" aria-hidden="true" />
              <span>生成中…</span>
            </div>
          ) : null}
          <MessageMeta
            at={step.startedAt}
            outputTokens={
              step.tokens
                ? step.tokens.output
                : step.status === 'running'
                  ? undefined
                  : -1
            }
            copied={copiedId === step.id}
            onCopy={() => onCopy(step.id, step.detail ?? '')}
            onTrace={
              onTrace && typeof step.turn === 'number'
                ? () => onTrace(step.turn as number)
                : undefined
            }
          />
        </div>
      )
    }
    return null
  }

  return (
    <div className="task-flow">
      {task ? (
        // 首轮任务与追问轮统一为用户消息气泡（右对齐；2026-12-25 用户反馈）
        <div
          className={`task-msg task-msg-user${
            flashId === TASK_START_ID ? ' task-locate-flash' : ''
          }`}
          data-step-id={TASK_START_ID}
          data-copy-text={task}
          title={workspace}
        >
          {attachments && attachments.length > 0 ? (
            <TaskAttachments files={attachments} />
          ) : null}
          <div className="task-bubble">{task}</div>
          {startedAt ? (
            <MessageMeta
              at={startedAt}
              copied={copiedId === TASK_START_ID}
              onCopy={() => onCopy(TASK_START_ID, task)}
            />
          ) : null}
        </div>
      ) : null}

      {todos.length > 0 ? <TodoList items={todos} /> : null}

      {hasFoldableProcess ? (
        <div className="task-flow-mode">
          <button
            type="button"
            className="task-flow-mode-btn"
            title={
              stepsDetail
                ? '当前显示完整过程；点击切回精简（旧步骤自动折叠，可展开分组）'
                : '当前精简显示：只展开当前轮，旧过程自动折叠；点击显示完整过程'
            }
            onClick={toggleStepsDetail}
          >
            过程：{stepsDetail ? '完整' : '精简'}
          </button>
        </div>
      ) : null}

      {segments.map((segment) => {
        if (segment.type === 'step') return renderStep(segment.step)
        const total = segment.steps.length
        const visibleCount = Math.min(total, expandedGroups[segment.key] ?? 0)
        const open = visibleCount > 0
        const remaining = total - visibleCount
        return (
          <div className="task-step-group" key={segment.key}>
            <button
              type="button"
              className="task-step-group-head"
              aria-expanded={open}
              onClick={() =>
                setExpandedGroups((current) => {
                  const next = { ...current }
                  if ((next[segment.key] ?? 0) > 0) delete next[segment.key]
                  else next[segment.key] = STEP_GROUP_PAGE_SIZE
                  return next
                })
              }
            >
              <span className="task-step-group-caret" aria-hidden="true">
                {open ? '▾' : '▸'}
              </span>
              <span className="task-step-group-label">{summarizeFlowGroup(segment.steps)}</span>
            </button>
            {open ? (
              <div className="task-step-group-body">
                {segment.steps.slice(0, visibleCount).map((step) => renderStep(step))}
                {remaining > 0 ? (
                  <button
                    type="button"
                    className="task-step-group-more"
                    onClick={() =>
                      setExpandedGroups((current) => ({
                        ...current,
                        [segment.key]: Math.min(
                          total,
                          (current[segment.key] ?? 0) + STEP_GROUP_PAGE_SIZE
                        )
                      }))
                    }
                  >
                    再展开 {Math.min(STEP_GROUP_PAGE_SIZE, remaining)} 步（剩余 {remaining} 步）
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      })}

      {approval ? (
        <div className={`task-approval${approval.dangerous ? ' task-approval-danger' : ''}`}>
          <div className="task-approval-head">
            <span className="task-approval-icon" aria-hidden="true">
              {approval.dangerous ? '⚠' : '✦'}
            </span>
            <span>{approval.dangerous ? '危险操作，请确认' : '需要你确认'}</span>
            <span className="task-approval-timer">{remaining}s</span>
          </div>
          <div className="task-approval-title">{approval.title}</div>
          {approval.command ? (
            <pre className="task-approval-cmd">{approval.command}</pre>
          ) : null}
          {approval.preview ? (
            <pre className="task-approval-preview pui-scroll">{approval.preview}</pre>
          ) : null}
          <div className="task-approval-actions">
            <button type="button" className="task-btn" onClick={() => onApprove(false)}>
              拒绝
            </button>
            <button
              type="button"
              className="task-btn task-btn-primary"
              onClick={() => onApprove(true)}
            >
              允许
            </button>
          </div>
          <div className="task-approval-hint">不操作将自动拒绝</div>
        </div>
      ) : null}

      {question ? (
        <QuestionCard key={question.id} question={question} onAnswer={onAnswer} />
      ) : null}

      {summary && !summaryDuplicated ? (
        <div className="task-msg task-msg-assistant" data-copy-text={summary}>
          <div
            className="md-body work-markdown task-md"
            onClick={handleMdClick}
            dangerouslySetInnerHTML={{
              __html: renderMarkdownWithCitations(summary)
            }}
          />
          <MessageMeta
            at={endedAt ?? startedAt ?? Date.now()}
            copied={copiedId === 'summary'}
            onCopy={() => onCopy('summary', summary)}
          />
        </div>
      ) : null}

      {status === 'planned' ? (
        <div className="task-plan-card">
          <div className="task-plan-head">✦ 计划已完成</div>
          <div className="task-plan-text">
            {canExecutePlan
              ? '可以继续追问调整计划，或选择执行模式开始动手（保留当前计划和上下文）。'
              : '任务上下文已释放，无法直接执行；可复制计划到新任务继续。'}
          </div>
          <div className="task-plan-actions">
            <button
              type="button"
              className="task-btn task-btn-primary"
              disabled={!canExecutePlan}
              title={MODE_HINTS.standard}
              onClick={() => onExecutePlan?.('standard')}
            >
              按标准执行
            </button>
            <button
              type="button"
              className="task-btn"
              disabled={!canExecutePlan}
              title={MODE_HINTS.auto}
              onClick={() => onExecutePlan?.('auto')}
            >
              按自动执行
            </button>
            <button
              type="button"
              className="task-btn"
              disabled={!canExecutePlan}
              title={MODE_HINTS.full}
              onClick={() => onExecutePlan?.('full')}
            >
              按全自动执行
            </button>
            <span className="task-plan-actions-sep" aria-hidden="true" />
            <button
              type="button"
              className="task-btn task-btn-quiet"
              disabled={!canExecutePlan}
              title={
                canExecutePlan
                  ? '聚焦输入框，继续和模型讨论或调整计划'
                  : '任务上下文已释放，请新开任务'
              }
              onClick={() => onContinueAsk?.()}
            >
              继续追问
            </button>
            <button
              type="button"
              className="task-btn task-btn-quiet"
              disabled={!planCopyText}
              title="复制当前计划清单（Markdown 待办格式）"
              onClick={handleCopyPlan}
            >
              {planCopied ? '已复制' : '复制计划'}
            </button>
          </div>
          <div className="task-plan-hint">
            {mode === 'plan' ? '继续追问会保留当前计划；点执行按钮会切出只读。' : ''}
          </div>
        </div>
      ) : null}

      {error ? <div className="task-error">{error}</div> : null}
    </div>
  )
}
