/**
 * 文件标签的数据源（2026-12-27）：
 *  - 订阅主进程 agent 当前任务状态（选中任务 → 用它的 workspace 与步骤改动）；
 *  - 没有选中任务（状态 idle）时退回默认工作区，只做普通文件浏览；
 *  - 按当前目录调主进程 agent:list-dir（只读、限制在工作区内），支持刷新与失效重试。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentState,
  AgentTaskSegmentSummary,
  WorkspaceDirEntry,
  WorkspaceDirListing
} from '../../../../electron/ipc/channels'
import { agentBridge } from '../../task/agent-bridge'
import { errorText } from '../../task/error-text'
import {
  collectFileChangeRounds,
  mergeRoundChanges,
  type FileChangeMap,
  type FileChangeRound
} from '../lib/file-changes'

export interface WorkspaceFilesState {
  /** 当前选中的任务 id（没有任务时为空串） */
  activeTaskId: string
  /** 当前是否有选中的任务（false = 默认工作区普通浏览，不显示改动角标） */
  taskActive: boolean
  /** 当前任务文字 / 状态（文件页上下文条显示用；无任务时为空串 / 'idle'；2026-12-27） */
  taskTitle: string
  taskStatus: AgentState['status']
  /** 任务/默认工作区（固定基准：改动统计、返回工作区用） */
  workspace: string
  /** 当前浏览根：默认 = workspace；浏览工作区外目录时为该外部目录（2026-12-31） */
  root: string
  /** 工作区地址解析中 / 解析失败原因 */
  workspaceLoading: boolean
  workspaceError: string | null
  /** 当前浏览目录（相对工作区；根目录为 ''） */
  rel: string
  setRel: (rel: string) => void
  entries: WorkspaceDirEntry[]
  listingLoading: boolean
  listingError: string | null
  truncated: boolean
  refresh: () => void
  /** 本任务改动汇总（path → 状态/行数/步骤；全部轮次合并） */
  changes: FileChangeMap
  /** 按用户轮次分组的改动（含每轮用户输入摘要与时间；2026-12-29） */
  rounds: FileChangeRound[]
  /** 已处理到第几轮（用户轮次 1 起；0 = 未处理；2026-12-29） */
  ackedRound: number
  /** 每次「标记本轮已处理」的批次记录（按点击顺序；旧数据为空，按 ackedRound 兜底；2026-12-29） */
  ackedBatches: { toRound: number; at: number }[]
  /** 当前压缩段号（2026-12-30；文件页按对话记录切换用） */
  segmentIndex: number
  /** 已归档旧段摘要（当前对话之前的对话记录；2026-12-30） */
  segments: AgentTaskSegmentSummary[]
}

/** 订阅主进程当前任务状态（文件标签独立于任务面板挂载，自己订阅一份） */
function useActiveTaskState(): AgentState | null {
  const [state, setState] = useState<AgentState | null>(null)
  useEffect(() => {
    const api = agentBridge()
    if (!api?.getState) return
    let alive = true
    void api
      .getState()
      .then((snapshot) => {
        if (alive) setState(snapshot)
      })
      .catch(() => {
        /* 拿不到状态：按无任务处理 */
      })
    const off = api.onState((snapshot) => setState(snapshot))
    return () => {
      alive = false
      off()
    }
  }, [])
  return state
}

export function useWorkspaceFiles(rootOverride: string | null = null): WorkspaceFilesState {
  const taskState = useActiveTaskState()
  const taskActive = Boolean(taskState && taskState.status !== 'idle' && taskState.workspace)

  // 默认工作区：没有选中任务时使用
  const [defaultWorkspace, setDefaultWorkspace] = useState('')
  const [defaultLoading, setDefaultLoading] = useState(true)
  const [defaultError, setDefaultError] = useState<string | null>(null)
  useEffect(() => {
    const api = agentBridge()
    if (!api?.getDefaultWorkspace) {
      setDefaultLoading(false)
      setDefaultError('文件浏览不可用：请重启应用')
      return
    }
    let alive = true
    void api
      .getDefaultWorkspace()
      .then((path) => {
        if (!alive) return
        setDefaultWorkspace(path)
        setDefaultError(null)
      })
      .catch((err) => {
        if (!alive) return
        setDefaultError(errorText(err))
      })
      .finally(() => {
        if (alive) setDefaultLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  const workspace = taskActive && taskState ? taskState.workspace : defaultWorkspace
  const workspaceLoading = !taskActive && defaultLoading
  const workspaceError = !taskActive && !defaultLoading ? defaultError : null
  // 浏览根：外部目录浏览时用传入的绝对路径覆盖（文件列表/操作都以它为根）
  const root = rootOverride && rootOverride.trim() ? rootOverride : workspace

  const [rel, setRelState] = useState('')
  const [listing, setListing] = useState<WorkspaceDirListing | null>(null)
  const [listingLoading, setListingLoading] = useState(false)
  const [listingError, setListingError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const seqRef = useRef(0)

  // 浏览根变化（切任务或进出工作区外目录）：回到该根目录
  useEffect(() => {
    setRelState('')
    setListing(null)
    setListingError(null)
  }, [root])

  useEffect(() => {
    if (!root) {
      setListing(null)
      setListingLoading(false)
      return
    }
    const api = agentBridge()
    if (!api?.listDir) {
      setListingError('文件浏览不可用：请重启应用')
      return
    }
    const seq = ++seqRef.current
    setListingLoading(true)
    setListingError(null)
    api
      .listDir(root, rel)
      .then((result) => {
        if (seq !== seqRef.current) return
        if (result.ok) {
          setListing(result.listing)
          setListingError(null)
        } else {
          setListing(null)
          setListingError(result.error)
        }
      })
      .catch((err) => {
        if (seq !== seqRef.current) return
        setListing(null)
        setListingError(errorText(err))
      })
      .finally(() => {
        if (seq === seqRef.current) setListingLoading(false)
      })
  }, [root, rel, tick])

  const setRel = useCallback((next: string): void => {
    setRelState(next)
  }, [])

  const refresh = useCallback((): void => {
    setTick((value) => value + 1)
  }, [])

  const rounds = useMemo(
    () => (taskActive && taskState ? collectFileChangeRounds(taskState) : []),
    [taskActive, taskState]
  )
  const ackedRound = taskActive && taskState ? (taskState.ackedRound ?? 0) : 0
  const ackedBatches =
    taskActive && taskState && Array.isArray(taskState.ackedBatches)
      ? taskState.ackedBatches
      : []
  const changes = useMemo(() => mergeRoundChanges(rounds), [rounds])

  return {
    activeTaskId: taskState?.id ?? '',
    taskActive,
    taskTitle: taskActive && taskState ? (taskState.task ?? '') : '',
    taskStatus: taskActive && taskState ? taskState.status : 'idle',
    workspace,
    root,
    workspaceLoading,
    workspaceError,
    rel,
    setRel,
    entries: listing?.entries ?? [],
    listingLoading,
    listingError,
    truncated: Boolean(listing?.truncated),
    refresh,
    changes,
    rounds,
    ackedRound,
    ackedBatches,
    segmentIndex: taskActive && taskState ? (taskState.segmentIndex ?? 1) : 1,
    segments: taskActive && taskState ? (taskState.segments ?? []) : []
  }
}
