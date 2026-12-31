/**
 * 工作窗「任务」标签页（2026-10-23）。
 *
 * 布局：左侧任务列表 + 右侧消息流（我右 / 模型左），底部输入条。
 * 数据：任务状态来自主进程 agent 域（多 Session），面板挂载时补拉，之后靠推送刷新。
 *
 * 展示细节拆在同目录：TaskList（左栏）/ AgentFlow（消息流）/ NewTaskPanel（新任务）
 * / ComposerBar（输入条）/ HoverCard（悬浮预览）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import type {
  AgentState,
  AgentStep,
  AgentTaskDraftPayload,
  AgentTaskSegment,
  AgentTraceRecord,
  ExecutionMode,
  PickedFile
} from '../../../electron/ipc/channels'
import {
  MAX_ATTACHMENTS,
  filesBridge,
  quotePath,
  unsupportedReason
} from '../../modules/chat/file-support'
import LinkPreviewCard from '../conversation/LinkPreviewCard'
import { useLinkHover } from '../conversation/useLinkHover'
import AgentFlow from './agent-flow/AgentFlow'
import TaskPlanCard from './components/TaskPlanCard'
import CompactProgressCard from './components/CompactProgressCard'
import TaskHistoryPanel from './components/TaskHistoryPanel'
import ComposerBar from './input/ComposerBar'
import HoverCard from './agent-flow/HoverCard'
import { buildTaskHistory, TASK_START_ID } from './input/input-history'
import { formatSegmentTime } from '../shared/time'
import type { ComposerHistoryItem } from '../input/chat-history'
import NewTaskPanel from './new-task/NewTaskPanel'
import TaskSidebar from './list/TaskSidebar'
import { baseNameOfPath, normalizeWorkspacePath } from '../shared/workspace-path'
import { dragHasTaskDrop, extractDropPaths, resolveTaskDrop } from './task-drop'
import { refToken } from '../input/inline-ref'
import TaskModeSelector from './new-task/TaskModeSelector'
import { agentBridge } from './agent-bridge'
import { errorText } from './error-text'
import { useTaskAttachments } from './hooks/useTaskAttachments'
import { useTaskExecution } from './hooks/useTaskExecution'
import { useTaskFlow } from './hooks/useTaskFlow'
import { useTaskWorkspace } from './hooks/useTaskWorkspace'
import TaskStatusBar from './model-status/TaskStatusBar'
import { showCompactDialog } from './components/CompactDialog'
import { compactTooShortReason } from './compact-prefs'
import { useTaskStatus } from './model-status/useTaskStatus'
import TaskContextMenu, { type TaskMenu } from './components/TaskContextMenu'
import TraceDrawer from './trace/TraceDrawer'
import TaskContextBar from '../shared/TaskContextBar'
import {
  ackBatchGroups,
  collectFileChangeRounds,
  fileChangeCounts,
  isOutsideWorkspace,
  lastPendingChangedRound,
  mergeRoundChanges,
  pendingChanges
} from '../files/lib/file-changes'

const STATUS_TEXT: Record<AgentState['status'], string> = {
  idle: '待命',
  queued: '排队中',
  preparing: '准备中',
  running: '执行中',
  waiting: '等你确认',
  planned: '待执行',
  done: '已完成',
  failed: '出错了',
  cancelled: '已中止'
}

/**
 * 「对话记录」横幅关闭态持久化（2026-12-31）：按任务记下在哪个段号关闭过。
 * 切会话/重启仍保持隐藏；再次压缩（段号 +1）时不再等于记录值 → 自动重新显示一次。
 */
const SEGMENT_BAR_HIDDEN_KEY = 'pet.work.segment.bar.hidden'
function loadSegmentBarHidden(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SEGMENT_BAR_HIDDEN_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}
function saveSegmentBarHidden(map: Record<string, number>): void {
  try {
    localStorage.setItem(SEGMENT_BAR_HIDDEN_KEY, JSON.stringify(map))
  } catch {
    /* 存储不可用：本次会话内仍有效 */
  }
}

/** 历史记录图标（只读条左侧按钮用；同输入框历史按钮；2026-12-31） */
function HistoryIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <path d="M3 3v6h6" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

/** 任务耗时展示：mm:ss（2026-12-26，计划悬浮卡右上角） */
function formatTaskElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** 新任务页选中的执行模式（默认计划：先只读交流，用户明确要动手再点「按此执行」） */
const DEFAULT_COMPOSE_MODE: ExecutionMode = 'plan'

export interface TaskPanelProps {
  /** 通知点击后要切到的任务 id */
  focusTaskId?: string | null
  onFocusHandled?: () => void
  /** 正文链接点击（与对话模式一致：内嵌浏览器打开） */
  onLinkClick?: (event: ReactMouseEvent<HTMLDivElement>) => void
  /** 宠物窗带文件的消息转来的草稿：预填并自动开始 */
  draft?: AgentTaskDraftPayload | null
  onDraftHandled?: (id: string) => void
  /** 全屏沉浸模式（F11）：隐藏任务列表，只保留状态条/消息流/输入条（2026-12-26） */
  immersive?: boolean
  /** 被其它标签盖住但仍挂载（切到文件/网页标签时保留任务页草稿与状态；2026-12-27） */
  hidden?: boolean
  /** 文件标签点「新任务」：递增后切回新任务草稿页（2026-12-27） */
  newTaskTick?: number
  /** 任务/文件联动：上下文条「查看文件 →」切到文件标签并查看本轮次改动（2026-12-27/30；旧对话带 segment） */
  onShowFiles?: (target?: {
    pending?: boolean
    all?: boolean
    workspace?: string
    segment?: number
  }) => void
  /** 任务/文件联动：diff 卡片「查看文件 →」切到文件标签并定位到该文件（2026-12-27；旧对话带 segment） */
  onOpenFile?: (path: string, workspace: string, segment?: number) => void
  /** 任务/文件联动：从文件页「在任务中查看」跳过来，定位到指定步骤/切到旧对话只读（2026-12-27/30） */
  focusStep?: { stepId?: string; segment?: number; tick: number } | null
  /** 拖文件到任务侧栏（2026-12-28）：请求按该目录选已有任务或新建草稿并填入工作区 */
  workspaceRequest?: {
    path: string
    files?: string[]
    /** true = 右键「开启新任务」：不切已有任务，直接开全新草稿（2026-12-28） */
    newTask?: boolean
    tick: number
  } | null
}

