/**
 * 工作模式窗口（2026-10-18）：完整对话记录 + 右侧消息导航 + 单轮开关。
 *
 * 数据链路：宠物窗持有唯一 WS；本窗口的发送/历史/打断经主进程中继，
 * 对话镜像由宠物窗回报（见 electron/work + src/modules/work-mode）。
 * 本组件只维护展示状态，不直接连 WS。
 *
 * 体量说明（2026-10-26，按《代码组织规范》审视过）：
 * 已拆出会话管理（sessions/）、消息操作与发送（messages/）、滚动导航（scroll/）、
 * 浏览器标签（browser/）。剩余约 640 行主要是**工作窗生命周期编排**：
 * 镜像事件订阅、后台快照路由、启动握手、持久化——这些 effect 与状态机深度耦合，
 * 拆出去需要把 10+ 个 ref/state 作为参数传入，反而更难追踪；职责仍是单一的
 * 「把主进程事件路由进本地状态机」，故保留并在此说明。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import type {
  AgentTaskDraftPayload,
  WorkBrowserAction,
  WorkBrowserState,
  WorkConversationSummary,
  WorkMirrorEvent
} from '../../electron/ipc/channels'
import { getPetBridge } from '../shared/pet-bridge'
import {
  IconButton,
  WindowFrame,
  WindowResizeHandles,
  WindowTitleBar,
  useFramelessMove,
  useFramelessResize
} from '../shared/ui'
import Composer from './conversation/Composer'
import BrowserBar from './conversation/BrowserBar'
import ConversationSidebar from './conversation/ConversationSidebar'
import MessageContextMenu from './conversation/MessageContextMenu'
import MessageList from './conversation/MessageList'
import WindowTabs from './conversation/WindowTabs'
import { copyTextToClipboard } from './conversation/format'
import MessageNavigator from './conversation/MessageNavigator'
import TaskPanel from './task/TaskPanel'
import FileBrowser from './files/components/FileBrowser'
import { useAgentTaskSummary } from './task/hooks/useAgentTaskSummary'
import { buildChatHistory } from './input/chat-history'
import type { ComposerHistoryItem } from './input/chat-history'
import {
  EMPTY_WORK_STATE,
  navigatorMessages,
  workReducer,
  type WorkMessage,
  type WorkState
} from './state/store'

import { workBridge } from './shared/work-bridge'
import { useWorkScroll } from './conversation/scroll/useWorkScroll'
import { useWorkMessages } from './conversation/messages/useWorkMessages'
import { useWorkConversations } from './conversation/sessions/useWorkConversations'
import { useWorkSend } from './conversation/messages/useWorkSend'
import { useWorkBrowserTabs } from './conversation/browser/useWorkBrowserTabs'




export default function WorkApp(): ReactElement {
  const [state, dispatch] = useReducer(workReducer, EMPTY_WORK_STATE)
  const [search, setSearch] = useState<boolean>(() => {
    try {
      return localStorage.getItem('work-search') !== '0'
    } catch {
      return true
    }
  })

  const historyLoading = useRef(false)

  /** 内置浏览器标签（2026-10-26 抽到 useWorkBrowserTabs） */
  const {
    browser,
    browsing,
    activeTab,
    visibleTabs,
    hiddenTabs,
    tabsMenuOpen,
    setTabsMenuOpen,
    open: browserOpen,
    close: browserClose,
    activate: browserActivate,
    action: browserAction,
    handleContentClick: handleMarkdownClick
  } = useWorkBrowserTabs()
  /** 任务标签是否在前（2026-10-23）：与对话/网页标签互斥；默认打开任务模式（2026-12-28 用户要求） */
  const [taskOpen, setTaskOpen] = useState(true)
  /** 文件标签是否在前（2026-12-27）：工作区只读浏览 + 本任务改动过滤，与对话/任务/网页标签互斥 */
  const [filesOpen, setFilesOpen] = useState(false)
  /** 文件标签左栏点「新任务」：递增通知任务面板切到新任务草稿页（2026-12-27） */
  const [newTaskTick, setNewTaskTick] = useState(0)
  /** 任务/文件联动（2026-12-27）：从文件页「在任务中查看」跳到任务页并定位指定步骤 */
  const [taskStepFocus, setTaskStepFocus] = useState<{
    stepId?: string
    /** 压缩前对话段号（切到旧对话只读视图定位；2026-12-30） */
    segment?: number
    tick: number
  } | null>(null)
  const taskStepTickRef = useRef(0)
  /** 任务/文件联动（2026-12-27）：从任务页「查看文件」跳到文件页并定位该文件/本轮次改动 */
  const [fileFocus, setFileFocus] = useState<{
    rel?: string
    /** 从任务页「查看文件 →」带过来的标记：文件页直接展示本轮次（未处理轮次合并）改动（2026-12-30） */
    pending?: boolean
    /** 从任务页「查看文件 →」带过来的标记：改动已全部处理，展示全部轮次累计改动（2026-12-30） */
    all?: boolean
    /** 压缩前对话段号（文件页切到旧对话只读查看；2026-12-30） */
    segment?: number
    workspace: string
    tick: number
  } | null>(null)
  const fileFocusTickRef = useRef(0)
  /** 拖文件到任务侧栏（2026-12-28）：请求任务面板按该目录切已有任务或新建草稿 */
  const [workspaceRequest, setWorkspaceRequest] = useState<{
    path: string
    files?: string[]
    /** true = 右键「开启新任务」：不切已有任务，直接开全新草稿（2026-12-28） */
    newTask?: boolean
    tick: number
  } | null>(null)
  const workspaceRequestTickRef = useRef(0)
  /** 当前任务摘要（标签角标 + 上下文条；2026-12-27） */
  const agentSummary = useAgentTaskSummary()
  /** 通知点击要聚焦的任务（传给 TaskPanel 选中后清空） */
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null)
  /** 宠物窗带文件的消息（任务草稿）；TaskPanel 处理后清空 */
  const [taskDraft, setTaskDraft] = useState<AgentTaskDraftPayload | null>(null)
  /** 正文缩放（Ctrl+滚轮；只看内容层，标题栏/标签栏不缩放） */
  const [zoom, setZoom] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('pet.work.zoom'))
      return Number.isFinite(saved) && saved >= 0.7 && saved <= 1.6 ? saved : 1
    } catch {
      return 1
    }
  })
  /** 对话列表（左栏）与当前对话 */
  const [conversations, setConversations] = useState<WorkConversationSummary[]>([])
  const [activeConversationId, setActiveConversationId] = useState('')
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set())
  const activeConversationRef = useRef('')
  /** 消息操作与右键菜单（2026-10-26 抽到 useWorkMessages） */
  const {
    copiedId,
    contextMenu,
    setContextMenu,
    copyMessage,
    copySelection,
    deleteMessage,
    openContextMenu
  } = useWorkMessages({ activeConversationRef })
  const stateRef = useRef(state)
  /** 切走时仍在流式的对话快照（后台继续收事件；支持多个对话同时回复） */
  const backgroundStatesRef = useRef<Map<string, WorkState>>(new Map())
  /** 正在回复的对话集合（每会话独立） */
  const [streamingIds, setStreamingIds] = useState<Set<string>>(() => new Set())
  const streamingIdsRef = useRef<Set<string>>(new Set())

  const markStreaming = useCallback((id: string, active: boolean): void => {
    const next = new Set(streamingIdsRef.current)
    if (active) next.add(id)
    else next.delete(id)
    streamingIdsRef.current = next
    setStreamingIds(next)
  }, [])

  useEffect(() => {
    stateRef.current = state
  }, [state])
  /** 窗口最大化状态（2026-10-23：标题栏最大化/复原按钮） */
  const [maximized, setMaximized] = useState(false)
  /** 窗口全屏状态（2026-12-26：F11 沉浸模式，仅任务页隐藏标题栏与任务列表） */
  const [fullscreen, setFullscreen] = useState(false)
  /** 折叠态（最小化 = 屏幕边缘的小角标，2026-10-20）：由主进程通知，点角标展开 */
  const [folded, setFolded] = useState(false)

  // 正文缩放：Ctrl+滚轮（0.7–1.6，步进 0.1），Ctrl+0 复位；持久化到本机
  useEffect(() => {
    const apply = (next: number): void => {
      const clamped = Math.min(1.6, Math.max(0.7, Math.round(next * 10) / 10))
      setZoom(clamped)
      try {
        localStorage.setItem('pet.work.zoom', String(clamped))
      } catch {
        /* 隐私模式：仅本次生效 */
      }
    }
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey) return
      event.preventDefault()
      setZoom((prev) => {
        const next = Math.min(
          1.6,
          Math.max(0.7, Math.round((prev + (event.deltaY < 0 ? 0.1 : -0.1)) * 10) / 10)
        )
        try {
          localStorage.setItem('pet.work.zoom', String(next))
        } catch {
          /* 同上 */
        }
        return next
      })
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.ctrlKey && event.key === '0') {
        event.preventDefault()
        apply(1)
      }
    }
    // passive:false：必须能 preventDefault，避免 Chromium 自己缩放整页
    window.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  // 选中文本 → Ctrl/Cmd+C：无应用菜单时 Chromium 的原生复制可能失效，这里显式写剪贴板。
  // 输入框/可编辑区不接管，保留原生行为。
  useEffect(() => {
    const onCopyKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'c') return
      const target = event.target as HTMLElement | null
      // 输入框：用 selectionStart/End 取选中段（原生快捷键在无菜单窗口里也不稳）
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        const start = target.selectionStart ?? 0
        const end = target.selectionEnd ?? 0
        if (start === end) return
        event.preventDefault()
        void copyTextToClipboard(target.value.slice(start, end))
        return
      }
      if (target?.closest('[contenteditable="true"]')) return
      const selection = window.getSelection()?.toString() ?? ''
      if (!selection) return
      event.preventDefault()
      void copyTextToClipboard(selection)
    }
    window.addEventListener('keydown', onCopyKey)
    return () => window.removeEventListener('keydown', onCopyKey)
  }, [])

  // 通知点击：切到任务标签并聚焦指定任务；宠物窗带文件的消息：切任务标签并交给 TaskPanel
  useEffect(() => {
    let offFocus: (() => void) | undefined
    let offDraft: (() => void) | undefined
    try {
      const agent = getPetBridge().agent
      offFocus = agent.onFocusTask((id) => {
        setFilesOpen(false)
        setTaskOpen(true)
        setFocusTaskId(id)
      })
      offDraft = agent.onTaskDraft?.((draft) => {
        setFilesOpen(false)
        setTaskOpen(true)
        setTaskDraft(draft)
      })
    } catch {
      /* 旧 preload：没有该通道，静默降级 */
    }
    return () => {
      offFocus?.()
      offDraft?.()
    }
  }, [])

  // 最大化状态：挂载时校准 + 订阅主进程变化
  useEffect(() => {
    const bridge = workBridge()
    if (!bridge?.isMaximized) return
    let alive = true
    void bridge.isMaximized().then((value) => {
      if (alive) setMaximized(value)
    })
    const off = bridge.onMaximizedChanged(setMaximized)
    return () => {
      alive = false
      off()
    }
  }, [])

  // 全屏状态：挂载时校准 + 订阅主进程变化（F11 切换，主进程 setFullScreen 后回推）
  useEffect(() => {
    const bridge = workBridge()
    if (!bridge?.isFullscreen) return
    let alive = true
    void bridge.isFullscreen().then((value) => {
      if (alive) setFullscreen(Boolean(value))
    })
    const off = bridge.onFullscreenChanged((value) => setFullscreen(Boolean(value)))
    return () => {
      alive = false
      off()
    }
  }, [])

  // F11：任务页进入/退出全屏；Esc：全屏时退出（有菜单/弹层时不抢 Esc）
  useEffect(() => {
    const onFullscreenKey = (event: KeyboardEvent): void => {
      if (event.key === 'F11') {
        if (!taskOpen) return
        event.preventDefault()
        workBridge()?.fullscreenToggle()
        return
      }
      if (event.key !== 'Escape' || !fullscreen) return
      // 任务执行中 Esc 先强制中断任务（TaskPanel 处理），不退出全屏（2026-12-28）
      if (agentSummary.busy) return
      if (
        document.querySelector(
          '.task-menu, .modal-mask, .task-attach-lightbox, [role="dialog"]'
        )
      ) {
        return
      }
      event.preventDefault()
      workBridge()?.fullscreenToggle()
    }
    window.addEventListener('keydown', onFullscreenKey)
    return () => window.removeEventListener('keydown', onFullscreenKey)
  }, [fullscreen, taskOpen, agentSummary.busy])

  const move = useFramelessMove()
  const resize = useFramelessResize()

  // 折叠态同步（主进程折叠/展开时推送；页面重载后主进程在 ready 时补发一次）
  useEffect(() => {
    const off = workBridge()?.onFolded?.((value) => setFolded(Boolean(value)))
    return () => off?.()
  }, [])

  const userMessages = useMemo(() => navigatorMessages(state.messages), [state.messages])
  const chatHistory = useMemo(() => buildChatHistory(state.messages), [state.messages])
  /** 滚动/测量/导航/历史定位（2026-10-26 抽到 useWorkScroll） */
  const {
    scrollRef,
    messageRefs,
    scrollTop,
    anchors,
    contentHeight,
    viewportHeight,
    flashId,
    handleScroll,
    handleJump,
    locateHistoryItem,
    stickToBottom
  } = useWorkScroll({ messages: state.messages, userMessages })

  /** 会话管理：拉历史/列表、切换/新建/改名/删除（2026-10-26 抽到 useWorkConversations） */
  const {
    requestHistory,
    requestConversations,
    refreshConversations,
    activateConversation,
    stashActiveState,
    switchConversation,
    newConversation,
    renameConversation,
    deleteConversation,
    deleteConversations
  } = useWorkConversations({
    dispatch,
    stateRef,
    backgroundStatesRef,
    activeConversationRef,
    historyLoading,
    conversations,
    setConversations,
    setActiveConversationId,
    setUnreadIds,
    stickToBottom
  })

  /** 发送与打断（2026-10-26 抽到 useWorkSend） */
  const { handleSend, handleInterrupt } = useWorkSend({
    search,
    streamingIdsRef,
    activeConversationRef,
    dispatch,
    stickToBottom
  })
  const previews = useMemo(() => {
    const map: Record<string, string> = {}
    for (const item of userMessages) {
      // 悬浮预览尽量展示完整问题（过长时截断，避免 tooltip 撑满窗口）
      map[item.id] = item.text.replace(/\s+/g, ' ').slice(0, 200)
    }
    return map
  }, [userMessages])
  const streaming = state.streamingId !== null
  const activeConversation = conversations.find((item) => item.id === activeConversationId)
  const draftConversation = activeConversation === undefined

  /** 切回任务标签（可选：定位到指定步骤）——任务/文件联动；2026-12-27 */
  const openTaskTab = useCallback(
    (stepId?: string, segment?: number): void => {
      browserActivate(null)
      setFilesOpen(false)
      setTaskOpen(true)
      setTabsMenuOpen(false)
      setFileFocus(null)
      if (stepId || typeof segment === 'number') {
        taskStepTickRef.current += 1
        setTaskStepFocus({
          ...(stepId ? { stepId } : {}),
          ...(typeof segment === 'number' ? { segment } : {}),
          tick: taskStepTickRef.current
        })
      } else {
        setTaskStepFocus(null)
      }
    },
    [browserActivate]
  )

  /** 切到文件标签（可选：定位到某个改动文件 / 展示本轮次或全部改动）——任务/文件联动；2026-12-27/30 */
  const openFilesTab = useCallback(
    (target?: {
      path?: string
      pending?: boolean
      all?: boolean
      segment?: number
      workspace?: string
    }): void => {
      browserActivate(null)
      setTaskOpen(false)
      setFilesOpen(true)
      setTabsMenuOpen(false)
      setTaskStepFocus(null)
      if (target && target.workspace) {
        fileFocusTickRef.current += 1
        setFileFocus({
          ...(target.path ? { rel: target.path } : {}),
          ...(target.pending ? { pending: true } : {}),
          ...(target.all ? { all: true } : {}),
          ...(typeof target.segment === 'number' ? { segment: target.segment } : {}),
          workspace: target.workspace,
          tick: fileFocusTickRef.current
        })
      } else {
        setFileFocus(null)
      }
    },
    [browserActivate]
  )

  /** 拖文件到任务侧栏（2026-12-28）：切到任务标签并把该目录交给任务面板处理 */
  const openWorkspaceAsTask = useCallback(
    (path: string, files: string[] = []): void => {
      openTaskTab()
      workspaceRequestTickRef.current += 1
      setWorkspaceRequest({
        path,
        ...(files.length > 0 ? { files } : {}),
        tick: workspaceRequestTickRef.current
      })
    },
    [openTaskTab]
  )

  /** 右键任务「开启新任务」（2026-12-28）：切到任务标签并开全新草稿，工作区 = 该任务文件夹 */
  const openNewTaskWithWorkspace = useCallback(
    (workspace: string): void => {
      if (!workspace.trim()) return
      openTaskTab()
      workspaceRequestTickRef.current += 1
      setWorkspaceRequest({
        path: workspace,
        newTask: true,
        tick: workspaceRequestTickRef.current
      })
    },
    [openTaskTab]
  )

  // 订阅镜像 + 就绪握手 + 首次历史回填
  useEffect(() => {
    const api = workBridge()
    if (!api) return
    const offEvent = api.onEvent((event: WorkMirrorEvent) => {
      const target = event.sessionId ?? activeConversationRef.current
      if (event.kind === 'reply_start') markStreaming(target, true)
      if (event.kind === 'reply_end' || (event.kind === 'state' && event.state === 'idle')) {
        markStreaming(target, false)
      }
      if (target !== activeConversationRef.current) {
        // 后台对话：写进独立快照，完成时标未读；不影响当前窗口
        const previous =
          backgroundStatesRef.current.get(target) ?? EMPTY_WORK_STATE
        backgroundStatesRef.current.set(
          target,
          workReducer(previous, { type: 'mirror', event })
        )
        if (event.kind === 'reply_end') {
          setUnreadIds((prev) => new Set(prev).add(target))
          void refreshConversations()
        }
        return
      }
      // 历史回填期间丢弃实时事件：宠物窗已把它们放进 bufferedEvents/live 快照
      if (historyLoading.current) return
      dispatch({ type: 'mirror', event })
      if (event.kind === 'reply_end' || event.kind === 'message_saved') {
        void refreshConversations()
      }
    })
    const offPetReady = api.onPetReady(() => {
      dispatch({ type: 'reset' })
      void refreshConversations().then(() => requestHistory(activeConversationRef.current))
    })
    api.ready()

    const boot = async (): Promise<void> => {
      const items = await requestConversations()
      if (items !== null) setConversations(items)
      let saved: string | null = null
      try {
        saved = localStorage.getItem('pet.work.conversation')
      } catch {
        saved = null
      }
      const inList = saved !== null && (items?.some((item) => item.id === saved) ?? false)
      // 进入会话默认打开「最近会话」（2026-12-25）：排除宠物会话后取 updatedAt 最新的一条；
      // 没有普通会话时依次回退上次会话 / 宠物会话 / 新建草稿（宠物会话不再抢默认入口）。
      const latest = (items ?? [])
        .filter((item) => item.kind !== 'pet')
        .reduce<WorkConversationSummary | null>((best, item) => {
          if (best === null) return item
          return (item.updatedAt || item.createdAt) > (best.updatedAt || best.createdAt)
            ? item
            : best
        }, null)
      const petSession = items?.find((item) => item.kind === 'pet')
      const id =
        latest?.id ??
        (inList ? (saved as string) : null) ??
        petSession?.id ??
        (items === null ? saved : null) ??
        globalThis.crypto?.randomUUID?.() ??
        `c_${Date.now().toString(36)}`
      activateConversation(id)
      dispatch({ type: 'reset' })
      await requestHistory(id)
    }
    void boot()

    return () => {
      offEvent()
      offPetReady()
    }
  }, [
    activateConversation,
    markStreaming,
    refreshConversations,
    requestConversations,
    requestHistory
  ])

  // 提示自动消失（错误保留到用户关闭/下一次提示，避免一闪而过看不到原因）
  useEffect(() => {
    if (state.notice === null || state.notice.kind === 'error') return
    const timer = window.setTimeout(() => dispatch({ type: 'clear-notice' }), 6000)
    return () => window.clearTimeout(timer)
  }, [state.notice])

  // 开关持久化
  useEffect(() => {
    try {
      localStorage.setItem('work-search', search ? '1' : '0')
    } catch {
      /* 存储不可用：仅本次生效 */
    }
  }, [search])


  const setMessageRef = useCallback(
    (id: string) =>
      (node: HTMLDivElement | null): void => {
        if (node === null) messageRefs.current.delete(id)
        else messageRefs.current.set(id, node)
      },
    []
  )

  /** 任务页全屏沉浸模式：隐藏工作窗标题栏 + 左侧任务列表，只留状态条/消息流/输入条 */
  const immersive = fullscreen && taskOpen

  // 折叠态：只画右缘小角标（窗口已被主进程缩成 24×140），点击恢复原窗口
  if (folded) {
    const unfold = (): void => {
      workBridge()?.unfold?.()
    }
    return (
      <WindowFrame variant="plain" className="work-root work-root-folded">
        <div
          className="work-badge"
          role="button"
          tabIndex={0}
          title="展开工作模式"
          onClick={unfold}
          onKeyDown={(e) => {
            if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault()
              unfold()
            }
          }}
        >
          <ChatIcon />
        </div>
      </WindowFrame>
    )
  }

  return (
    <WindowFrame variant="solid" className={`work-root${immersive ? ' work-root-immersive' : ''}`}>
      {immersive ? null : (
        <>
          <WindowResizeHandles onResizeStart={resize.onResizeStart} />
          <WindowTitleBar
        title="工作模式"
        subtitle={streaming && !browsing ? '回复中…' : undefined}
        dragHandlers={{ onPointerDown: move.onPointerDown }}
        actions={
          <>
            <IconButton label="最小化" onClick={() => workBridge()?.minimize()}>
              –
            </IconButton>
            <IconButton
              label={maximized ? '复原' : '最大化'}
              onClick={() => workBridge()?.maximizeToggle()}
            >
              {maximized ? '❐' : '□'}
            </IconButton>
            <IconButton label="关闭" onClick={() => workBridge()?.hide()}>
              ×
            </IconButton>
          </>
        }
      >
        <WindowTabs
          visibleTabs={visibleTabs}
          hiddenTabs={hiddenTabs}
          activeId={browser.activeId}
          browsing={browsing}
          taskOpen={taskOpen}
          filesOpen={filesOpen}
          taskTitle={agentSummary.title}
          taskChanges={agentSummary.counts.total}
          taskBusy={agentSummary.busy}
          taskWaiting={agentSummary.waiting}
          menuOpen={tabsMenuOpen}
          onToggleMenu={() => setTabsMenuOpen((open) => !open)}
          onChat={() => {
            setTaskOpen(false)
            setFilesOpen(false)
            setTaskStepFocus(null)
            setFileFocus(null)
            browserActivate(null)
          }}
          onTask={() => openTaskTab()}
          onFiles={() => openFilesTab()}
          onActivate={(id) => {
            setTaskOpen(false)
            setFilesOpen(false)
            setTaskStepFocus(null)
            setFileFocus(null)
            browserActivate(id)
            setTabsMenuOpen(false)
          }}
          onClose={browserClose}
          />
          </WindowTitleBar>
        </>
      )}

      {browsing ? (
        <BrowserBar
          tab={activeTab}
          canGoBack={browser.canGoBack}
          canGoForward={browser.canGoForward}
          onAction={browserAction}
        />
      ) : null}

      {taskOpen || filesOpen ? (
        <div
          className={`work-task-layer${browsing || filesOpen ? ' work-chat-hidden' : ''}`}
          style={{ zoom }}
        >
          <TaskPanel
            focusTaskId={focusTaskId}
            onFocusHandled={() => setFocusTaskId(null)}
            onLinkClick={handleMarkdownClick}
            draft={taskDraft}
            onDraftHandled={() => setTaskDraft(null)}
            immersive={immersive}
            hidden={filesOpen}
            newTaskTick={newTaskTick}
            onShowFiles={(target) => openFilesTab(target)}
            onOpenFile={(path, ws, segment) =>
              openFilesTab({
                path,
                workspace: ws,
                ...(typeof segment === 'number' ? { segment } : {})
              })
            }
            focusStep={taskStepFocus}
            workspaceRequest={workspaceRequest}
          />
        </div>
      ) : null}

      {filesOpen ? (
        <div
          className={`work-files-layer${browsing ? ' work-chat-hidden' : ''}`}
          style={{ zoom }}
        >
          <FileBrowser
            onNewTask={() => {
              setFilesOpen(false)
              setTaskOpen(true)
              setNewTaskTick((value) => value + 1)
            }}
            focusFile={fileFocus}
            onFocusFileHandled={(tick) =>
              setFileFocus((current) => (current && current.tick === tick ? null : current))
            }
            onShowTask={(segment) => openTaskTab(undefined, segment)}
            onShowTaskAtStep={(stepId, segment) => openTaskTab(stepId, segment)}
            onUseWorkspace={openWorkspaceAsTask}
            onNewTaskWithWorkspace={openNewTaskWithWorkspace}
          />
        </div>
      ) : null}

      <div
        className={`work-chat-layer${browsing || taskOpen || filesOpen ? ' work-chat-hidden' : ''}`}
        style={{ zoom }}
      >
        <div className="task-layout">
          <ConversationSidebar
            items={conversations}
            activeId={activeConversationId}
            draft={draftConversation}
            unread={unreadIds}
            streaming={streamingIds}
            onNew={newConversation}
            onSelect={(id) => void switchConversation(id)}
            onRename={(id, title) => void renameConversation(id, title)}
            onDelete={(id, anchor) => void deleteConversation(id, anchor)}
            onDeleteMany={(ids, anchor) => void deleteConversations(ids, anchor)}
          />
          <div className="conv-main">
            <div className="work-body">
              <div className="work-scroll pui-scroll" ref={scrollRef} onScroll={handleScroll}>
                <MessageList
                  messages={state.messages}
                  flashId={flashId}
                  copiedId={copiedId}
                  setMessageRef={setMessageRef}
                  onCopy={copyMessage}
                  onDelete={deleteMessage}
                  onContextMenu={openContextMenu}
                  onLinkClick={handleMarkdownClick}
                />
              </div>
              <MessageNavigator
                anchors={anchors}
                contentHeight={contentHeight}
                viewportHeight={viewportHeight}
                scrollTop={scrollTop}
                previews={previews}
                onJump={handleJump}
                visible={anchors.length >= 1}
              />
            </div>

            <Composer
              streaming={streaming}
              search={search}
              onSearchChange={setSearch}
              onSend={handleSend}
              onStop={handleInterrupt}
              notice={state.notice}
              onDismissNotice={() => dispatch({ type: 'clear-notice' })}
              history={chatHistory}
              scopeKey={`${activeConversationId ?? 'draft'}:${taskOpen ? 'task' : 'chat'}`}
              onLocateHistory={locateHistoryItem}
            />
          </div>
        </div>
      </div>

      <MessageContextMenu
        menu={browsing || filesOpen ? null : contextMenu}
        message={state.messages.find((item) => item.id === contextMenu?.messageId)}
        onCopy={(message) => {
          void copyMessage(message)
          setContextMenu(null)
        }}
        onCopySelection={(message, selection) => {
          void copySelection(message, selection)
          setContextMenu(null)
        }}
        onDelete={(message) => {
          deleteMessage(message)
          setContextMenu(null)
        }}
      />

    </WindowFrame>
  )
}

/** 折叠角标图标：对话气泡（线稿；颜色随 currentColor = 角标前景色） */
function ChatIcon(): JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-4.2-.9L3 20.5l1.4-4.2A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z" />
      <path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01" />
    </svg>
  )
}