/** 去掉 IPC 包装后的可读错误（invoke reject 会带 "Error invoking remote method ..." 前缀） */
export default function TaskPanel({
  focusTaskId = null,
  onFocusHandled,
  onLinkClick,
  draft = null,
  onDraftHandled,
  immersive = false,
  hidden = false,
  newTaskTick = 0,
  onShowFiles,
  onOpenFile,
  focusStep = null,
  workspaceRequest = null
}: TaskPanelProps = {}): ReactElement {
  const [state, setState] = useState<AgentState | null>(null)
  /** 顶部：模型/余额/思考强度（2026-10-26 抽到 useTaskStatus） */
  const status = useTaskStatus(state)
  /**
   * 新任务页选中的执行模式。
   *
   * 2026-10-26 起不再用 localStorage 记住上次选择：之前记住「计划」后，
   * 之后每个新任务都沿用，用户以为程序有 bug。默认值固定为计划（只读），
   * 本会话内手动切换仍立即生效。
   */
  const [composeMode, setComposeMode] = useState<ExecutionMode>(DEFAULT_COMPOSE_MODE)
  const [task, setTask] = useState('')
  const [error, setError] = useState<string | null>(null)
  /** 工作区：默认加载、校验、选择目录、设为默认（2026-10-26 抽到 useTaskWorkspace） */
  const {
    workspace,
    setWorkspace,
    workspaceCheck,
    wsNotice,
    clearWsTimer,
    checkWorkspace,
    ensureWorkspace,
    handleWorkspaceChange,
    handleWorkspaceBlur,
    pickWorkspace,
    setWorkspaceAsDefault
  } = useTaskWorkspace({ onError: setError })
  const [compose, setCompose] = useState(true)
  /** 计划完成卡「继续追问」点击后递增，输入条据此聚焦输入框（2026-12-28） */
  const [composerFocusTick, setComposerFocusTick] = useState(0)
  /** 虚拟任务草稿（2026-12-28）：拖入文件/点「新任务」生成；不落库，开始成功后转正式任务并清除 */
  const [draftActive, setDraftActive] = useState(false)
  const [draftTitle, setDraftTitle] = useState('新任务')
  /** 任务页拖放识别高亮（工作区行；内容区另有 contentDropActive 表示"拖入输入框"） */
  const [taskDropActive, setTaskDropActive] = useState(false)
  const taskDropDepthRef = useRef(0)
  /** 内容区拖入文件高亮（2026-12-29：内容区拖入 = 拖入当前输入框） */
  const [contentDropActive, setContentDropActive] = useState(false)
  const contentDropDepthRef = useRef(0)
  const [reply, setReply] = useState('')
  const [now, setNow] = useState(() => Date.now())
  /** 当前任务工作区的项目记忆条数（顶栏「项目记忆」入口；2026-12-28） */
  const [projectMemoryCount, setProjectMemoryCount] = useState(0)
  const memoryWorkspace = state?.workspace ?? ''
  useEffect(() => {
    let alive = true
    const load = (): void => {
      const api = agentBridge()
      if (!api?.listMemories || !memoryWorkspace.trim()) {
        if (alive) setProjectMemoryCount(0)
        return
      }
      void api
        .listMemories()
        .then((list) => {
          if (!alive) return
          const norm = normalizeWorkspacePath(memoryWorkspace)
          const group = list.find(
            (item) =>
              item.scope === 'project' &&
              normalizeWorkspacePath(item.workspace ?? '') === norm
          )
          setProjectMemoryCount(group?.items.length ?? 0)
        })
        .catch(() => {
          if (alive) setProjectMemoryCount(0)
        })
    }
    load()
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') load()
    }
    window.addEventListener('focus', load)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      window.removeEventListener('focus', load)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [memoryWorkspace])
  /** 本轮附件：选择/拖入/粘贴/预览（2026-10-26 抽到 useTaskAttachments） */
  const {
    attachments,
    previews,
    fileNotice,
    setFileNotice,
    setAttachments,
    setPreviews,
    toAgentAttachments,
    addFiles,
    pickFiles,
    removeAttachment,
    clearAttachments,
    restoreAttachments,
    addFileObjects,
    handleDropFiles,
    handlePasteFiles
  } = useTaskAttachments()

  /** 任务真正启动成功：虚拟任务草稿转正式任务 → 清除草稿标记 */
  const handleTaskStarted = useCallback((): void => {
    setDraftActive(false)
    setDraftTitle('新任务')
  }, [])
  /** 引用/来源链接卡片：来源来自联网工具（AgentState.sources） */
  const linkHover = useLinkHover(state?.sources, state?.summary)
  /** 消息流交互：滚动/展开/复制/悬浮卡片/历史定位（2026-10-26 抽到 useTaskFlow） */
  const {
    scrollRef,
    stickRef,
    showJump,
    flashId,
    copiedId,
    expanded,
    hoverCard,
    clearHoverCard,
    markCopied,
    handleCopyStep,
    handleFlowHover,
    handleFlowOut,
    handleFlowClick,
    handleScroll,
    jumpToBottom,
    locateHistoryItem,
    locateStep,
    toggleExpanded,
    resetHighlight
  } = useTaskFlow({ linkHover, onNotice: setFileNotice })
  /** 定位到某一轮用户提问（悬浮「本轮次改动来自 N 轮」里点击轮次用；2026-12-30） */
  const locateRound = useCallback(
    (round: number): void => {
      if (round === 1) {
        locateHistoryItem({
          id: TASK_START_ID,
          text: state?.task ?? '',
          at: state?.startedAt ?? null
        })
        return
      }
      const roundSteps = (state?.steps ?? []).filter((item) => item.kind === 'round')
      const step = roundSteps[round - 2]
      if (!step) return
      locateHistoryItem({ id: step.id, text: step.title, at: step.startedAt })
    },
    [locateHistoryItem, state?.startedAt, state?.steps, state?.task]
  )
  /** 右键菜单（任务 = 删除；选中文字 = 复制） */
  const [menu, setMenu] = useState<TaskMenu | null>(null)
  /** 轨迹抽屉（2026-12-25）：每轮助手回复旁「轨迹」按钮打开 */
  const [traceView, setTraceView] = useState<{
    taskId: string
    turn: number
    records: AgentTraceRecord[]
    segment: number
  } | null>(null)
  const openTrace = useCallback(
    async (turn: number, segment?: number): Promise<void> => {
      const id = state?.id
      if (!id) return
      let records: AgentTraceRecord[] = []
      try {
        records = (await agentBridge()?.getTrace(id)) ?? []
      } catch {
        records = []
      }
      // 初始定位到被点击回复所在段（当前段或正在查看的旧段；2026-12-30）
      setTraceView({
        taskId: id,
        turn,
        records,
        segment: segment ?? state?.segmentIndex ?? 1
      })
    },
    [state?.id, state?.segmentIndex]
  )
  /** 已处理过的草稿 id（防止重渲染/重复事件把同一份文件启动两次） */
  const handledDraftRef = useRef<string | null>(null)
  /** 处理过草稿后保持 true：压住 getState/状态推送的「切到已有任务」，避免把草稿页藏掉 */
  const draftActiveRef = useRef(false)

  useEffect(() => {
    const api = agentBridge()
    if (!api) return
    let alive = true
    void api.getState().then((snapshot) => {
      if (!alive) return
      setState(snapshot)
      if (snapshot.status !== 'idle' && !draftActiveRef.current) setCompose(false)
    })
    void api
      .getLlmStatus()
      .then((llm) => {
        if (alive) status.onLlmStatus(llm)
      })
      .catch(() => {
        /* 余额是软功能：拿不到就不显示 */
      })
    const offState = api.onState((snapshot) => {
      setState(snapshot)
      if (snapshot.status !== 'idle' && !draftActiveRef.current) setCompose(false)
    })
    const offLlm = api.onLlmStatus((llm) => status.onLlmStatus(llm))
    return () => {
      alive = false
      offState()
      offLlm()
    }
  }, [])

  // 文件标签点「新任务」：切回新任务草稿页（2026-12-27）
  useEffect(() => {
    if (newTaskTick > 0) setCompose(true)
  }, [newTaskTick])

  // 面板可见性上报：面板挂载 ≠ 用户在看（切到别的标签页/工作窗被隐藏/被文件标签盖住）
  useEffect(() => {
    const api = agentBridge()
    if (!api?.panelActive) return
    const sync = (): void =>
      api.panelActive(!hidden && document.visibilityState === 'visible')
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      api.panelActive(false)
    }
  }, [hidden])

  const ticking = Boolean(
    state &&
      (state.status === 'running' ||
        state.status === 'waiting' ||
        state.status === 'preparing' ||
        state.status === 'queued' ||
        state.compacting === true)
  )
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [ticking])

  useLayoutEffect(() => {
    if (!stickRef.current) return
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [state])

  /** 右键菜单关闭（任务列表的删除/重命名/批量删除已随左栏抽到 TaskSidebar） */
  const closeTaskMenu = useCallback((): void => setMenu(null), [])

  /**
   * 压缩分段（2026-12-30）：同一任务按压缩切段。
   * 当前段数据在 state（可继续/再压缩）；旧段只读回看（按需 getSegment 拉快照）。
   */
  const currentSegmentIndex = state?.segmentIndex ?? 1
  const oldSegments = state?.segments ?? []
  const [viewingSegment, setViewingSegment] = useState<number | null>(null)
  const [segmentCache, setSegmentCache] = useState<Record<number, AgentTaskSegment>>({})
  const [segmentLoading, setSegmentLoading] = useState(false)
  const [segmentError, setSegmentError] = useState<string | null>(null)
  /** 「对话记录」横幅关闭态（2026-12-31）：按任务记住关闭时的段号；切任务/重启保持隐藏，新压缩后自动重新显示 */
  const [segmentBarHiddenMap, setSegmentBarHiddenMap] = useState<Record<string, number>>(() =>
    loadSegmentBarHidden()
  )
  const hideSegmentBar = useCallback((): void => {
    const id = state?.id
    if (!id) return
    setSegmentBarHiddenMap((prev) => {
      if (prev[id] === currentSegmentIndex) return prev
      const next = { ...prev, [id]: currentSegmentIndex }
      saveSegmentBarHidden(next)
      return next
    })
  }, [state?.id, currentSegmentIndex])
  /** 当前任务在当前段号已关闭过横幅（再次压缩段号变化 → 自动重新显示） */
  const segmentBarHidden = Boolean(
    state?.id && segmentBarHiddenMap[state.id] === currentSegmentIndex
  )
  /** 对话记录面板（顶部按钮 / 只读自动弹出；2026-12-31） */
  const [segmentPanel, setSegmentPanel] = useState<{
    mode: 'top' | 'bottom'
    rect?: { left: number; top: number; bottom: number }
  } | null>(null)
  const pendingLocateRef = useRef<ComposerHistoryItem | null>(null)
  const viewing = viewingSegment !== null

  /** 展示用状态：看当前段用 state；看旧段用旧段快照组合（只读） */
  const viewState = useMemo<AgentState | null>(() => {
    if (!state) return null
    if (viewingSegment === null) {
      // 段≥2：没有首轮任务（消息流/轮次不把原任务当首轮；首轮时间用段开始时间）
      if ((state.segmentIndex ?? 1) <= 1) return state
      return {
        ...state,
        task: '',
        attachments: undefined,
        startedAt: state.segmentStartedAt ?? state.startedAt
      }
    }
    const seg = segmentCache[viewingSegment]
    if (!seg) return null
    return {
      ...state,
      status: 'done',
      resumable: false,
      steps: seg.steps,
      todos: seg.todos,
      usage: seg.usage,
      segmentIndex: seg.index,
      startedAt: seg.startedAt,
      task: seg.index === 1 ? state.task : '',
      attachments: seg.index === 1 ? state.attachments : undefined,
      ackedRound: seg.ackedRound,
      ackedBatches: seg.ackedBatches,
      summary: seg.summary,
      error: undefined,
      approval: undefined,
      question: undefined,
      sources: undefined
    }
  }, [state, viewingSegment, segmentCache])

  /** 切换查看段：当前段直接回当前视图；旧段按需拉一次快照并缓存（2026-12-30） */
  const openSegment = useCallback(
    async (index: number, locate?: ComposerHistoryItem): Promise<void> => {
      const id = state?.id
      if (!id) return
      if (locate) pendingLocateRef.current = locate
      setSegmentError(null)
      if (index === currentSegmentIndex) {
        // 面板内点切换时面板保持打开（不关闭；2026-12-31 用户要求）
        setViewingSegment(null)
        return
      }
      const cached = segmentCache[index]
      if (cached) {
        setViewingSegment(index)
        // 进入压缩前对话：面板未打开时自动弹出（已打开则保持原位不移动；2026-12-31）
        setSegmentPanel((prev) => prev ?? { mode: 'bottom' })
        return
      }
      const api = agentBridge()
      if (!api?.getSegment) return
      setSegmentLoading(true)
      try {
        const result = await api.getSegment({ id, index })
        if (result.ok && result.segment) {
          const seg = result.segment
          setSegmentCache((prev) => ({ ...prev, [index]: seg }))
          setViewingSegment(index)
          setSegmentPanel((prev) => prev ?? { mode: 'bottom' })
        } else {
          setSegmentError(result.error ?? '读取压缩段失败')
        }
      } catch {
        setSegmentError('读取压缩段失败')
      } finally {
        setSegmentLoading(false)
      }
    },
    [currentSegmentIndex, segmentCache, state?.id]
  )

  /** 历史弹层切到旧段时按需取该段已发送轮次（2026-12-30） */
  const loadSegmentHistory = useCallback(
    async (index: number): Promise<ComposerHistoryItem[]> => {
      const id = state?.id
      if (!id || !state) return []
      let seg = segmentCache[index]
      if (!seg) {
        const result = await agentBridge()?.getSegment?.({ id, index })
        if (!result?.ok || !result.segment) return []
        seg = result.segment
        const loaded = seg
        setSegmentCache((prev) => ({ ...prev, [index]: loaded }))
      }
      const items = buildTaskHistory({
        ...state,
        status: 'done',
        resumable: false,
        steps: seg.steps,
        todos: seg.todos,
        usage: seg.usage,
        segmentIndex: seg.index,
        startedAt: seg.startedAt,
        task: seg.index === 1 ? state.task : '',
        attachments: seg.index === 1 ? state.attachments : undefined,
        ackedRound: seg.ackedRound,
        ackedBatches: seg.ackedBatches
      })
      return items.map((item) => ({ ...item, segment: seg.index }))
    },
    [segmentCache, state]
  )

  /** 顶部「对话记录」按钮（/只读条历史按钮）：打开/收起对话记录面板（2026-12-31） */
  const openHistoryPanelFromButton = useCallback((anchor: HTMLElement): void => {
    const rect = anchor.getBoundingClientRect()
    setSegmentPanel((prev) =>
      prev && prev.mode === 'top'
        ? null
        : {
            mode: 'top',
            rect: { left: rect.left, top: rect.top, bottom: rect.bottom }
          }
    )
  }, [])
  /** 只读条左侧历史按钮（2026-12-31）：点击的正上方弹出对话记录面板 */
  const readonlyHistoryBtnRef = useRef<HTMLButtonElement | null>(null)
  const toggleReadonlyHistoryPanel = useCallback((anchor: HTMLElement): void => {
    setSegmentPanel((prev) => {
      if (prev) return null
      const rect = anchor.getBoundingClientRect()
      return {
        mode: 'bottom',
        rect: { left: rect.left, top: rect.top, bottom: rect.bottom }
      }
    })
  }, [])
  // 自动弹出的底部面板（无锚点）：等只读条渲染后取历史按钮位置，贴到它正上方
  useEffect(() => {
    if (!segmentPanel || segmentPanel.mode !== 'bottom' || segmentPanel.rect) return
    const el = readonlyHistoryBtnRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    setSegmentPanel((prev) =>
      prev && prev.mode === 'bottom' && !prev.rect
        ? { mode: 'bottom', rect: { left: rect.left, top: rect.top, bottom: rect.bottom } }
        : prev
    )
  }, [segmentPanel, viewingSegment])
  /** 面板条目点击：定位到该轮提问（任务页滚动定位），随后收起面板（2026-12-31） */
  const handlePanelLocate = useCallback(
    (item: ComposerHistoryItem): void => {
      locateHistoryItem(item)
      setSegmentPanel(null)
    },
    [locateHistoryItem]
  )

  /** 历史定位：当前段直接定位；旧段先切到该段只读视图再定位（2026-12-30） */
  const handleLocateHistory = useCallback(
    (item: ComposerHistoryItem): void => {
      if (typeof item.segment === 'number' && item.segment !== currentSegmentIndex) {
        void openSegment(item.segment, item)
        return
      }
      locateHistoryItem(item)
    },
    [currentSegmentIndex, locateHistoryItem, openSegment]
  )

  // 压缩开始：滚到消息流底部，确保「压缩中」卡片（含计时）可见（2026-12-30）
  useEffect(() => {
    if (!state?.compacting) return
    jumpToBottom()
    // 卡片挂载/布局/过渡动画后再补滚两次，避免只露出半张卡
    const raf = window.requestAnimationFrame(() => jumpToBottom())
    const timer = window.setTimeout(() => jumpToBottom(), 160)
    return () => {
      window.cancelAnimationFrame(raf)
      window.clearTimeout(timer)
    }
  }, [state?.compacting, jumpToBottom])

  // 旧段历史定位：等旧段快照渲染后再定位
  useEffect(() => {
    const pending = pendingLocateRef.current
    if (!pending || viewingSegment === null) return
    if (!segmentCache[viewingSegment]) return
    pendingLocateRef.current = null
    const timer = window.setTimeout(() => {
      locateHistoryItem(pending)
    }, 120)
    return () => window.clearTimeout(timer)
  }, [viewingSegment, segmentCache, locateHistoryItem])

  // 压缩切出新段后回到当前段视图、面板收起（横幅按持久化的段号判断：新段号会自动重新显示）
  useEffect(() => {
    setViewingSegment(null)
    setSegmentPanel(null)
  }, [state?.segmentIndex])

  const segmentOptions = useMemo(
    () =>
      [
        ...oldSegments.map((seg) => {
          const time = formatSegmentTime(seg.compactedAt ?? seg.endedAt ?? seg.startedAt)
          const rounds =
            typeof seg.roundCount === 'number' && seg.roundCount > 0 ? `（${seg.roundCount} 轮）` : ''
          return {
            index: seg.index,
            label: `${time ? `压缩前 · ${time}` : '压缩前对话'}${rounds}`,
            current: false
          }
        }),
        { index: currentSegmentIndex, label: '当前对话', current: true }
      ].sort((a, b) => a.index - b.index),
    [oldSegments, currentSegmentIndex]
  )

  /** 本任务已发送消息（当前查看段/当前段轮次；压缩面板悬浮 n 轮预览与输入框历史共用） */
  const history = useMemo(() => buildTaskHistory(viewState), [viewState])

  /**
   * 上下文占用（2026-12-27）：优先用主进程实时 state.context（每次模型调用后更新）；
   * 查看重启前的历史任务时 state.context 不落盘、也没有 Agent 可恢复，退到最后一条带统计的
   * 步骤快照（轮末写入的 contextUsed/contextWindow 已随步骤持久化），能量条同样能显示。
   */
  const contextUsage = useMemo(() => {
    const live = state?.context
    if (live && live.window > 0 && live.used > 0) return live
    const steps = state?.steps ?? []
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const stats = steps[index].stats
      if (stats && (stats.contextWindow ?? 0) > 0 && (stats.contextUsed ?? 0) > 0) {
        return { used: stats.contextUsed as number, window: stats.contextWindow as number }
      }
    }
    return undefined
  }, [state?.context, state?.steps])

  // 压缩上下文（2026-12-25，手动）：执行/等待确认中不可压（按钮已禁用，这里兜底提示）；
  // 2026-12-30 改成设置浮层：可选压缩方式（结构化/简要摘要/仅清理工具结果）与保留轮数
  const compactContext = useCallback(
    async (anchor: HTMLElement | null = null): Promise<void> => {
      const api = agentBridge()
      const id = state?.id
      if (!api?.compact || !id) return
      // 上下文太短（< max(20k, 窗口×5%)）不给压：按钮也禁用，这里兜底
      const usage = contextUsage
      const tooShort = usage ? compactTooShortReason(usage.used, usage.window) : null
      if (tooShort) {
        setError(tooShort)
        return
      }
      const choice = await showCompactDialog({
        anchor,
        used: usage?.used,
        windowTokens: usage?.window,
        // 悬浮轮数按钮显示最近 n 轮用户询问（当前段轮次；2026-12-30）
        turns: history.map((item) => ({
          round: item.round,
          text: item.text,
          at: item.at
        })),
      })
      if (!choice) return
      setError(null)
      try {
        const result = await api.compact({ id, mode: choice.mode, keepTurns: choice.keepTurns })
        if (!result.ok) setError(result.error ?? '压缩失败')
      } catch {
        setError('压缩失败')
      }
    },
    [contextUsage, history, state?.id]
  )

  /** 上下文太短提示（按钮禁用 + 悬浮说明；2026-12-30） */
  const compactShortReason = useMemo(
    () =>
      contextUsage ? compactTooShortReason(contextUsage.used, contextUsage.window) : null,
    [contextUsage]
  )

  // 切换任务：清掉上一条历史选中文本、附件、轨迹抽屉和定位高亮
  useEffect(() => {
    resetHighlight()
    setReply('')
    clearAttachments()
    setFileNotice(null)
    setTraceView(null)
    setViewingSegment(null)
    setSegmentCache({})
    setSegmentError(null)
    setSegmentPanel(null)
    pendingLocateRef.current = null
  }, [state?.id, clearAttachments, resetHighlight])

  /** 取消最近一次「标记本轮次已处理」（已处理按钮点击；抵消 ack，回到未处理态；2026-12-30） */
  const handleUnackChanges = useCallback(async (): Promise<void> => {
    const api = agentBridge()
    const id = state?.id
    if (!api?.unackChanges || !id) return
    const result = await api.unackChanges({ id })
    if (!result.ok) setError(result.error ?? '取消已处理失败')
  }, [state?.id])

  /** 撤回尚未被模型处理的插话：主进程移除队列消息与气泡，文本+附件回填输入框并聚焦（2026-12-30） */
  const handleRetractFollowUp = useCallback(
    async (step: AgentStep): Promise<void> => {
      const api = agentBridge()
      const id = state?.id
      if (!api?.retractFollowUp || !id) return
      const result = await api.retractFollowUp({ id, stepId: step.id })
      if (!result.ok) {
        setError(result.error ?? '撤回失败')
        return
      }
      setError(null)
      setReply(result.text ?? step.title)
      restoreAttachments(result.attachments ?? [])
      setComposerFocusTick((value) => value + 1)
    },
    [restoreAttachments, state?.id]
  )

  /** 切换任务/发送后恢复「跟随到底」：设标记并立即滚到最底部（2026-12-30） */
  const stickToBottom = useCallback((): void => {
    jumpToBottom()
  }, [jumpToBottom])

  // 文件页「在任务中查看」：定位并高亮指定步骤；步骤被旧过程折叠时强制展开完整过程再重试（2026-12-27）；
  // 带 segment（旧对话）时先切到压缩前对话只读视图再定位（2026-12-30）
  const [focusFullTick, setFocusFullTick] = useState(0)
  /** 文件页联动切旧对话只做一次（用户随后手动切段不再被拉回；2026-12-30） */
  const focusSegmentAppliedRef = useRef('')
  useEffect(() => {
    if (!focusStep) return
    const targetSegment = typeof focusStep.segment === 'number' ? focusStep.segment : null
    if (targetSegment !== null && targetSegment !== currentSegmentIndex) {
      if (viewingSegment !== targetSegment) {
        const key = `${focusStep.tick}:${targetSegment}`
        if (focusSegmentAppliedRef.current === key) return
        focusSegmentAppliedRef.current = key
        void openSegment(targetSegment)
        return
      }
    }
    const stepId = focusStep.stepId
    if (!stepId) return
    let cancelled = false
    let attempts = 0
    let timer = 0
    const tryLocate = (): void => {
      if (cancelled) return
      if (locateStep(stepId)) return
      attempts += 1
      if (attempts === 1) setFocusFullTick((value) => value + 1)
      if (attempts <= 12) {
        timer = window.setTimeout(tryLocate, 100)
        return
      }
      setFileNotice('这一步太久了，已不在当前视图里')
      window.setTimeout(() => {
        if (!cancelled) setFileNotice(null)
      }, 3000)
    }
    // 等切回任务标签后布局稳定再定位
    timer = window.setTimeout(tryLocate, 60)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [focusStep, locateStep, currentSegmentIndex, viewingSegment, openSegment])

  /** 按用户轮次分组的改动 + 未处理计数（上下文条/横幅用；与标签上「文件 N」角标同口径；2026-12-29） */
  const roundData = useMemo(() => {
    // 查看旧对话（压缩前对话）时按旧段快照的步骤算改动（只读；2026-12-30）
    const rounds = collectFileChangeRounds(viewState)
    const acked = viewState?.ackedRound ?? 0
    return {
      rounds,
      acked,
      pendingCounts: fileChangeCounts(pendingChanges(rounds, acked)),
      totalCount: fileChangeCounts(mergeRoundChanges(rounds)).total,
      current: lastPendingChangedRound(rounds, acked)
    }
  }, [viewState])
  const taskCounts = roundData.pendingCounts
  /** 未处理改动里不在当前任务工作区的个数（横幅计数后缀「含 N 个工作区外」；2026-12-30） */
  const pendingOutsideCount = useMemo(() => {
    const workspace = state?.workspace ?? ''
    if (!workspace) return 0
    let count = 0
    for (const entry of pendingChanges(roundData.rounds, roundData.acked).values()) {
      if (isOutsideWorkspace(entry.path, workspace)) count += 1
    }
    return count
  }, [roundData, state?.workspace])
  /** 「标记本轮次已处理」悬浮显示的轮次输入：未处理且有文件改动的轮次（2026-12-30） */
  const ackTipEntries = useMemo(
    () =>
      roundData.rounds
        .filter((item) => item.round > roundData.acked && item.counts.total > 0)
        .map((item) => ({
          round: item.round,
          input: item.input,
          startedAt: item.startedAt,
          note: `改动 ${item.counts.total} 个文件`
        })),
    [roundData]
  )
  /** 计划卡累计执行时长（2026-12-28）：只累计 preparing/running（不含等待确认/间隔） */
  const activeElapsedMs = useMemo(() => {
    const base = state?.activeMs ?? 0
    const counting = state?.status === 'preparing' || state?.status === 'running'
    const live = counting && state?.activeSince ? Math.max(0, now - state.activeSince) : 0
    return base + live
  }, [state?.activeMs, state?.activeSince, state?.status, now])
  /** 计划卡关闭状态（按任务 id 记录；顶部「计划 N/M」按钮可重新打开；2026-12-28） */
  const [closedPlanIds, setClosedPlanIds] = useState<Set<string>>(() => new Set())
  const planTotal = viewing ? 0 : (state?.todos?.length ?? 0)
  const planDone = (state?.todos ?? []).filter((item) => item.status === 'done').length
  const planHidden = Boolean(state?.id && closedPlanIds.has(state.id))
  const closePlan = useCallback((): void => {
    const id = state?.id
    if (!id) return
    setClosedPlanIds((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }, [state?.id])
  const openPlan = useCallback((): void => {
    const id = state?.id
    if (!id) return
    setClosedPlanIds((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }, [state?.id])
  /** 横幅关闭状态（2026-12-28）：按任务+改动步骤签名记录；新文件改动签名变化后重新弹出 */
  const [dismissedBanner, setDismissedBanner] = useState<{
    taskId: string
    sig: string
  } | null>(null)
  const changeSignature = useMemo(
    () =>
      (state?.steps ?? [])
        .filter((step) => step.fileChange)
        .map((step) => `${step.id}:${step.endedAt ?? step.startedAt}`)
        .join('|'),
    [state?.steps]
  )
  // 切换任务后重置横幅关闭状态：切走再切回也会再次显示（同任务内关闭后仍等新改动才弹出；2026-12-28）
  const lastTaskIdRef = useRef<string>('')
  useEffect(() => {
    const id = state?.id ?? ''
    if (id !== lastTaskIdRef.current) {
      lastTaskIdRef.current = id
      setDismissedBanner(null)
    }
  }, [state?.id])

  // 任务页重新可见（切回任务标签 / 工作窗重新显示 / 最小化恢复）时清掉横幅的临时关闭状态，
  // 有改动就继续显示；关闭只在当前停留期间有效（2026-12-30）
  const bannerVisibilityRef = useRef(true)
  useEffect(() => {
    const sync = (): void => {
      const visible = !hidden && document.visibilityState === 'visible'
      if (!bannerVisibilityRef.current && visible) setDismissedBanner(null)
      bannerVisibilityRef.current = visible
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [hidden])

  /** 当前对话发送成功：对话记录横幅自动收起并持久记住（等同点 ×；2026-12-31 用户要求） */
  const handleMessageSent = useCallback((): void => {
    hideSegmentBar()
  }, [hideSegmentBar])

  // 任务执行：启动/发送/切换/审批/回答/计划（2026-10-26 抽到 useTaskExecution）
  const {
    startWith,
    start,
    send,
    selectTask,
    approve,
    changeMode,
    answerQuestion,
    executePlan
  } = useTaskExecution({
    composeMode,
    task,
    reply,
    workspace,
    attachments,
    state,
    checkWorkspace,
    clearWsTimer,
    clearAttachments,
    toAgentAttachments,
    onError: setError,
    onReplyChange: setReply,
    onTaskChange: setTask,
    onComposeChange: setCompose,
    onFileNotice: setFileNotice,
    stickToBottom,
    onStarted: handleTaskStarted,
    onMessageSent: handleMessageSent
  })

  // 宠物窗带文件的消息：预填草稿 + 用默认工作区自动开始；工作区无效时保留草稿并报错
  useEffect(() => {
    if (!draft) return
    const draftId =
      draft.id ?? `${draft.text}|${(draft.attachments ?? []).map((item) => item.path).join('|')}`
    if (handledDraftRef.current === draftId) return
    handledDraftRef.current = draftId
    draftActiveRef.current = true
    onDraftHandled?.(draftId)

    const api = agentBridge()
    if (!api) {
      setError('任务模式不可用：请重启应用')
      return
    }
    const files = (draft.attachments ?? [])
      .map((item) => ({ path: item.path, name: item.name, size: 0 }))
      .filter((file) => unsupportedReason(file) === null)
      .slice(0, MAX_ATTACHMENTS)
    // 类型不支持的附件：路径拼进正文，交给模型自行读取（2026-12-29）
    const rejectedPaths = (draft.attachments ?? [])
      .map((item) => ({ path: item.path, name: item.name, size: 0 }))
      .filter((file) => unsupportedReason(file) !== null)
      .map((file) => quotePath(file.path))
    const text =
      [draft.text.trim(), ...rejectedPaths].filter(Boolean).join(' ') ||
      (files.length > 0 ? '帮我看看这些文件' : '')

    setCompose(true)
    setTask(text)
    setAttachments(files)
    setPreviews({})
    setError(null)

    void api
      .getDefaultWorkspace()
      .then((resolved) => {
        setWorkspace(resolved)
        return startWith(text, files, resolved)
      })
      .catch((err) => {
        setError(`默认工作区不可用：${errorText(err)}`)
        setCompose(true)
      })
  }, [draft, onDraftHandled, startWith])

  const chooseComposeMode = useCallback((mode: ExecutionMode): void => {
    setComposeMode(mode)
  }, [])

  /** 计划完成卡「继续追问」：聚焦底部输入框，保持计划模式继续讨论/调整计划 */
  const handleContinueAsk = useCallback((): void => {
    setComposerFocusTick((value) => value + 1)
  }, [])

  // 通知点击：切到指定任务
  useEffect(() => {
    if (!focusTaskId) return
    void selectTask(focusTaskId).then(() => onFocusHandled?.())
  }, [focusTaskId, onFocusHandled, selectTask])

  /**
   * 任务列表右键「开启新任务」（2026-12-28）：清空当前输入/附件成全新草稿，
   * 工作区设为该任务的文件夹，草稿标题固定「新任务」。
   */
  const openNewTaskWithWorkspace = useCallback(
    (raw: string): void => {
      const target = raw.trim()
      if (!target) {
        setError('这个任务没有工作区')
        return
      }
      clearWsTimer()
      draftActiveRef.current = true
      setTask('')
      setReply('')
      clearAttachments()
      setFileNotice(null)
      setError(null)
      setDraftActive(true)
      setDraftTitle('新任务')
      setCompose(true)
      setWorkspace(target)
      void checkWorkspace(target)
    },
    [clearWsTimer, clearAttachments, setFileNotice, checkWorkspace, setWorkspace]
  )

  /**
   * 拖入识别统一入口（2026-12-28）：左栏 / 新任务工作区行 / 文件页左栏共用。
   * 同工作区已有任务 → 切过去；否则生成虚拟任务草稿：工作区=目录、标题=文件夹名。
   * 2026-12-29 用户定稿：左栏拖入只用于识别工作区生成草稿——拖入的文件不进附件栏，
   * 也不往输入框填路径。
   */
  const applyWorkspaceDrop = useCallback(
    async (payload: { dir: string; title?: string; files?: string[] }): Promise<void> => {
      const { dir } = payload
      const api = agentBridge()
      if (!api) {
        setError('任务模式不可用：请重启应用')
        return
      }
      try {
        const list = await api.getTasks()
        const norm = normalizeWorkspacePath(dir)
        const match = list
          .filter((item) => normalizeWorkspacePath(item.workspace) === norm)
          .sort((a, b) => b.updatedAt - a.updatedAt)[0]
        if (match) {
          await selectTask(match.id)
          return
        }
      } catch {
        /* 列表获取失败：按无同目录任务处理 */
      }
      clearWsTimer()
      setError(null)
      setWorkspace(dir)
      void checkWorkspace(dir)
      setDraftActive(true)
      setDraftTitle(payload.title || baseNameOfPath(dir) || '新任务')
      setCompose(true)
    },
    [selectTask, clearWsTimer, setWorkspace, checkWorkspace]
  )

  /** 点「新任务」：进入草稿页（草稿不存在时创建虚拟任务条目） */
  const handleNewTask = useCallback((): void => {
    if (!draftActive) {
      setDraftActive(true)
      setDraftTitle('新任务')
    }
    setCompose(true)
  }, [draftActive])

  /** 删除草稿（丢弃）：清空输入/附件，工作区回到默认，退出草稿页 */
  const deleteDraft = useCallback((): void => {
    setDraftActive(false)
    setDraftTitle('新任务')
    setTask('')
    setReply('')
    clearAttachments()
    setError(null)
    setCompose(false)
    const api = agentBridge()
    if (api?.getDefaultWorkspace) {
      void api
        .getDefaultWorkspace()
        .then((path) => {
          clearWsTimer()
          setWorkspace(path)
          void checkWorkspace(path)
        })
        .catch(() => {
          /* 默认工作区不可用：保留当前工作区 */
        })
    }
  }, [clearAttachments, clearWsTimer, setWorkspace, checkWorkspace])

  /** 已处理过的拖放请求 tick（防止重复处理） */
  const handledWorkspaceRequestRef = useRef(0)
  // 拖文件到文件页左栏等（切到任务标签后由这里处理，2026-12-28）
  useEffect(() => {
    if (!workspaceRequest) return
    if (handledWorkspaceRequestRef.current === workspaceRequest.tick) return
    handledWorkspaceRequestRef.current = workspaceRequest.tick
    if (workspaceRequest.newTask) {
      openNewTaskWithWorkspace(workspaceRequest.path)
      return
    }
    void applyWorkspaceDrop({
      dir: workspaceRequest.path,
      files: workspaceRequest.files ?? []
    })
  }, [workspaceRequest, applyWorkspaceDrop, openNewTaskWithWorkspace])

  // ---- 任务页拖放（2026-12-28）：工作区行 / 任务页空白区 → 识别目录生成虚拟任务 ----
  const onTaskPageDragEnter = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    taskDropDepthRef.current += 1
    setTaskDropActive(true)
  }, [])

  const onTaskPageDragOver = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, [])

  const onTaskPageDragLeave = useCallback((event: ReactDragEvent<HTMLElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    taskDropDepthRef.current = Math.max(0, taskDropDepthRef.current - 1)
    if (taskDropDepthRef.current === 0) setTaskDropActive(false)
  }, [])

  const onTaskPageDrop = useCallback(
    (event: ReactDragEvent<HTMLElement>): void => {
      if (!dragHasTaskDrop(event.dataTransfer)) return
      event.preventDefault()
      taskDropDepthRef.current = 0
      setTaskDropActive(false)
      const dataTransfer = event.dataTransfer
      void resolveTaskDrop(dataTransfer).then((result) => {
        if (!result.dir || result.error) {
          setError(result.error ?? '无法识别拖入的文件')
          return
        }
        void applyWorkspaceDrop({ dir: result.dir, title: result.title, files: result.files })
      })
    },
    [applyWorkspaceDrop]
  )

  /** 拖入的文件/路径结果插入输入框（追加引用标记或绝对路径；2026-12-30 抽公共） */
  const appendDroppedTokens = useCallback(
    (tokens: string[]): void => {
      if (tokens.length === 0) return
      const text = tokens.join(' ')
      const append = (prev: string): string =>
        prev.length > 0 && !/\s$/.test(prev) ? `${prev} ${text}` : `${prev}${text}`
      const heroVisible = compose || !state || state.status === 'idle'
      if (heroVisible) setTask(append)
      else setReply(append)
    },
    [compose, state]
  )

  /**
   * 内容区拖入（2026-12-29 用户定稿）：相当于拖进当前输入框（新任务页中间卡片 / 任务中底部输入条）。
   * 支持类型的文件加入附件并插入引用标记；不支持的文件、文件夹一律把 '绝对路径' 填进输入框。
   * （拖到左栏 / 工作区行仍走工作区识别，不在此列。）
   */
  const attachDroppedPaths = useCallback(
    async (paths: string[]): Promise<void> => {
      if (paths.length === 0) {
        setError('无法识别拖入的文件（网页里的文件请先保存到本地）')
        return
      }
      const bridge = filesBridge()
      const picked: PickedFile[] = []
      const unknownPaths: string[] = []
      for (const path of paths) {
        if (!bridge?.stat) {
          unknownPaths.push(path)
          continue
        }
        try {
          const info = await bridge.stat(path)
          if (info) picked.push(info)
          else unknownPaths.push(path) // 目录 / 非普通文件 → 当未知路径
        } catch {
          unknownPaths.push(path)
        }
      }
      const result = addFiles(picked)
      const tokens = [
        ...result.added.map((file) => refToken(file.ref ?? file.name)),
        ...result.rejected.map((file) => quotePath(file.path)),
        ...unknownPaths.map((path) => quotePath(path))
      ]
      appendDroppedTokens(tokens)
    },
    [addFiles, appendDroppedTokens]
  )

  const onContentDragEnter = useCallback((event: ReactDragEvent<HTMLDivElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    contentDropDepthRef.current += 1
    setContentDropActive(true)
  }, [])

  const onContentDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, [])

  const onContentDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>): void => {
    if (!dragHasTaskDrop(event.dataTransfer)) return
    event.preventDefault()
    contentDropDepthRef.current = Math.max(0, contentDropDepthRef.current - 1)
    if (contentDropDepthRef.current === 0) setContentDropActive(false)
  }, [])

  const onContentDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>): void => {
      if (!dragHasTaskDrop(event.dataTransfer)) return
      event.preventDefault()
      contentDropDepthRef.current = 0
      setContentDropActive(false)
      // DataTransfer 在 drop 回调结束后会被清空：必须同步提取路径/文件
      const dt = event.dataTransfer
      const types = Array.from(dt.types ?? [])
      const paths = extractDropPaths(dt)
      const files = Array.from(dt.files ?? [])
      // 排查「无法识别拖入的文件」用：看主进程日志里的 [work-renderer] [work] drag drop
      console.log('[work] drag drop', { paths: paths.length, files: files.length, types })
      if (paths.length > 0) {
        void attachDroppedPaths(paths)
        return
      }
      if (files.length > 0) {
        // 拿不到本地路径（无路径 File / 内存图片等）：走附件 File 逻辑兜底（图片可落盘）
        void addFileObjects(files).then((result) => {
          const tokens = [
            ...result.added.map((file) => refToken(file.ref ?? file.name)),
            ...result.rejected.map((file) => quotePath(file.path))
          ]
          if (tokens.length === 0) {
            setError('无法识别拖入的文件（网页里的文件请先保存到本地）')
            return
          }
          appendDroppedTokens(tokens)
        })
        return
      }
      void attachDroppedPaths(paths)
    },
    [addFileObjects, appendDroppedTokens, attachDroppedPaths]
  )

  /** 输入卡片（附件拖放区）内部不参与内容区拖放识别（新任务卡片主体 / 任务输入条） */
  const isInputCardTarget = (target: EventTarget | null): boolean => {
    const el = target as HTMLElement | null
    return Boolean(el?.closest?.('.task-hero-card, .task-composer'))
  }
  const mainDragHandlers = {
    onDragEnter: (event: ReactDragEvent<HTMLDivElement>): void => {
      if (isInputCardTarget(event.target)) {
        // 指针进入输入区（输入条/新任务卡片）：收起内容区拖放提示，drop 由输入区自己处理（2026-12-30）
        contentDropDepthRef.current = 0
        setContentDropActive(false)
        return
      }
      onContentDragEnter(event)
    },
    onDragOver: (event: ReactDragEvent<HTMLDivElement>): void => {
      if (isInputCardTarget(event.target)) return
      onContentDragOver(event)
    },
    onDragLeave: (event: ReactDragEvent<HTMLDivElement>): void => {
      if (isInputCardTarget(event.target)) return
      onContentDragLeave(event)
    },
    onDrop: (event: ReactDragEvent<HTMLDivElement>): void => {
      if (isInputCardTarget(event.target)) {
        // drop 落在输入区：内容区拖放状态一并清掉（否则蓝框/提示残留，2026-12-30）
        contentDropDepthRef.current = 0
        setContentDropActive(false)
        return
      }
      onContentDrop(event)
    }
  }

  // 拖放状态兜底清理（2026-12-30）：拖出窗口 / 拖拽取消 / drop 落在组件外等拿不到 dragleave 时，
  // 避免蓝色虚线框和「松开：…」提示一直挂着
  useEffect(() => {
    const clear = (): void => {
      taskDropDepthRef.current = 0
      contentDropDepthRef.current = 0
      setTaskDropActive(false)
      setContentDropActive(false)
    }
    const onDrop = (): void => clear()
    const onDragEnd = (): void => clear()
    const onDragLeave = (event: DragEvent): void => {
      // relatedTarget 为 null = 拖出了应用窗口
      if (event.relatedTarget === null) clear()
    }
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('dragleave', onDragLeave)
    return () => {
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('dragleave', onDragLeave)
    }
  }, [])
  /** 工作区那一行（红框）：独立 dropzone，阻止冒泡到卡片附件拖放 */
  const footDropHandlers = {
    onDragEnter: (event: ReactDragEvent<HTMLDivElement>): void => {
      event.stopPropagation()
      onTaskPageDragEnter(event)
    },
    onDragOver: (event: ReactDragEvent<HTMLDivElement>): void => {
      event.stopPropagation()
      onTaskPageDragOver(event)
    },
    onDragLeave: (event: ReactDragEvent<HTMLDivElement>): void => {
      event.stopPropagation()
      onTaskPageDragLeave(event)
    },
    onDrop: (event: ReactDragEvent<HTMLDivElement>): void => {
      event.stopPropagation()
      onTaskPageDrop(event)
    }
  }

  const approval = state?.approval
  const remaining = approval ? Math.max(0, Math.ceil((approval.expiresAt - now) / 1000)) : 0
  const busy =
    state?.status === 'queued' ||
    state?.status === 'preparing' ||
    state?.status === 'running' ||
    state?.status === 'waiting'
  /** 可被 Esc 强制中断的状态（不含 waiting：等你确认/提交时避免误取消，2026-12-28） */
  const interruptible =
    state?.status === 'queued' || state?.status === 'preparing' || state?.status === 'running'
  const stopTask = useCallback((): void => {
    const id = state?.id
    if (id) void agentBridge()?.cancel(id)
  }, [state?.id])
  // 任务执行中按 Esc 强制中断（有菜单/弹窗/输入法组合时让它们先处理；阻止全屏 Esc 退出）
  useEffect(() => {
    if (!interruptible) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented || event.isComposing) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (
        document.querySelector(
          '.task-menu, .modal-mask, .task-attach-lightbox, [role="dialog"]'
        )
      ) {
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      stopTask()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [interruptible, stopTask])
  const showHero = compose || !state || state.status === 'idle'
  /** 改动已全部标记处理（仍有累计改动）：横幅继续显示原计数并标「已处理 ✓」（2026-12-30） */
  const handledAllChanges = roundData.totalCount > 0 && taskCounts.total === 0
  /** 已全部处理时横幅显示的计数：最后一次「标记本轮次已处理」批次的改动（与处理前数字一致） */
  const handledSummary = useMemo(() => {
    if (!handledAllChanges) return null
    const groups = ackBatchGroups(roundData.rounds, viewState?.ackedBatches, roundData.acked)
    const last = groups[groups.length - 1]
    const changes = last ? last.changes : pendingChanges(roundData.rounds, 0)
    const counts = last ? last.counts : fileChangeCounts(changes)
    let outside = 0
    for (const entry of changes.values()) {
      if (isOutsideWorkspace(entry.path, state?.workspace ?? '')) outside += 1
    }
    return { counts, outside }
  }, [handledAllChanges, roundData, viewState?.ackedBatches, state?.workspace])
  /** 任务页顶部横幅显示条件（2026-12-30）：有未处理改动，或改动已全部处理完（显示已处理 ✓） */
  const showContextBanner = Boolean(
    state &&
      state.status !== 'idle' &&
      state.id &&
      (taskCounts.total > 0 || handledAllChanges) &&
      !(dismissedBanner && dismissedBanner.taskId === state.id && dismissedBanner.sig === changeSignature)
  )
  const flow = (viewState?.steps ?? [])
    .filter((step) => step.kind !== 'todo')
    // 取消/中断留下的空思考占位不展示（新收尾已删；这里兜底旧落盘数据；运行中的占位保留）
    .filter(
      (step) =>
        !(step.kind === 'thinking' && step.status !== 'running' && (step.detail ?? '').trim() === '')
    )
    .slice(-200)
  /** 当前正在跑的命令/工具（输入框上方常驻状态条用） */
  const runningStep = useMemo<AgentStep | null>(() => {
    const steps = state?.steps ?? []
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]
      if (step.kind === 'tool' && step.status === 'running') return step
    }
    return null
  }, [state])

  /**
   * 运行中步骤是否在消息流视口内（2026-12-27）：在视口内时输入框上方的常驻运行条隐藏（消息流里的
   * 工具行已显示命令/计时），滚出视口才出现，继续提供「定位 / 中止」。
   */
  const [runningInView, setRunningInView] = useState(false)
  useEffect(() => {
    const scroller = scrollRef.current
    const stepId = runningStep?.id
    if (!scroller || !stepId) {
      setRunningInView(false)
      return
    }
    const target = scroller.querySelector<HTMLElement>(
      `[data-step-id="${CSS.escape(stepId)}"]`
    )
    if (!target) {
      setRunningInView(false)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1]
        setRunningInView(Boolean(entry && entry.isIntersecting))
      },
      { root: scroller, threshold: 0 }
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [runningStep?.id, scrollRef])

  return (
    <div className={`task-layout${immersive ? ' task-layout-immersive' : ''}`}>
      {!immersive ? (
        <TaskSidebar
          activeId={state?.id}
          compose={compose}
          onNew={handleNewTask}
          onSelect={(id) => void selectTask(id)}
          onError={setError}
          onUseWorkspace={(dir, files) => void applyWorkspaceDrop({ dir, files })}
          onNewTaskWithWorkspace={openNewTaskWithWorkspace}
          draft={draftActive ? { title: draftTitle || '新任务', active: compose } : null}
          onSelectDraft={() => setCompose(true)}
          onRenameDraft={(title) => setDraftTitle(title.trim() || '新任务')}
          onDeleteDraft={deleteDraft}
        />
      ) : null}

      <div
        className={`task-main${!showHero && planTotal > 0 && !planHidden ? ' has-plan' : ''}${
          taskDropActive || contentDropActive ? ' task-main-drop-active' : ''
        }`}
        {...mainDragHandlers}
        onContextMenu={(event) => {
          const selection = window.getSelection()?.toString() ?? ''
          const target = event.target as HTMLElement | null
          // 提问卡选项右键（2026-12-31）：有选中文字就复制选中，否则复制该选项全文
          const optionEl = target?.closest?.('.task-question-option') as HTMLElement | null
          if (optionEl) {
            const optionText = selection.trim() || (optionEl.textContent ?? '').trim()
            if (optionText) {
              event.preventDefault()
              setMenu({ kind: 'text', text: optionText, x: event.clientX, y: event.clientY })
              return
            }
          }
          // 消息上右键（2026-12-24）：复制本条全文（Markdown 原文）+ 复制选中
          const msgEl = target?.closest?.('.task-msg[data-copy-text]') as HTMLElement | null
          const messageText = msgEl?.dataset.copyText ?? ''
          if (messageText.trim().length > 0) {
            event.preventDefault()
            setMenu({
              kind: 'message',
              text: messageText,
              selection,
              x: event.clientX,
              y: event.clientY
            })
            return
          }
          if (selection.trim().length > 0) {
            event.preventDefault()
            setMenu({ kind: 'text', text: selection, x: event.clientX, y: event.clientY })
          }
        }}
      >
        {contentDropActive ? (
          <div className="task-drop-hint">松开：把文件加到输入框</div>
        ) : taskDropActive ? (
          <div className="task-drop-hint">松开：以拖入的文件夹/文件生成任务</div>
        ) : null}
        {showHero ? (
          <NewTaskPanel
            task={task}
            workspace={workspace}
            mode={composeMode}
            onModeChange={chooseComposeMode}
            attachments={attachments}
            previews={previews}
            error={error}
            notice={wsNotice}
            onTaskChange={setTask}
            onDrop={handleDropFiles}
            onRemoveAttachment={removeAttachment}
            onPaste={handlePasteFiles}
            onPasteFiles={addFileObjects}
            onPickFiles={pickFiles}
            onPickWorkspace={() => void pickWorkspace()}
            onSetDefaultWorkspace={() => void setWorkspaceAsDefault()}
            workspaceValid={workspaceCheck.status === 'valid'}
            workspaceChecking={workspaceCheck.status === 'checking'}
            workspaceError={workspaceCheck.status === 'invalid' ? workspaceCheck.error : null}
            onWorkspaceChange={handleWorkspaceChange}
            onWorkspaceBlur={handleWorkspaceBlur}
            onStart={() => void start()}
            workspaceDropActive={taskDropActive}
            workspaceDropHandlers={footDropHandlers}
          />
        ) : (
          <>
            <header className="task-head task-head-slim">
              <div className="task-head-main">
                <span className={`task-status task-status-${state?.status ?? 'idle'}`}>
                  <i className="task-dot" aria-hidden="true" />
                  <span>
                    {state?.status === 'waiting' && state.question
                      ? '等你提交'
                      : STATUS_TEXT[state?.status ?? 'idle']}
                  </span>
                </span>
                {state && state.id && state.status !== 'idle' ? (
                  <TaskModeSelector mode={state.mode} onChange={(mode) => void changeMode(mode)} compact />
                ) : null}
                {!showHero && planHidden && planTotal > 0 ? (
                  <button
                    type="button"
                    className="task-head-plan-reopen"
                    title="打开计划卡"
                    aria-label="打开计划卡"
                    onClick={openPlan}
                  >
                    计划 {planDone}/{planTotal}
                  </button>
                ) : null}
              </div>
              <TaskStatusBar
                workspace={state?.workspace ?? ''}
                llmStatus={status.llmStatus}
                refreshingLlm={status.refreshingLlm}
                thinkingOpen={status.thinkingOpen}
                savingThinking={status.savingThinking}
                thinkingNotice={status.thinkingNotice}
                thinkingRef={status.thinkingRef}
                activeModel={status.activeModel}
                modelTitle={status.modelTitle}
                taskId={state?.id ?? ''}
                taskCost={status.taskCost}
                showHistoryButton={oldSegments.length > 0}
                onOpenHistory={openHistoryPanelFromButton}
                projectMemoryCount={projectMemoryCount}
                balanceText={status.balanceText}
                balanceTitle={status.balanceTitle}
                balanceLow={status.balanceLow}
                balanceStale={status.balanceStale}
                compacting={state?.compacting === true}
                canCompact={
                  !viewing &&
                  Boolean(state?.id) &&
                  state?.resumable === true &&
                  state?.status !== 'running' &&
                  state?.status !== 'waiting' &&
                  state?.status !== 'preparing' &&
                  state?.status !== 'queued'
                }
                compactShortReason={compactShortReason}
                contextUsed={contextUsage?.used}
                contextWindow={contextUsage?.window}
                onCompact={(anchor) => void compactContext(anchor)}
                onToggleThinking={status.toggleThinking}
                onChooseThinking={(level) => void status.chooseThinkingLevel(level)}
                onChooseModel={(model) => void status.chooseModel(model)}
                onChooseProfile={(profileId) => void status.chooseProfile(profileId)}
                onRefresh={() => void status.refreshLlmStatus()}
              />
            </header>

            {oldSegments.length > 0 && (!segmentBarHidden || viewing) ? (
              <div className="task-segment-bar" role="tablist" aria-label="对话记录">
                <span className="task-segment-bar-label">对话记录</span>
                {segmentOptions.map((opt) => {
                  const active =
                    viewingSegment === opt.index || (viewingSegment === null && opt.current)
                  return (
                    <button
                      key={opt.index}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`task-segment-tab${active ? ' active' : ''}`}
                      title={
                        opt.current
                          ? '当前对话：可继续对话、继续压缩'
                          : '查看压缩前对话（只读回看）'
                      }
                      onClick={() => void openSegment(opt.index)}
                    >
                      {opt.label}
                    </button>
                  )
                })}
                {segmentLoading ? <span className="task-segment-note">读取中…</span> : null}
                {segmentError ? (
                  <span className="task-segment-note task-segment-error">{segmentError}</span>
                ) : null}
                {viewing ? null : (
                  <button
                    type="button"
                    className="task-segment-close"
                    title="关闭对话记录（点顶部「对话记录」可再次查看）"
                    aria-label="关闭对话记录"
                    onClick={hideSegmentBar}
                  >
                    ×
                  </button>
                )}
              </div>
            ) : null}

            {viewing && state && viewState && roundData.totalCount > 0 ? (
              <TaskContextBar
                variant="task"
                taskActive
                title={state.task}
                status="done"
                counts={handledAllChanges ? (handledSummary?.counts ?? taskCounts) : taskCounts}
                changeLabel="压缩前改动"
                totalCount={roundData.totalCount}
                outsideCount={handledAllChanges ? (handledSummary?.outside ?? 0) : pendingOutsideCount}
                handled={handledAllChanges}
                onShowFiles={() => {
                  if (!state.workspace) {
                    onShowFiles?.(undefined)
                    return
                  }
                  // 旧对话只读：看该对话全部轮次累计改动（文件页切到压缩前对话；2026-12-30）
                  onShowFiles?.({
                    all: true,
                    segment: viewingSegment ?? undefined,
                    workspace: state.workspace
                  })
                }}
              />
            ) : null}

            {showContextBanner && state && !viewing ? (
              <TaskContextBar
                variant="task"
                taskActive
                title={state.task}
                status={state.status}
                counts={handledSummary?.counts ?? taskCounts}
                changeLabel="本轮次改动"
                totalCount={roundData.totalCount}
                outsideCount={handledAllChanges ? (handledSummary?.outside ?? 0) : pendingOutsideCount}
                handled={handledAllChanges}
                onUnack={handledAllChanges ? () => void handleUnackChanges() : undefined}
                onAck={
                  roundData.current
                    ? () => {
                        const target = roundData.current
                        if (!state.id || !target) return
                        void agentBridge()?.ackChanges?.({ id: state.id, round: target.round })
                      }
                    : undefined
                }
                ackEntries={ackTipEntries}
                ackTipTitle={
                  ackTipEntries.length > 0 ? `本轮次改动来自 ${ackTipEntries.length} 轮` : undefined
                }
                ackTipExtra="点击后：从当前改动统计中隐藏（数据保留，可在轮次里回看）"
                onLocateAckRound={locateRound}
                onShowFiles={() => {
                  if (!state.workspace) {
                    onShowFiles?.(undefined)
                    return
                  }
                  // 已全部处理：看全部轮次累计改动；否则看本轮次（未处理轮次合并）改动
                  onShowFiles?.(
                    handledAllChanges
                      ? { all: true, workspace: state.workspace }
                      : { pending: true, workspace: state.workspace }
                  )
                }}
                onClose={() => {
                  if (state.id) setDismissedBanner({ taskId: state.id, sig: changeSignature })
                }}
              />
            ) : null}

            <div
              className="task-scroll pui-scroll"
              ref={scrollRef}
              onScroll={handleScroll}
              onMouseOver={handleFlowHover}
              onMouseOut={handleFlowOut}
              onMouseLeave={clearHoverCard}
              onClick={handleFlowClick}
            >
              <AgentFlow
                key={`seg-${viewingSegment ?? `cur-${currentSegmentIndex}`}`}
                task={viewState?.task}
                workspace={state?.workspace}
                attachments={viewState?.attachments}
                flow={flow}
                todos={viewState?.todos ?? []}
                now={now}
                expanded={expanded}
                copiedId={copiedId}
                summary={viewState?.summary}
                startedAt={viewState?.startedAt}
                endedAt={viewState?.endedAt}
                error={viewState?.error}
                approval={viewState?.approval}
                remaining={viewing ? 0 : remaining}
                question={viewState?.question}
                status={viewState?.status}
                mode={viewState?.mode}
                canExecutePlan={!viewing && Boolean(state?.resumable)}
                showCost={status.llmStatus?.showCost === true}
                flashId={flashId}
                onAnswer={(id, answer) => void answerQuestion(id, answer)}
                onExecutePlan={(mode) => void executePlan(mode)}
                onContinueAsk={handleContinueAsk}
                onLinkClick={onLinkClick}
                onToggle={toggleExpanded}
                onCopy={handleCopyStep}
                onTrace={(turn) => void openTrace(turn, viewingSegment ?? currentSegmentIndex)}
                onCommandMenu={(command, x, y) =>
                  setMenu({ kind: 'command', text: command, x, y })
                }
                onApprove={approve}
                onOpenFile={
                  onOpenFile
                    ? (path) =>
                        onOpenFile(path, state?.workspace ?? '', viewingSegment ?? undefined)
                    : undefined
                }
                onRetractFollowUp={
                  viewing ? undefined : (step) => void handleRetractFollowUp(step)
                }
                focusFullTick={focusFullTick}
              />
              {state?.compacting === true ? (
                <CompactProgressCard startedAt={state.compactStartedAt} now={now} />
              ) : null}
            </div>

            {viewing ? (
              <div className="task-segment-readonly">
                <button
                  ref={readonlyHistoryBtnRef}
                  type="button"
                  className="task-segment-history-btn"
                  title="历史记录：查看压缩前对话的已发送轮次并定位"
                  aria-label="历史记录"
                  aria-expanded={segmentPanel !== null}
                  onClick={(event) => toggleReadonlyHistoryPanel(event.currentTarget)}
                >
                  <HistoryIcon />
                </button>
                <span className="task-segment-readonly-label">
                  正在查看压缩前对话（只读回看）
                </span>
                <button
                  type="button"
                  className="task-segment-back"
                  onClick={() => {
                    void openSegment(currentSegmentIndex)
                    setSegmentPanel(null)
                  }}
                >
                  回到当前对话
                </button>
              </div>
            ) : (
            <ComposerBar
              value={reply}
              busy={busy}
              resumable={state?.resumable}
              status={state?.status}
              runningStep={runningInView ? null : runningStep}
              now={now}
              attachments={attachments}
              previews={previews}
              notice={fileNotice}
              error={error}
              focusTick={composerFocusTick}
              compacting={state?.compacting === true}
              taskId={state?.id ?? ''}
              history={history}
              segmentIndex={currentSegmentIndex}
              segmentOptions={segmentOptions}
              loadSegmentHistory={loadSegmentHistory}
              onLocateHistory={handleLocateHistory}
              onValueChange={setReply}
              onDrop={handleDropFiles}
              onRemoveAttachment={removeAttachment}
              onPaste={handlePasteFiles}
              onPasteFiles={addFileObjects}
              onPickFiles={pickFiles}
              onLocateStep={(step) =>
                locateHistoryItem({ id: step.id, text: step.title, at: step.startedAt })
              }
              showJump={showJump}
              onJumpToBottom={jumpToBottom}
              onSend={send}
              onStop={stopTask}
            />
            )}
          </>
        )}

        {!showHero && !viewing && planTotal > 0 && !planHidden ? (
          <TaskPlanCard
            items={state?.todos ?? []}
            active={busy}
            elapsedText={state?.startedAt ? formatTaskElapsed(activeElapsedMs) : ''}
            onClose={closePlan}
          />
        ) : null}

        <HoverCard card={hoverCard} />
        {linkHover.preview !== null ? (
          <LinkPreviewCard
            key={linkHover.preview.url}
            preview={linkHover.preview}
            onMeasure={linkHover.onMeasure}
          />
        ) : null}
      </div>

      {menu ? (
        <TaskContextMenu
          menu={menu}
          onClose={closeTaskMenu}
          onDeleteTask={() => undefined}
        />
      ) : null}

      {traceView ? (
        <TraceDrawer
          key={`${traceView.taskId}-${traceView.turn}-${traceView.segment}`}
          taskId={traceView.taskId}
          records={traceView.records}
          targetTurn={traceView.turn}
          segments={oldSegments}
          currentSegment={currentSegmentIndex}
          initialSegment={traceView.segment}
          onClose={() => setTraceView(null)}
        />
      ) : null}

      {segmentPanel && state ? (
        <TaskHistoryPanel
          mode={segmentPanel.mode}
          anchorRect={segmentPanel.rect}
          items={history}
          segmentOptions={segmentOptions}
          selectedSegment={viewingSegment ?? currentSegmentIndex}
          onSelectSegment={(index) => void openSegment(index)}
          loading={segmentLoading}
          onLocate={handlePanelLocate}
          onClose={() => setSegmentPanel(null)}
        />
      ) : null}
    </div>
  )
}
