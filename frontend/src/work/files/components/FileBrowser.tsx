/**
 * 工作窗「文件」标签（2026-12-27）：左侧会话区 + 右侧工作区只读文件浏览（列表 / 树 / 浏览网格）。
 *
 *  - 顶部工具条（2026-12-27 改版，对齐 svn-git 布局）：变更筛选组（修改/新增/删除/全部）+ 视图切换组
 *    + 右侧「搜索文件…」输入框、刷新、打开文件夹；下方一行下划线路径链接；
 *  - 文件搜索：主进程按文件名递归搜索工作区（只搜文件、跳过隐藏/依赖目录，最多 200 条）；
 *  - 改动过滤：按本任务工具改动（edit_file / write_file / delete_path）汇总 A/M/D 角标；
 *  - 点选文件 → 底部展开改动详情（顶部可上下拖动调高，高度记 localStorage，双击恢复默认）；
 *  - 左侧会话区复用 TaskSidebar：点会话切到对应任务 → 文件视图跟到该任务的工作区文件夹。
 */
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react'
import type {
  AgentTaskSegment,
  VcsEntry,
  VcsType,
  WorkspaceConflictMode,
  WorkspaceContentHit,
  WorkspaceLineMatch,
  WorkspaceSearchItem
} from '../../../../electron/ipc/channels'
import { filesBridge } from '../../../modules/chat/file-support'
import {
  IconClean,
  IconDiff,
  IconEye,
  IconEyeClosed,
  IconFolder,
  IconGrid,
  IconHome,
  IconList,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTree
} from '../../../shared/icons/index'
import { getPetBridge } from '../../../shared/pet-bridge'
import { showConfirm } from '../../../shared/ui'
import { copyText } from '../../shared/clipboard'
import { agentBridge } from '../../task/agent-bridge'
import { errorText } from '../../task/error-text'
import TaskSidebar from '../../task/list/TaskSidebar'
import FileDetail from './FileDetail'
import FileMenu, {
  loadFileClipboard,
  saveFileClipboard,
  type FileClipItem,
  type FileMenuState
} from './FileMenu'
import { ConflictDialog, FileNameDialog } from './FileDialogs'
import {
  ChangeTree,
  DirTree,
  FileGrid,
  FileList,
  ItemTree,
  type FileViewHandlers
} from './FileViews'
import FilePreview from '../preview/FilePreview'
import { ContentHitsView } from './SearchViews'
import TaskContextBar from '../../shared/TaskContextBar'
import RoundInputTip from '../../shared/RoundInputTip'
import {
  ackBatchGroups,
  buildChangeTree,
  collectFileChangeRounds,
  fileChangeCounts,
  isOutsideWorkspace,
  listChangedFiles,
  mergeRoundChanges,
  normalizeChangePath,
  pendingChanges,
  pendingRounds,
  roundText,
  toAbsPath,
  vcsCodeToStatus,
  type FileChangeEntry,
  type FileChangeMap,
  type FileChangeStatus
} from '../lib/file-changes'
import {
  buildCrumbs,
  buildItemTree,
  itemsFromChanges,
  itemsFromEntries,
  itemsFromSearch,
  parentRel,
  type FileItem
} from '../lib/file-item'
import {
  LINE_INPUT_HINT,
  SEARCH_MODES,
  lineConditionText,
  parseLineCondition,
  sanitizeLineQuery,
  searchModeLabel,
  searchModePlaceholder,
  type FileSearchMode
} from '../lib/search-utils'
import { buildVcsBadgeIndex, vcsCodesForItem, vcsCountForItem } from '../lib/vcs-badges'
import { nextLocateIndex, vcsLocateCandidates } from '../lib/vcs-locate'
import { useDirSizes } from '../hooks/useDirSizes'
import { formatSegmentTime } from '../../shared/time'
import { useWorkspaceFiles } from '../hooks/useWorkspaceFiles'
import '../../styles/work-files.css'

type ViewMode = 'list' | 'tree' | 'grid'

const VIEW_KEY = 'pet.work.files.view'
const DETAIL_HEIGHT_KEY = 'pet.work.files.detailHeight'
const SEARCH_MODE_KEY = 'pet.work.files.searchMode'
const SHOW_HIDDEN_KEY = 'pet.work.files.showHidden'
/** 改动详情框最小高度（px） */
const DETAIL_MIN_HEIGHT = 110
/** 改动详情框最多占文件区的比例 */
const DETAIL_MAX_RATIO = 0.6
/** 搜索输入防抖（ms） */
const SEARCH_DEBOUNCE_MS = 220
/** 行数扫描防抖（ms，扫描比文件名搜索重一些） */
/** 行数模式：输入有效条件但未回车时的提示（2026-12-31 对齐 svn-git：回车才扫描） */
const LINE_ENTER_HINT = '按回车搜索：只显示满足行数条件的文件（如 1000 → ≥1000 行；不输符号表示 ≥，可用 > 或 <）'

function loadSearchMode(): FileSearchMode {
  try {
    const saved = localStorage.getItem(SEARCH_MODE_KEY)
    if (saved === 'file' || saved === 'content' || saved === 'line') return saved
  } catch {
    /* 忽略存储异常 */
  }
  return 'file'
}

function loadShowHidden(): boolean {
  try {
    return localStorage.getItem(SHOW_HIDDEN_KEY) === '1'
  } catch {
    return false
  }
}

const FILTER_DEFS: { key: 'modified' | 'created' | 'deleted' | 'all'; label: string }[] = [
  { key: 'modified', label: '修改' },
  { key: 'created', label: '新增' },
  { key: 'deleted', label: '删除' },
  { key: 'all', label: '全部' }
]

const VIEW_DEFS: { key: ViewMode; label: string }[] = [
  { key: 'list', label: '列表' },
  { key: 'tree', label: '树' },
  { key: 'grid', label: '浏览' }
]

/** 空改动表（无选中轮次时复用；避免每次新建 Map 触发依赖变化） */
const EMPTY_CHANGES: FileChangeMap = new Map()

/** 批次时间（HH:mm） */
function formatBatchTime(ms: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 是否为绝对路径文本（/... 或 C:\ / C:/；2026-12-31 工作区外浏览） */
function isAbsolutePathText(raw: string): boolean {
  const text = raw.trim()
  return text.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(text)
}

/** 绝对路径归一化：统一 /、折叠 . / .. / 多余斜杠；非绝对或 UNC 返回 null */
function normalizeAbsPath(raw: string): string | null {
  const text = raw.trim().replace(/\\/g, '/')
  if (!text) return null
  if (text.startsWith('//')) return null
  const drive = /^[a-zA-Z]:/.test(text) ? text.slice(0, 2) : ''
  if (!drive && !text.startsWith('/')) return null
  const rest = drive ? text.slice(2) : text
  const parts: string[] = []
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  if (drive) return parts.length > 0 ? `${drive}/${parts.join('/')}` : `${drive}/`
  return `/${parts.join('/')}`
}

function isDiskRootPath(abs: string): boolean {
  return abs === '/' || /^[a-zA-Z]:\/$/.test(abs)
}

/** child 是否在 parent 之内（含相等）；两边均为归一化绝对路径 */
function isPathInside(parentAbs: string, childAbs: string): boolean {
  if (parentAbs === childAbs) return true
  if (parentAbs === '/') return childAbs.startsWith('/')
  const prefix = parentAbs.endsWith('/') ? parentAbs : `${parentAbs}/`
  return childAbs.startsWith(prefix)
}

function joinAbsPath(rootAbs: string, rel: string): string {
  if (!rel) return rootAbs
  return rootAbs.endsWith('/') ? `${rootAbs}${rel}` : `${rootAbs}/${rel}`
}

/** parent 之内的相对路径（不在其内返回 ''） */
function relativeInside(parentAbs: string, childAbs: string): string {
  if (parentAbs === childAbs) return ''
  const prefix = parentAbs.endsWith('/') ? parentAbs : `${parentAbs}/`
  return childAbs.startsWith(prefix) ? childAbs.slice(prefix.length) : ''
}

function dirnameAbs(abs: string): string {
  const index = abs.lastIndexOf('/')
  if (index < 0) return abs
  if (index === 0) return '/'
  if (/^[a-zA-Z]:$/.test(abs.slice(0, index))) return `${abs.slice(0, index)}/`
  return abs.slice(0, index)
}

function basenameAbs(abs: string): string {
  const index = abs.lastIndexOf('/')
  return index >= 0 ? abs.slice(index + 1) : abs
}

/** 批次轮次范围文字：单个轮次显示「第 1 轮」，多轮显示「第 2–4 轮」 */
function batchRangeText(fromRound: number, toRound: number): string {
  return fromRound === toRound ? `第 ${fromRound} 轮` : `第 ${fromRound}–${toRound} 轮`
}

function loadView(): ViewMode {
  try {
    const saved = localStorage.getItem(VIEW_KEY)
    if (saved === 'list' || saved === 'tree' || saved === 'grid') return saved
  } catch {
    /* 忽略存储异常 */
  }
  return 'grid'
}

function loadDetailHeight(): number | null {
  try {
    const raw = Number(localStorage.getItem(DETAIL_HEIGHT_KEY))
    if (Number.isFinite(raw) && raw >= DETAIL_MIN_HEIGHT && raw <= 1600) return Math.round(raw)
  } catch {
    /* 忽略存储异常 */
  }
  return null
}

function saveDetailHeight(value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(DETAIL_HEIGHT_KEY)
    else localStorage.setItem(DETAIL_HEIGHT_KEY, String(value))
  } catch {
    /* 忽略存储异常 */
  }
}

export default function FileBrowser({
  onNewTask,
  onShowTask,
  onShowTaskAtStep,
  focusFile = null,
  onFocusFileHandled,
  onUseWorkspace,
  onNewTaskWithWorkspace
}: {
  /** 左栏点「新任务」：切回任务标签的新任务草稿页 */
  onNewTask?: () => void
  /** 任务/文件联动：上下文条「在任务中查看 →」切回任务标签（2026-12-27；旧对话带 segment） */
  onShowTask?: (segment?: number) => void
  /** 任务/文件联动：改动详情/预览「在任务中查看 →」切回任务标签并定位到该步骤（2026-12-27；旧对话带 segment） */
  onShowTaskAtStep?: (stepId: string, segment?: number) => void
  /** 任务/文件联动：任务页「查看文件 →」跳过来的目标文件/旧对话（workspace 匹配后应用，tick 去重；2026-12-27/30） */
  focusFile?: {
    rel?: string
    pending?: boolean
    all?: boolean
    segment?: number
    workspace: string
    tick: number
  } | null
  /** 定位已应用：通知上层清掉 focusFile（避免后续手动进入文件页还带着旧定位请求；2026-12-27） */
  onFocusFileHandled?: (tick: number) => void
  /** 拖文件到左栏：用该目录切任务/新建任务草稿（files = 拖入的普通文件，作为草稿附件） */
  onUseWorkspace?: (dir: string, files: string[]) => void
  /** 右键任务「开启新任务」（2026-12-28）：切回任务标签，用该任务文件夹开全新草稿 */
  onNewTaskWithWorkspace?: (workspace: string) => void
} = {}): ReactElement {
  /** 浏览根覆盖（工作区外目录的绝对路径；null = 任务工作区；2026-12-31） */
  const [browseRoot, setBrowseRoot] = useState<string | null>(null)
  const {
    activeTaskId,
    taskActive,
    taskTitle,
    taskStatus,
    workspace,
    root,
    workspaceLoading,
    workspaceError,
    rel,
    setRel,
    entries,
    listingLoading,
    listingError,
    truncated,
    refresh,
    rounds: baseRounds,
    ackedRound: baseAckedRound,
    ackedBatches: baseAckedBatches,
    segmentIndex: currentSegmentIndex,
    segments: segmentSummaries
  } = useWorkspaceFiles(browseRoot)

  const [view, setView] = useState<ViewMode>(loadView)
  const [filters, setFilters] = useState<Set<FileChangeStatus>>(() => new Set())
  /** 「仅看改动」：平铺列出本任务全部改动文件（不选具体类型时用；2026-12-27） */
  const [onlyChanges, setOnlyChanges] = useState(false)
  /** 改动来源（2026-12-31）：task = 本任务 AI 改动（原逻辑）；vcs = 工作区版本库（Git/SVN）改动 */
  const [changeSource, setChangeSource] = useState<'task' | 'vcs'>('task')
  /** 工作区所属版本库类型（null = 不是版本库 / 未探测 → 不显示「版本库改动」按钮） */
  const [vcsType, setVcsType] = useState<VcsType | null>(null)
  const [vcsEntries, setVcsEntries] = useState<VcsEntry[] | null>(null)
  const [vcsLoading, setVcsLoading] = useState(false)
  const [vcsError, setVcsError] = useState<string | null>(null)
  const [vcsShallow, setVcsShallow] = useState(false)
  const [vcsTick, setVcsTick] = useState(0)
  /** 版本库模式选中文件的 diff（2026-12-31） */
  const [vcsDiff, setVcsDiff] = useState<{
    rel: string
    loading: boolean
    output: string
    error: string | null
  } | null>(null)
  /** 目录角标点击定位：连续点击同一角标轮转下标 + 定位脉冲高亮（2026-12-31） */
  const locateIdxRef = useRef<Map<string, number>>(new Map())
  const [locateFlash, setLocateFlash] = useState<string | null>(null)
  const locateFlashTimerRef = useRef<number | null>(null)
  /** 版本库改动可用：工作区内（非工作区外浏览）且工作区是 Git / SVN 工作副本 */
  const vcsAvailable = vcsType !== null && browseRoot === null
  /** 生效的改动来源：版本库不可用时回退本任务改动（避免卡在版本库模式） */
  const effectiveSource: 'task' | 'vcs' = changeSource === 'vcs' && vcsAvailable ? 'vcs' : 'task'
  /**
   * 轮次选择（2026-12-29/30）：'latest' = 自动跟随最新未处理有改动轮次；'pending' = 本轮次（所有未处理
   * 轮次合并，与任务页横幅「本轮次改动 N 个文件」同口径）；'all' = 全部轮次累计；
   * number = 指定单轮；{ batchIndex } = 已处理批次（按点击批次的合并改动）
   */
  const [roundSel, setRoundSel] = useState<
    'latest' | 'pending' | 'all' | number | { batchIndex: number }
  >('latest')
  const [roundMenuOpen, setRoundMenuOpen] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  /** 底部改动详情面板显示的文件（与选中解耦：右键/多选不弹面板，左键单击才弹；2026-12-31） */
  const [detailRel, setDetailRel] = useState<string | null>(null)
  /** 多选集合（Ctrl/Cmd 点击切换、Shift 范围选；>1 项时右键菜单作用于整批；2026-12-31） */
  const [multiSelected, setMultiSelected] = useState<Set<string>>(() => new Set())
  /** 多选项元信息（name/isDir/deleted；批量复制/删除/菜单用；2026-12-31） */
  const multiMetaRef = useRef<Map<string, { name: string; isDir: boolean; deleted?: boolean }>>(
    new Map()
  )
  /** Shift 范围选择的锚点（最近一次普通/Ctrl 点击项；2026-12-31） */
  const lastClickedRef = useRef<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** 选中并展开底部改动详情（左键单击文件 / 搜索与改动列表 / 定位 / 粘贴新建等；2026-12-31） */
  const selectWithDetail = useCallback((rel: string): void => {
    setSelected(rel)
    setDetailRel(rel)
  }, [])
  /** 树视图重挂载用（刷新时让已展开的目录重新取数据） */
  const [treeKey, setTreeKey] = useState(0)
  /** 正在预览/编辑的文件（相对工作区路径；null = 浏览列表；2026-12-27） */
  const [previewRel, setPreviewRel] = useState<string | null>(null)
  const previewDirtyRef = useRef(false)
  /** 路径栏编辑态（✎ / 双击路径行进入；2026-12-31） */
  const [pathEditing, setPathEditing] = useState(false)
  const [pathInput, setPathInput] = useState('')
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  /** 上次离开的目录绝对路径（仅当前页面停留期间保留；淡色显示在下级时可直接点回；2026-12-31） */
  const [previousAbs, setPreviousAbs] = useState<string | null>(null)
  const prevAbsRef = useRef('')
  const prevSessionRef = useRef('')
  /** 当前浏览目录的绝对路径 */
  const currentAbs = useMemo(() => {
    const base = root ? normalizeAbsPath(root) : null
    if (!base) return ''
    return joinAbsPath(base, rel)
  }, [root, rel])

  // ---- 文件操作（2026-12-28）：右键菜单 / 应用内剪贴板 / 重命名新建弹窗 / 冲突弹窗 / 系统拖入 ----
  const [fileMenu, setFileMenu] = useState<FileMenuState | null>(null)
  const [clipboard, setClipboard] = useState<FileClipItem[]>(() => loadFileClipboard())
  const [nameDialog, setNameDialog] = useState<{
    kind: 'rename' | 'new-file' | 'new-dir'
    rel?: string
    initial: string
  } | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [conflictAsk, setConflictAsk] = useState<{
    dirRel: string
    conflicts: string[]
    resolve: (mode: WorkspaceConflictMode | null) => void
  } | null>(null)
  const [dropActive, setDropActive] = useState(false)
  const dropDepthRef = useRef(0)

  // ---- 压缩分段切换（2026-12-30）：文件页可按「对话记录」查看压缩前对话的改动（只读）----
  const [segmentView, setSegmentView] = useState<number | null>(null)
  const [segmentCache, setSegmentCache] = useState<Record<number, AgentTaskSegment>>({})
  const [segmentLoading, setSegmentLoading] = useState(false)
  /** 当前对话时用 × 关闭了「对话记录」横幅（切任务/再压缩后恢复；2026-12-31） */
  const [segmentBarHidden, setSegmentBarHidden] = useState(false)
  const viewingSegment = segmentView !== null ? (segmentCache[segmentView] ?? null) : null
  const loadSegment = useCallback(
    async (index: number): Promise<AgentTaskSegment | null> => {
      const cached = segmentCache[index]
      if (cached) return cached
      const result = await agentBridge()?.getSegment?.({ id: activeTaskId || undefined, index })
      if (result?.ok && result.segment) {
        const loaded = result.segment
        setSegmentCache((prev) => ({ ...prev, [index]: loaded }))
        return loaded
      }
      setNotice(result?.error ?? '读取压缩前对话失败')
      return null
    },
    [activeTaskId, segmentCache]
  )
  const switchSegment = useCallback(
    async (index: number): Promise<void> => {
      setSegmentBarHidden(false)
      if (index === currentSegmentIndex) {
        setSegmentView(null)
        setRoundSel('latest')
        setOnlyChanges(true)
        setFilters(new Set())
        setSelected(null)
        setDetailRel(null)
        setRel('')
        return
      }
      setSegmentLoading(true)
      try {
        const seg = await loadSegment(index)
        if (!seg) return
        setSegmentView(index)
        // 旧对话只读：默认看该对话全部轮次累计改动（树模式）
        setRoundSel('all')
        setOnlyChanges(true)
        setView('tree')
        setFilters(new Set())
        setSelected(null)
        setDetailRel(null)
        setRel('')
      } finally {
        setSegmentLoading(false)
      }
    },
    [currentSegmentIndex, loadSegment, setRel]
  )
  const segmentTabs = useMemo(
    () =>
      [
        ...segmentSummaries.map((seg) => {
          const time = formatSegmentTime(seg.compactedAt ?? seg.endedAt ?? seg.startedAt)
          const roundsText =
            typeof seg.roundCount === 'number' && seg.roundCount > 0 ? `（${seg.roundCount} 轮）` : ''
          return {
            index: seg.index,
            label: `${time ? `压缩前 · ${time}` : '压缩前对话'}${roundsText}`
          }
        }),
        { index: currentSegmentIndex, label: '当前对话' }
      ].sort((a, b) => a.index - b.index),
    [segmentSummaries, currentSegmentIndex]
  )
  // 任务压缩切段后回到当前对话视图；横幅重新显示
  useEffect(() => {
    setSegmentView(null)
    setSegmentBarHidden(false)
  }, [activeTaskId, currentSegmentIndex])
  const rounds = useMemo(() => {
    if (!viewingSegment) return baseRounds
    return collectFileChangeRounds({
      task: viewingSegment.index === 1 ? taskTitle : '',
      steps: viewingSegment.steps,
      startedAt: viewingSegment.startedAt,
      segmentIndex: viewingSegment.index
    })
  }, [baseRounds, viewingSegment, taskTitle])
  const ackedRound = viewingSegment ? (viewingSegment.ackedRound ?? 0) : baseAckedRound
  const ackedBatches = viewingSegment ? (viewingSegment.ackedBatches ?? []) : baseAckedBatches

  // ---- 按用户轮次过滤改动（2026-12-29）----
  const pendingChangedRounds = useMemo(
    () => rounds.filter((item) => item.round > ackedRound && item.counts.total > 0),
    [rounds, ackedRound]
  )
  const latestPendingRound = pendingChangedRounds[pendingChangedRounds.length - 1] ?? null
  const lastChangedRound = useMemo(() => {
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      if (rounds[index].counts.total > 0) return rounds[index]
    }
    return null
  }, [rounds])
  const allChanges = useMemo(() => mergeRoundChanges(rounds), [rounds])
  const allCounts = useMemo(() => fileChangeCounts(allChanges), [allChanges])
  /** 已处理批次分组（按每次点击「标记本轮已处理」的批次；2026-12-29） */
  const batchGroups = useMemo(
    () => ackBatchGroups(rounds, ackedBatches, ackedRound),
    [rounds, ackedBatches, ackedRound]
  )
  const batchSel =
    typeof roundSel === 'object' && roundSel !== null ? roundSel.batchIndex : null
  const selectedBatch = useMemo(
    () => (batchSel === null ? null : (batchGroups.find((item) => item.index === batchSel) ?? null)),
    [batchGroups, batchSel]
  )
  const showingAllRounds = roundSel === 'all'
  /** 本轮次（未处理轮次合并）选择：任务页「查看文件 →」跳转与菜单项用 */
  const showingPendingRounds = roundSel === 'pending'
  const pendingRoundItems = useMemo(() => pendingRounds(rounds, ackedRound), [rounds, ackedRound])
  const pendingChangesMap = useMemo(() => pendingChanges(rounds, ackedRound), [rounds, ackedRound])
  const pendingTotal = useMemo(() => fileChangeCounts(pendingChangesMap).total, [pendingChangesMap])
  const selectedRound = useMemo(() => {
    if (roundSel === 'latest') return latestPendingRound
    if (roundSel === 'all' || typeof roundSel !== 'number') return null
    return rounds.find((item) => item.round === roundSel) ?? null
  }, [roundSel, latestPendingRound, rounds])
  const changes = useMemo<FileChangeMap>(() => {
    if (showingAllRounds) return allChanges
    if (showingPendingRounds) return pendingChangesMap
    if (selectedBatch) return selectedBatch.changes
    return selectedRound ? selectedRound.changes : EMPTY_CHANGES
  }, [showingAllRounds, showingPendingRounds, pendingChangesMap, allChanges, selectedBatch, selectedRound])
  /** 版本库全部状态条目索引（含未跟踪 ?）+ 目录聚合：浏览角标与详情用（2026-12-31） */
  const vcsBadgeIndex = useMemo(() => buildVcsBadgeIndex(vcsEntries ?? []), [vcsEntries])
  const vcsByPath = vcsBadgeIndex.byPath
  /** 版本库改动 → 现有改动模型（版本库模式复用列表/筛选/计数渲染；未跟踪 ? 不计入；2026-12-31） */
  const vcsChanges = useMemo<FileChangeMap>(() => {
    const map = new Map<string, FileChangeEntry>()
    for (const entry of vcsEntries ?? []) {
      // 未跟踪 ? / 已忽略 I / 外部 X 不是版本库改动：不计入计数、不进仅看改动列表（2026-12-31）
      if (entry.code === '?' || entry.code === 'I' || entry.code === 'X') continue
      map.set(entry.path, {
        path: entry.path,
        change: vcsCodeToStatus(entry.code),
        added: 0,
        deleted: 0,
        steps: [],
        vcsCode: entry.code
      })
    }
    return map
  }, [vcsEntries])
  /** 给目录浏览条目补版本库角标（2026-12-31）：空数组 = 干净 ✓；目录聚合多码；? 未跟踪 */
  const applyVcsBadges = useCallback(
    (items: FileItem[]): FileItem[] => {
      if (effectiveSource !== 'vcs' || vcsEntries === null || vcsError) return items
      return items.map((item) => ({
        ...item,
        vcsCodes: vcsCodesForItem(vcsBadgeIndex, item.rel, item.isDir),
        ...(item.isDir ? { vcsCount: vcsCountForItem(vcsBadgeIndex, item.rel, true) } : {})
      }))
    },
    [effectiveSource, vcsEntries, vcsError, vcsBadgeIndex]
  )
  /** 当前生效的改动集合：版本库模式 = 版本库改动；否则 = 本任务改动（2026-12-31） */
  const activeChanges = effectiveSource === 'vcs' ? vcsChanges : changes
  /** 版本库改动总数（「版本库改动」按钮上的数字；不含 ?/I/X；2026-12-31） */
  const vcsTotal = useMemo(() => fileChangeCounts(vcsChanges).total, [vcsChanges])
  /** 工作区外浏览目录不显示任务改动角标（改动是任务工作区口径；2026-12-31） */
  const viewChanges = useMemo<FileChangeMap>(
    () => (effectiveSource === 'vcs' ? vcsChanges : browseRoot ? EMPTY_CHANGES : changes),
    [effectiveSource, vcsChanges, browseRoot, changes]
  )
  /** 标记已处理的目标轮次：显示某轮就标记该轮；本轮次/全部轮次 → 最后一个有改动的轮次 */
  const ackTargetRound = showingAllRounds
    ? (lastChangedRound?.round ?? rounds[rounds.length - 1]?.round ?? 0)
    : showingPendingRounds
      ? (latestPendingRound?.round ?? 0)
      : selectedBatch
        ? selectedBatch.toRound
        : (selectedRound?.round ?? 0)
  const ackDone = ackTargetRound > 0 && ackTargetRound <= ackedRound

  // ---- 隐藏文件开关（2026-12-27，对齐 svn-git：默认隐藏 . 开头的条目） ----
  const [showHidden, setShowHidden] = useState<boolean>(loadShowHidden)
  const toggleShowHidden = useCallback((): void => {
    setShowHidden((previous) => {
      const next = !previous
      try {
        localStorage.setItem(SHOW_HIDDEN_KEY, next ? '1' : '0')
      } catch {
        /* 忽略存储异常 */
      }
      return next
    })
  }, [])

  // ---- 搜索（2026-12-27）：文件 / 内容 / 行数 三种模式 ----
  const [searchMode, setSearchMode] = useState<FileSearchMode>(loadSearchMode)
  /** 上一个文本搜索模式（文件/内容；行数退出时切回它，对齐 svn-git；2026-12-31） */
  const textSearchModeRef = useRef<Exclude<FileSearchMode, 'line'>>(
    searchMode === 'line' ? 'file' : searchMode
  )
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const modeWrapRef = useRef<HTMLDivElement | null>(null)
  /** 文件名 / 内容模式共用的关键词输入 */
  const [query, setQuery] = useState('')
  const trimmedQuery = query.trim()
  /** 行数模式单独存阈值输入（清洗后只含开头的 >/< 和数字） */
  const [lineQuery, setLineQuery] = useState('')
  const lineCondition = useMemo(() => parseLineCondition(lineQuery), [lineQuery])
  /** 已提交的行数条件（回车确认才更新；at 仅用于重复回车也触发重扫；2026-12-31） */
  const [lineSubmitted, setLineSubmitted] = useState<{ raw: string; at: number } | null>(null)
  const submittedCondition = useMemo(
    () => (lineSubmitted ? parseLineCondition(lineSubmitted.raw) : null),
    [lineSubmitted]
  )
  /** 输入条件已改动、但还没回车（结果仍为旧条件；提示重新搜索） */
  const lineStale = Boolean(
    submittedCondition &&
      lineCondition &&
      (submittedCondition.operator !== lineCondition.operator ||
        submittedCondition.value !== lineCondition.value)
  )
  const [search, setSearch] = useState<{ items: WorkspaceSearchItem[]; truncated: boolean } | null>(
    null
  )
  const [contentSearch, setContentSearch] = useState<{
    hits: WorkspaceContentHit[]
    truncated: boolean
  } | null>(null)
  const [lineSearch, setLineSearch] = useState<{
    items: WorkspaceLineMatch[]
    scanned: number
    truncated: boolean
  } | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const searchSeqRef = useRef(0)
  // 多选只针对当前展示的条目：切目录/切视图源/改搜索条件时清空（2026-12-31）
  useEffect(() => {
    setMultiSelected(new Set())
    multiMetaRef.current.clear()
  }, [rel, root, searchMode, query, lineQuery, effectiveSource])

  // ---- 改动详情框拖动高度（2026-12-27） ----
  const filesRef = useRef<HTMLDivElement | null>(null)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const [detailHeight, setDetailHeight] = useState<number | null>(loadDetailHeight)
  const [detailResizing, setDetailResizing] = useState(false)
  const detailDragRef = useRef<{
    pointerId: number
    startY: number
    startH: number
    scale: number
    latest: number
  } | null>(null)
  const detailRafRef = useRef(0)

  // 工作区/会话切换（换任务 / 默认工作区变化）：回到干净状态
  useEffect(() => {
    searchSeqRef.current += 1
    setSelected(null)
    setDetailRel(null)
    setMultiSelected(new Set())
    multiMetaRef.current.clear()
    lastClickedRef.current = null
    setFilters(new Set())
    setOnlyChanges(false)
    setNotice(null)
    setQuery('')
    setLineQuery('')
    setLineSubmitted(null)
    setSearch(null)
    setContentSearch(null)
    setLineSearch(null)
    setSearchError(null)
    setSearchLoading(false)
    setModeMenuOpen(false)
    setPreviewRel(null)
    previewDirtyRef.current = false
    setFileMenu(null)
    setNameDialog(null)
    setNameError(null)
    setDropActive(false)
    dropDepthRef.current = 0
    setRoundSel('latest')
    setRoundMenuOpen(false)
    setSegmentView(null)
    setSegmentCache({})
    setSegmentBarHidden(false)
    setBrowseRoot(null)
    setPreviousAbs(null)
    setPathEditing(false)
    prevAbsRef.current = ''
    prevSessionRef.current = ''
    setChangeSource('task')
    setVcsEntries(null)
    setVcsError(null)
    setVcsLoading(false)
    setVcsShallow(false)
    setVcsDiff(null)
    setLocateFlash(null)
    locateIdxRef.current.clear()
    if (locateFlashTimerRef.current !== null) {
      window.clearTimeout(locateFlashTimerRef.current)
      locateFlashTimerRef.current = null
    }
    setConflictAsk((current) => {
      current?.resolve(null)
      return null
    })
  }, [workspace, activeTaskId])

  // 版本库类型识别（2026-12-31）：只识别工作区（默认工作区 / 任务工作区）；工作区外浏览不识别
  useEffect(() => {
    const api = agentBridge()
    if (!workspace || !api?.vcsInfo) {
      setVcsType(null)
      return
    }
    let alive = true
    const applyType = (type: VcsType | null): void => {
      setVcsType(type)
      if (type === null) {
        // 不是版本库：清掉版本库数据，避免切换工作区后残留（2026-12-31）
        setVcsEntries(null)
        setVcsError(null)
        setVcsShallow(false)
        setVcsLoading(false)
      }
    }
    void api
      .vcsInfo(workspace)
      .then((result) => {
        if (alive) applyType(result.ok ? result.type : null)
      })
      .catch(() => {
        if (alive) applyType(null)
      })
    return () => {
      alive = false
    }
  }, [workspace])

  useEffect(() => {
    if (!vcsAvailable && changeSource === 'vcs') setChangeSource('task')
  }, [vcsAvailable, changeSource])

  // 版本库改动列表（2026-12-31）：工作区属于版本库就提前拉一次（「版本库改动」按钮显示数量）；
  // 刷新 / 切到版本库模式 / 再次点击按钮时重拉（只读、不联网）
  useEffect(() => {
    if (!vcsAvailable || !workspace) return
    const api = agentBridge()
    if (!api?.vcsStatus) return
    let alive = true
    setVcsLoading(true)
    setVcsError(null)
    void api
      .vcsStatus(workspace)
      .then((result) => {
        if (!alive) return
        if (result.ok) {
          setVcsEntries(result.entries)
          setVcsShallow(Boolean(result.shallow))
          setVcsError(null)
        } else {
          setVcsEntries([])
          setVcsError(result.error || '读取版本库改动失败')
        }
      })
      .catch((err) => {
        if (!alive) return
        setVcsEntries([])
        setVcsError(errorText(err))
      })
      .finally(() => {
        if (alive) setVcsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [vcsAvailable, workspace, vcsTick])

  // 版本库模式详情面板文件的 diff（2026-12-31；用 detailRel：右键选中不弹面板不请求）
  useEffect(() => {
    if (effectiveSource !== 'vcs' || !detailRel || !workspace) {
      setVcsDiff(null)
      return
    }
    // 未跟踪 ? / 已忽略 I / 外部 X 不在版本库中，没有 diff（不调版本库命令，避免报错）
    const selectedCode = vcsByPath.get(detailRel)?.code
    if (selectedCode === '?' || selectedCode === 'I' || selectedCode === 'X') {
      setVcsDiff({ rel: detailRel, loading: false, output: '', error: null })
      return
    }
    const api = agentBridge()
    if (!api?.vcsDiff) return
    let alive = true
    setVcsDiff({ rel: detailRel, loading: true, output: '', error: null })
    void api
      .vcsDiff(workspace, detailRel)
      .then((result) => {
        if (!alive) return
        setVcsDiff(
          result.ok
            ? { rel: detailRel, loading: false, output: result.output, error: null }
            : {
                rel: detailRel,
                loading: false,
                output: '',
                error: result.error || '获取版本库差异失败'
              }
        )
      })
      .catch((err) => {
        if (!alive) return
        setVcsDiff({ rel: detailRel, loading: false, output: '', error: errorText(err) })
      })
    return () => {
      alive = false
    }
  }, [effectiveSource, detailRel, workspace, vcsTick, vcsByPath])

  // 详情面板弹出后把被点击的文件滚到可见区域，避免被底部面板挡住（2026-12-31）
  useEffect(() => {
    if (!detailRel) return
    let raf = window.requestAnimationFrame(() => {
      raf = window.requestAnimationFrame(() => {
        const el = filesRef.current?.querySelector<HTMLElement>(
          `[data-rel="${CSS.escape(detailRel)}"]`
        )
        el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      })
    })
    return () => window.cancelAnimationFrame(raf)
  }, [detailRel, rel, entries])

  // 上次路径跟踪（只保留当前页面停留期间；切任务/重启清空）
  useEffect(() => {
    if (!currentAbs) return
    const session = `${activeTaskId}|${workspace}`
    if (prevSessionRef.current !== session) {
      prevSessionRef.current = session
      prevAbsRef.current = currentAbs
      setPreviousAbs(null)
      return
    }
    if (prevAbsRef.current && prevAbsRef.current !== currentAbs) {
      const lastCurrent = prevAbsRef.current
      setPreviousAbs((prev) => {
        // 点淡色段往深处走（新位置仍是上次路径的祖先）→ 继续记住原来那条更深路径
        if (prev && prev !== currentAbs && isPathInside(currentAbs, prev)) return prev
        return lastCurrent
      })
    }
    prevAbsRef.current = currentAbs
  }, [currentAbs, activeTaskId, workspace])

  // 任务页「查看文件 →」跳转过来：定位到该文件并展开底部改动详情（2026-12-27）；
  // 或带 round（任务页上下文条）：直接展示该轮次改动（2026-12-30）。
  // 只在文件页的工作区与发起跳转的任务工作区一致时应用（避开默认工作区先加载完的竞态）。
  const focusAppliedRef = useRef('')
  useEffect(() => {
    const focus = focusFile
    if (!focus || !workspace || focus.workspace !== workspace) return
    // 旧对话定位（压缩前对话）：先切到该对话快照，加载完后 effect 因 viewingSegment/rounds 变化重跑再应用定位
    if (
      typeof focus.segment === 'number' &&
      focus.segment !== currentSegmentIndex &&
      viewingSegment?.index !== focus.segment
    ) {
      const target = focus.segment
      void loadSegment(target).then((seg) => {
        if (seg) {
          setSegmentView(target)
          setSegmentBarHidden(false)
        }
      })
      return
    }
    const key = `${focus.tick}|${workspace}`
    if (focusAppliedRef.current === key) return
    focusAppliedRef.current = key
    setBrowseRoot(null)
    setPathEditing(false)
    setChangeSource('task')
    searchSeqRef.current += 1
    setNotice(null)
    setQuery('')
    setLineQuery('')
    setLineSubmitted(null)
    setSearch(null)
    setContentSearch(null)
    setLineSearch(null)
    setSearchError(null)
    setSearchLoading(false)
    setModeMenuOpen(false)
    setPreviewRel(null)
    previewDirtyRef.current = false
    if (focus.all) {
      // 任务页「查看文件 →」（改动已全部处理）：展示全部轮次累计改动，默认树模式（2026-12-30）
      setRoundSel('all')
      setOnlyChanges(true)
      setView('tree')
      setFilters(new Set())
      setSelected(null)
      setDetailRel(null)
      setRel('')
      onFocusFileHandled?.(focus.tick)
      return
    }
    if (focus.pending) {
      // 任务页上下文条「查看文件 →」：看本轮次（未处理轮次合并）的改动文件，与横幅计数同口径；
      // 默认树模式，不管之前文件页选的是哪轮/全部/批次或浏览视图（2026-12-30）
      setRoundSel('pending')
      setOnlyChanges(true)
      setView('tree')
      setFilters(new Set())
      setSelected(null)
      setDetailRel(null)
      setRel('')
      onFocusFileHandled?.(focus.tick)
      return
    }
    const rel = focus.rel
    if (!rel) {
      onFocusFileHandled?.(focus.tick)
      return
    }
    const target = normalizeChangePath(rel)
    // 目标文件可能属于任意一轮改动：切到包含它的最后一轮（2026-12-29）
    let entry: FileChangeEntry | undefined
    let foundRound: number | null = null
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      const candidate = rounds[index].changes.get(target)
      if (!candidate) continue
      entry = candidate
      foundRound = rounds[index].round
      break
    }
    if (foundRound !== null) setRoundSel(foundRound)
    setRel(parentRel(target) ?? '')
    selectWithDetail(target)
    setOnlyChanges(false)
    // 已删除的文件不在目录里：切到「删除」改动筛选（平铺列表）才能选中并显示详情
    setFilters(new Set<FileChangeStatus>(entry?.change === 'deleted' ? ['deleted'] : []))
    onFocusFileHandled?.(focus.tick)
  }, [
    focusFile,
    workspace,
    rounds,
    setRel,
    onFocusFileHandled,
    viewingSegment,
    currentSegmentIndex,
    loadSegment
  ])

  // 选中任务默认视角（2026-12-27）：
  //  - 有改动 → 「仅看改动」+ 树（先看这个任务改了什么）；不写 localStorage，目录浏览的视图偏好保留；
  //  - 无改动 → 退回目录浏览并用用户偏好的视图；
  //  - 从任务页 diff「查看文件 →」定位具体文件时不套默认（保留定位结果）；
  //  - 同一任务只应用一次：用户手动点「全部」/切视图后不自动改回；切到别的任务再回来才重新应用。
  const autoTaskRef = useRef('')
  useEffect(() => {
    if (!taskActive || !workspace) {
      autoTaskRef.current = ''
      return
    }
    const id = activeTaskId || workspace
    if (autoTaskRef.current === id) return
    autoTaskRef.current = id
    if (focusFile && focusFile.workspace === workspace) return
    // 有未处理改动 → 先看最新一轮的改动；已处理完 → 回到目录浏览（2026-12-29）
    if (latestPendingRound) {
      setFilters(new Set())
      setOnlyChanges(true)
      setView('tree')
    } else {
      setOnlyChanges(false)
      setView(loadView())
    }
  }, [taskActive, workspace, activeTaskId, latestPendingRound, focusFile])

  /** 切换查看轮次（2026-12-29）：选某轮/本轮次/全部轮次后直接平铺该轮改动文件 */
  const chooseRound = useCallback((next: number | 'all' | 'pending'): void => {
    setRoundSel(next)
    setRoundMenuOpen(false)
    setFilters(new Set())
    setOnlyChanges(true)
    setSelected(null)
    setDetailRel(null)
  }, [])

  /** 查看某个已处理批次（2026-12-29）：平铺该批次合并的改动文件 */
  const chooseBatch = useCallback((batchIndex: number): void => {
    setRoundSel({ batchIndex })
    setRoundMenuOpen(false)
    setFilters(new Set())
    setOnlyChanges(true)
    setSelected(null)
    setDetailRel(null)
  }, [])

  // 默认跟随最新未处理轮次：该轮被标记已处理（或新改动消失）→ 自动退出「仅看改动」回到目录
  // 版本库模式不适用：仅看改动由用户手动开关（2026-12-31）
  useEffect(() => {
    if (effectiveSource === 'vcs') return
    if (!taskActive || roundSel !== 'latest' || latestPendingRound) return
    if (!onlyChanges) return
    setOnlyChanges(false)
    setSelected(null)
    setDetailRel(null)
    setFilters(new Set())
  }, [taskActive, roundSel, latestPendingRound, onlyChanges, effectiveSource])

  /** 切回任务标签前：预览有未保存修改时先确认（2026-12-27） */
  const confirmLeavePreview = useCallback(async (): Promise<boolean> => {
    if (!previewDirtyRef.current) return true
    return showConfirm({
      anchor: null,
      title: '放弃未保存的修改？',
      message: '切换到任务标签会关闭当前文件预览，未保存的修改会丢失。',
      confirmText: '放弃并切换',
      danger: true
    })
  }, [])

  const showTask = useCallback((): void => {
    void confirmLeavePreview().then((ok) => {
      if (ok) onShowTask?.(viewingSegment?.index)
    })
  }, [confirmLeavePreview, onShowTask, viewingSegment])

  const showTaskAtStep = useCallback(
    (stepId: string): void => {
      void confirmLeavePreview().then((ok) => {
        if (ok) onShowTaskAtStep?.(stepId, viewingSegment?.index)
      })
    },
    [confirmLeavePreview, onShowTaskAtStep, viewingSegment]
  )

  /** 退出行数搜索（2026-12-31，对齐 svn-git exitLineMode）：清阈值、切回上一个文本搜索模式、恢复偏好视图 */
  const exitLineMode = useCallback((): void => {
    setLineQuery('')
    setLineSubmitted(null)
    setLineSearch(null)
    setSearchError(null)
    setSearchLoading(false)
    setSearchMode(textSearchModeRef.current)
    try {
      localStorage.setItem(SEARCH_MODE_KEY, textSearchModeRef.current)
    } catch {
      /* 忽略存储异常 */
    }
    setView(loadView())
  }, [])

  const chooseView = useCallback(
    (next: ViewMode): void => {
      // 行数搜索模式（对齐 svn-git）：点「列表/树/浏览」= 退出行数搜索并切到所点视图（2026-12-31）
      if (searchMode === 'line' && (lineQuery.trim().length > 0 || lineSubmitted !== null)) {
        setLineQuery('')
        setLineSubmitted(null)
        setLineSearch(null)
        setSearchError(null)
        setSearchLoading(false)
        setSearchMode(textSearchModeRef.current)
        try {
          localStorage.setItem(SEARCH_MODE_KEY, textSearchModeRef.current)
        } catch {
          /* 忽略存储异常 */
        }
      }
      setView(next)
      try {
        localStorage.setItem(VIEW_KEY, next)
      } catch {
        /* 忽略存储异常 */
      }
    },
    [searchMode, lineQuery, lineSubmitted]
  )

  const onRefresh = useCallback((): void => {
    setNotice(null)
    refresh()
    setTreeKey((value) => value + 1)
    // 版本库模式：同时重拉版本库改动（2026-12-31）
    setVcsTick((value) => value + 1)
  }, [refresh])

  /** 目录切换时清掉临时视图状态（选中/提示/搜索/预览/路径编辑） */
  const resetBrowseTransient = useCallback((): void => {
    setSelected(null)
    setDetailRel(null)
    setNotice(null)
    setQuery('')
    setLineQuery('')
    setLineSubmitted(null)
    setPreviewRel(null)
    setPathEditing(false)
  }, [])

  /** 「工作区」按钮：回到任务工作区根目录（2026-12-31） */
  const goWorkspace = useCallback((): void => {
    resetBrowseTransient()
    setBrowseRoot(null)
    setRel('')
  }, [resetBrowseTransient, setRel])

  /** 跳转到绝对路径目录：在工作区内 → 回工作区模式相对路径；工作区外 → 作为临时浏览根（2026-12-31） */
  const navigateAbsolute = useCallback(
    (raw: string): boolean => {
      const abs = normalizeAbsPath(raw)
      if (!abs) {
        setNotice('请输入有效的绝对路径')
        return false
      }
      const baseAbs = workspace ? normalizeAbsPath(workspace) : null
      if (!baseAbs) {
        setNotice('工作区尚未就绪')
        return false
      }
      if (isDiskRootPath(abs) && !isPathInside(baseAbs, abs)) {
        setNotice('不能把磁盘根目录作为浏览目录')
        return false
      }
      if (isPathInside(baseAbs, abs)) {
        setBrowseRoot(null)
        setRel(relativeInside(baseAbs, abs))
      } else {
        setBrowseRoot(abs)
        setRel('')
      }
      resetBrowseTransient()
      return true
    },
    [workspace, setRel, resetBrowseTransient]
  )

  /** 进入路径编辑：输入框初始为当前目录绝对路径 */
  const beginEditPath = useCallback((): void => {
    setPathInput(currentAbs || workspace || '')
    setPathEditing(true)
  }, [currentAbs, workspace])

  /** 提交路径编辑：绝对路径直接跳；相对路径相对当前目录解析 */
  const commitPathInput = useCallback((): void => {
    const value = pathInput.trim()
    if (!value) {
      setPathEditing(false)
      return
    }
    let target = value
    if (!isAbsolutePathText(target)) {
      const base = currentAbs || (workspace ? normalizeAbsPath(workspace) : null) || '/'
      target = joinAbsPath(base, target)
    }
    if (navigateAbsolute(target)) setPathEditing(false)
  }, [pathInput, currentAbs, workspace, navigateAbsolute])

  const openPath = useCallback(async (target: string): Promise<void> => {
    try {
      const result = await getPetBridge().system.openPath(target)
      if (!result.ok) setNotice(result.message || '打不开这个文件')
    } catch {
      setNotice('打不开这个文件')
    }
  }, [])

  const openFile = useCallback(
    (path: string): void => {
      if (!root) return
      setNotice(null)
      void openPath(toAbsPath(root, path))
    },
    [openPath, root]
  )

  /** 双击文件：打开预览/编辑（替换右侧文件区；2026-12-27；支持工作区外文件，2026-12-31） */
  const openPreview = useCallback(
    (path: string): void => {
      setSelected(null)
      setDetailRel(null)
      setNotice(null)
      // 绝对路径（如任务「工作区外」改动文件）：切到它所在目录再预览
      if (isAbsolutePathText(path)) {
        const abs = normalizeAbsPath(path)
        if (!abs) {
          setNotice('文件路径无效')
          return
        }
        const dir = dirnameAbs(abs)
        const name = basenameAbs(abs)
        const baseAbs = workspace ? normalizeAbsPath(workspace) : null
        if (baseAbs && isPathInside(baseAbs, dir)) {
          setBrowseRoot(null)
          setRel(relativeInside(baseAbs, dir))
        } else if (isDiskRootPath(dir)) {
          setNotice('磁盘根目录下的文件暂不支持在文件页预览')
          return
        } else {
          setBrowseRoot(dir)
          setRel('')
        }
        setPreviewRel(name)
        return
      }
      setPreviewRel(path)
    },
    [workspace, setRel]
  )

  /** 改动列表里的文件：相对路径按任务工作区解析（外部目录浏览时也不会错位；2026-12-31） */
  const openTaskChangeFile = useCallback(
    (path: string): void => {
      if (isAbsolutePathText(path)) {
        openPreview(path)
        return
      }
      const base = workspace ? normalizeAbsPath(workspace) : null
      if (!base) {
        openPreview(path)
        return
      }
      openPreview(joinAbsPath(base, path))
    },
    [openPreview, workspace]
  )

  const handlePreviewDirty = useCallback((dirty: boolean): void => {
    previewDirtyRef.current = dirty
  }, [])

  /** 预览里保存成功：刷新当前目录（大小/修改时间）和树视图 */
  const handlePreviewSaved = useCallback((): void => {
    refresh()
    setTreeKey((value) => value + 1)
  }, [refresh])

  /** 文件操作后刷新：目录列表 + 树视图，并清掉旧的错误提示 */
  const refreshFiles = useCallback((): void => {
    setNotice(null)
    refresh()
    setTreeKey((value) => value + 1)
  }, [refresh])

  /** 冲突弹窗（Promise 包装：覆盖 / 保留两者 / 跳过 / 取消=null） */
  const askConflict = useCallback(
    (dirRel: string, conflicts: string[]): Promise<WorkspaceConflictMode | null> =>
      new Promise((resolve) => setConflictAsk({ dirRel, conflicts, resolve })),
    []
  )

  /** 复制一组绝对路径源到目标目录（系统拖入 + 粘贴共用）：先预检冲突，再按策略复制 */
  const copySourcesTo = useCallback(
    async (sources: string[], destRel: string, actionLabel: string): Promise<void> => {
      const api = agentBridge()
      if (!root || sources.length === 0) return
      if (!api?.getWorkspaceCopyConflicts || !api?.copyIntoWorkspace) {
        setNotice('当前版本不支持文件操作，请重启应用')
        return
      }
      try {
        const pre = await api.getWorkspaceCopyConflicts(root, destRel, sources)
        if (!pre.ok) {
          setNotice(pre.error ?? '无法检查目标目录')
          return
        }
        const conflicts = pre.conflicts ?? []
        let mode: WorkspaceConflictMode = 'overwrite'
        if (conflicts.length > 0) {
          const choice = await askConflict(destRel, conflicts)
          if (choice === null) return
          mode = choice
        }
        const result = await api.copyIntoWorkspace(root, destRel, sources, mode)
        if (!result.ok) {
          setNotice(result.error ?? `${actionLabel}失败`)
          return
        }
        const items = result.items ?? []
        const okCount = items.filter((item) => item.ok).length
        const skipped = items.filter((item) => item.skipped).length
        const failed = items.filter((item) => !item.ok && !item.skipped)
        if (okCount > 0) refreshFiles()
        const parts: string[] = []
        if (okCount > 0) parts.push(`已${actionLabel} ${okCount} 项`)
        if (skipped > 0) parts.push(`跳过 ${skipped} 项`)
        if (failed.length > 0) parts.push(`${failed.length} 项失败：${failed[0]?.error ?? ''}`)
        setNotice(parts.length > 0 ? parts.join('，') : `${actionLabel}完成`)
        if (okCount === 1 && items[0]?.targetRel) selectWithDetail(items[0].targetRel)
      } catch (err) {
        setNotice(`${actionLabel}失败：${errorText(err)}`)
      }
    },
    [root, askConflict, refreshFiles]
  )

  /** 删除条目：确认 → 移回收站；回收站不可用二次确认后彻底删除 */
  const deleteEntry = useCallback(
    async (relToDelete: string, name: string, anchorX: number, anchorY: number): Promise<void> => {
      if (!root) return
      const api = agentBridge()
      if (!api?.trashWorkspaceEntries) {
        setNotice('当前版本不支持删除文件，请重启应用')
        return
      }
      const confirmed = await showConfirm({
        anchor: { x: anchorX, y: anchorY },
        title: `删除「${name}」？`,
        message: '将移到系统回收站，可在回收站中恢复。',
        confirmText: '移到回收站',
        danger: true
      })
      if (!confirmed) return
      const finishDeleted = (text: string): void => {
        if (selected === relToDelete) setSelected(null)
        if (detailRel === relToDelete) setDetailRel(null)
        if (previewRel === relToDelete) setPreviewRel(null)
        refreshFiles()
        setNotice(text)
      }
      try {
        const result = await api.trashWorkspaceEntries(root, [relToDelete], false)
        if (result.ok) {
          finishDeleted(`已把「${name}」移到回收站`)
          return
        }
        if (result.trashUnavailable) {
          const reason = result.failed?.[0]?.error ? `（${result.failed[0].error}）` : ''
          const sure = await showConfirm({
            anchor: { x: anchorX, y: anchorY },
            title: '回收站不可用，永久删除？',
            message: `「${name}」未能移入回收站${reason}。确认后将直接从磁盘删除，不可恢复。`,
            confirmText: '永久删除',
            danger: true
          })
          if (!sure) return
          const forced = await api.trashWorkspaceEntries(root, [relToDelete], true)
          if (!forced.ok) {
            setNotice(forced.error ?? '删除失败')
            return
          }
          finishDeleted(`已永久删除「${name}」`)
          return
        }
        setNotice(result.error ?? '删除失败')
      } catch (err) {
        setNotice(`删除失败：${errorText(err)}`)
      }
    },
    [root, selected, detailRel, previewRel, refreshFiles]
  )

  /** 批量删除（多选菜单；2026-12-31）：回收站不可用时二次确认后彻底删除（逻辑同 deleteEntry） */
  const deleteEntries = useCallback(
    async (
      rels: string[],
      names: string[],
      anchorX: number,
      anchorY: number
    ): Promise<void> => {
      if (!root || rels.length === 0) return
      const api = agentBridge()
      if (!api?.trashWorkspaceEntries) {
        setNotice('当前版本不支持删除文件，请重启应用')
        return
      }
      const label =
        rels.length === 1 ? `「${names[0]}」` : `选中的 ${rels.length} 项`
      const confirmed = await showConfirm({
        anchor: { x: anchorX, y: anchorY },
        title: `删除${label}？`,
        message: '将移到系统回收站，可在回收站中恢复。',
        confirmText: '移到回收站',
        danger: true
      })
      if (!confirmed) return
      const finishDeleted = (text: string): void => {
        if (selected && rels.includes(selected)) setSelected(null)
        if (detailRel && rels.includes(detailRel)) setDetailRel(null)
        if (previewRel && rels.includes(previewRel)) setPreviewRel(null)
        setMultiSelected(new Set())
        multiMetaRef.current.clear()
        refreshFiles()
        setNotice(text)
      }
      try {
        const result = await api.trashWorkspaceEntries(root, rels, false)
        if (result.ok) {
          finishDeleted(rels.length === 1 ? `已把${label}移到回收站` : `已把 ${rels.length} 项移到回收站`)
          return
        }
        if (result.trashUnavailable) {
          const reason = result.failed?.[0]?.error ? `（${result.failed[0].error}）` : ''
          const sure = await showConfirm({
            anchor: { x: anchorX, y: anchorY },
            title: '回收站不可用，永久删除？',
            message: `${label}未能移入回收站${reason}。确认后将直接从磁盘删除，不可恢复。`,
            confirmText: '永久删除',
            danger: true
          })
          if (!sure) return
          const forced = await api.trashWorkspaceEntries(root, rels, true)
          if (!forced.ok) {
            setNotice(forced.error ?? '删除失败')
            return
          }
          finishDeleted(rels.length === 1 ? `已永久删除${label}` : `已永久删除 ${rels.length} 项`)
          return
        }
        setNotice(result.error ?? '删除失败')
      } catch (err) {
        setNotice(`删除失败：${errorText(err)}`)
      }
    },
    [root, selected, detailRel, previewRel, refreshFiles]
  )

  /** 名称弹窗确认：重命名 / 新建文件 / 新建文件夹 */
  const submitNameDialog = useCallback(
    async (name: string): Promise<void> => {
      const dialog = nameDialog
      const api = agentBridge()
      if (!dialog || !root || !api) return
      setNameError(null)
      try {
        if (dialog.kind === 'rename') {
          if (!api.renameWorkspaceEntry) {
            setNameError('当前版本不支持重命名，请重启应用')
            return
          }
          const prev = dialog.rel ?? ''
          const result = await api.renameWorkspaceEntry(root, prev, name)
          if (!result.ok) {
            setNameError(result.error ?? '重命名失败')
            return
          }
          const newRel = result.rel ?? name
          setNameDialog(null)
          if (selected === prev) setSelected(newRel)
          setDetailRel((current) => (current === prev ? newRel : current))
          if (previewRel === prev) setPreviewRel(newRel)
          refreshFiles()
          setNotice(`已重命名为「${name}」`)
          return
        }
        const kind = dialog.kind === 'new-dir' ? 'dir' : 'file'
        if (!api.createWorkspaceEntry) {
          setNameError('当前版本不支持新建，请重启应用')
          return
        }
        const result = await api.createWorkspaceEntry(root, rel, name, kind)
        if (!result.ok) {
          setNameError(result.error ?? '新建失败')
          return
        }
        setNameDialog(null)
        refreshFiles()
        if (result.rel) selectWithDetail(result.rel)
        setNotice(kind === 'dir' ? `已新建文件夹「${name}」` : `已新建文件「${name}」`)
      } catch (err) {
        setNameError(`${dialog.kind === 'rename' ? '重命名' : '新建'}失败：${errorText(err)}`)
      }
    },
    [nameDialog, root, rel, selected, previewRel, refreshFiles]
  )

  /** 系统文件管理器拖入：只接受 Files 类型（文件页内部拖拽走自定义 MIME，不在此处理） */
  const dragHasLocalFiles = (dataTransfer: DataTransfer | null): boolean =>
    Boolean(dataTransfer) && Array.from(dataTransfer?.types ?? []).includes('Files')

  const onFilesDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!root || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      dropDepthRef.current += 1
      setDropActive(true)
    },
    [root]
  )

  const onFilesDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!root || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    [root]
  )

  const onFilesDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!root || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      dropDepthRef.current = Math.max(0, dropDepthRef.current - 1)
      if (dropDepthRef.current === 0) setDropActive(false)
    },
    [root]
  )

  const onFilesDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!root || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      dropDepthRef.current = 0
      setDropActive(false)
      const bridge = filesBridge()
      const paths = Array.from(event.dataTransfer.files ?? [])
        .map((file) => bridge?.pathFor?.(file) ?? '')
        .filter((path) => path.length > 0)
      if (paths.length === 0) {
        setNotice('没有识别到本地文件（网页里的文件请先保存到本地）')
        return
      }
      void copySourcesTo(paths, rel, '复制')
    },
    [root, rel, copySourcesTo]
  )

  /** 左栏点会话：切换当前任务（主进程会推送新状态 → 本视图跟着切到该任务的工作区文件夹） */
  const selectTask = useCallback(async (id: string): Promise<void> => {
    if (previewDirtyRef.current) {
      const ok = await showConfirm({
        anchor: null,
        title: '放弃未保存的修改？',
        message: '切换会话会关闭当前文件预览，未保存的修改会丢失。',
        confirmText: '放弃并切换',
        danger: true
      })
      if (!ok) return
    }
    const api = agentBridge()
    if (!api?.select) return
    try {
      const result = await api.select(id)
      if (!result.ok) setNotice(result.error ?? '切换任务失败')
    } catch {
      setNotice('切换任务失败')
    }
  }, [])

  /** 切换搜索模式（文件 / 内容 / 行数）：清空输入与旧模式结果，避免串味 */
  const chooseSearchMode = useCallback(
    (next: FileSearchMode): void => {
      setModeMenuOpen(false)
      if (next === searchMode) return
      searchSeqRef.current += 1
      if (next !== 'line') textSearchModeRef.current = next
      // 从行数模式切到别的搜索模式：恢复用户偏好视图（行数模式自动切过树视图；2026-12-31）
      if (searchMode === 'line' && next !== 'line') setView(loadView())
      setSearchMode(next)
      try {
        localStorage.setItem(SEARCH_MODE_KEY, next)
      } catch {
        /* 忽略存储异常 */
      }
      setQuery('')
      setLineQuery('')
      setLineSubmitted(null)
      setSearch(null)
      setContentSearch(null)
      setLineSearch(null)
      setSearchError(null)
      setSearchLoading(false)
    },
    [searchMode]
  )

  // 搜索模式菜单：点外面 / Esc 关闭
  useEffect(() => {
    if (!modeMenuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (modeWrapRef.current && !modeWrapRef.current.contains(event.target as Node)) {
        setModeMenuOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setModeMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [modeMenuOpen])

  // 搜索（文件 / 内容）：输入防抖 + 请求序号防串结果
  useEffect(() => {
    if (searchMode === 'line') return
    if (!trimmedQuery || !root) {
      searchSeqRef.current += 1
      setSearch(null)
      setContentSearch(null)
      setSearchLoading(false)
      setSearchError(null)
      return
    }
    const api = agentBridge()
    if (!api?.searchFiles || !api?.searchContent) {
      setSearchError('文件搜索不可用：请重启应用')
      return
    }
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    const timer = window.setTimeout(() => {
      if (searchMode === 'file') {
        api
          .searchFiles(root, trimmedQuery)
          .then((result) => {
            if (seq !== searchSeqRef.current) return
            if (result.ok) setSearch({ items: result.items, truncated: Boolean(result.truncated) })
            else {
              setSearch(null)
              setSearchError(result.error)
            }
          })
          .catch((err) => {
            if (seq !== searchSeqRef.current) return
            setSearch(null)
            setSearchError(errorText(err))
          })
          .finally(() => {
            if (seq === searchSeqRef.current) setSearchLoading(false)
          })
      } else {
        api
          .searchContent(root, trimmedQuery)
          .then((result) => {
            if (seq !== searchSeqRef.current) return
            if (result.ok) {
              setContentSearch({ hits: result.hits, truncated: Boolean(result.truncated) })
            } else {
              setContentSearch(null)
              setSearchError(result.error)
            }
          })
          .catch((err) => {
            if (seq !== searchSeqRef.current) return
            setContentSearch(null)
            setSearchError(errorText(err))
          })
          .finally(() => {
            if (seq === searchSeqRef.current) setSearchLoading(false)
          })
      }
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchMode, trimmedQuery, root])

  // 搜索（行数）：回车确认条件后才扫描（2026-12-31，对齐 svn-git：输入中间态不自动扫）
  useEffect(() => {
    if (searchMode !== 'line') return
    const condition = lineSubmitted ? parseLineCondition(lineSubmitted.raw) : null
    if (!root || !condition) {
      searchSeqRef.current += 1
      setLineSearch(null)
      setSearchLoading(false)
      setSearchError(null)
      return
    }
    const api = agentBridge()
    if (!api?.searchLines) {
      setSearchError('文件搜索不可用：请重启应用')
      return
    }
    const seq = ++searchSeqRef.current
    setSearchLoading(true)
    setSearchError(null)
    api
      .searchLines(root, condition.operator, condition.value)
      .then((result) => {
        if (seq !== searchSeqRef.current) return
        if (result.ok) {
          setLineSearch({
            items: result.items,
            scanned: result.scanned,
            truncated: Boolean(result.truncated)
          })
        } else {
          setLineSearch(null)
          setSearchError(result.error)
        }
      })
      .catch((err) => {
        if (seq !== searchSeqRef.current) return
        setLineSearch(null)
        setSearchError(errorText(err))
      })
      .finally(() => {
        if (seq === searchSeqRef.current) setSearchLoading(false)
      })
  }, [searchMode, lineSubmitted, root])

  // 详情框拖动清理
  useEffect(() => {
    return () => {
      if (detailRafRef.current) window.cancelAnimationFrame(detailRafRef.current)
      document.body.classList.remove('work-files-resizing')
    }
  }, [])

  const clampDetailHeight = useCallback((height: number): number => {
    const host = filesRef.current
    const max = host
      ? Math.max(DETAIL_MIN_HEIGHT, Math.round(host.clientHeight * DETAIL_MAX_RATIO))
      : 900
    return Math.min(max, Math.max(DETAIL_MIN_HEIGHT, Math.round(height)))
  }, [])

  // 窗口缩放后把记住的高度夹回可用范围
  useEffect(() => {
    if (detailHeight === null) return
    const onResize = (): void =>
      setDetailHeight((prev) => (prev === null ? prev : clampDetailHeight(prev)))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [detailHeight, clampDetailHeight])

  const startDetailDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const el = detailRef.current
    if (!el) return
    event.preventDefault()
    const rect = el.getBoundingClientRect()
    const scale = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1
    const startH = el.offsetHeight
    detailDragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startH,
      scale,
      latest: startH
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 指针捕获不可用：仍按普通事件处理 */
    }
    setDetailResizing(true)
    document.body.classList.add('work-files-resizing')
  }

  const moveDetailDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = detailDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    // 往上拖变高（startY - clientY 为正）
    const next = clampDetailHeight(drag.startH + (drag.startY - event.clientY) / drag.scale)
    drag.latest = next
    if (detailRafRef.current) return
    detailRafRef.current = window.requestAnimationFrame(() => {
      detailRafRef.current = 0
      const el = detailRef.current
      const latest = detailDragRef.current?.latest
      if (el && latest !== undefined) {
        el.style.maxHeight = 'none'
        el.style.height = `${latest}px`
      }
    })
  }

  const endDetailDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = detailDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    detailDragRef.current = null
    if (detailRafRef.current) {
      window.cancelAnimationFrame(detailRafRef.current)
      detailRafRef.current = 0
    }
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    const final = clampDetailHeight(drag.latest)
    const el = detailRef.current
    if (el) {
      el.style.maxHeight = 'none'
      el.style.height = `${final}px`
    }
    setDetailHeight(final)
    saveDetailHeight(final)
    setDetailResizing(false)
    document.body.classList.remove('work-files-resizing')
  }

  const resetDetailHeight = (): void => {
    setDetailHeight(null)
    saveDetailHeight(null)
  }

  const counts = useMemo(() => fileChangeCounts(activeChanges), [activeChanges])
  /**
   * 文件页上下文条统一参数（2026-12-29）：
   * 轮次标签只放在工具栏的轮次选择器里（不在这里重复显示）；这里保留改动计数/累计/标记已处理。
   */
  /** 当前改动里有几个在工作区外（上下文条计数用；2026-12-30） */
  const changeOutsideCount = useMemo(() => {
    let count = 0
    for (const entry of changes.values()) {
      if (isOutsideWorkspace(entry.path, workspace)) count += 1
    }
    return count
  }, [changes, workspace])
  const contextBarProps = {
    variant: 'files' as const,
    taskActive,
    title: taskTitle,
    status: taskStatus,
    counts,
    totalCount: effectiveSource === 'vcs' ? undefined : allCounts.total,
    ...(effectiveSource === 'vcs'
      ? {
          changeLabel: '版本库改动',
          countsScopeTitle: `版本库改动（${vcsType === 'git' ? 'Git' : 'SVN'} 工作副本状态）：新增 ${counts.created} · 修改 ${counts.modified} · 删除 ${counts.deleted}（只读、不含未跟踪文件）`
        }
      : viewingSegment
        ? { changeLabel: '压缩前改动' }
        : {}),
    // 横幅关闭后的重开入口（2026-12-31）
    extraAction:
      segmentBarHidden && segmentSummaries.length > 0 ? (
        <button
          type="button"
          className="work-ctx-action"
          title="显示/隐藏对话记录切换（当前对话 / 压缩前对话）"
          onClick={() => setSegmentBarHidden(false)}
        >
          对话记录
        </button>
      ) : undefined,
    // 压缩前对话只读：不提供标记/取消操作（保留已处理 ✓ 状态展示；2026-12-30）
    onAck:
      effectiveSource === 'task' && taskActive && !viewingSegment && ackTargetRound > 0
        ? (): void => {
            if (activeTaskId) {
              void agentBridge()?.ackChanges?.({ id: activeTaskId, round: ackTargetRound })
            }
          }
        : undefined,
    acked: effectiveSource === 'task' && ackDone,
    outsideCount: effectiveSource === 'vcs' ? undefined : changeOutsideCount,
    // 已处理态按钮可点击取消最近一次处理（2026-12-30）
    onUnack:
      effectiveSource === 'task' && taskActive && !viewingSegment && ackDone && activeTaskId
        ? (): void => {
            void agentBridge()?.unackChanges?.({ id: activeTaskId })
          }
        : undefined,
    onShowTask: effectiveSource === 'vcs' ? undefined : showTask
  }
  const segmentBar =
    segmentSummaries.length > 0 && (!segmentBarHidden || viewingSegment) ? (
      <div className="task-segment-bar" role="tablist" aria-label="对话记录">
        <span className="task-segment-bar-label">对话记录</span>
        {segmentTabs.map((tab) => {
          const active =
            segmentView === tab.index ||
            (segmentView === null && tab.index === currentSegmentIndex)
          return (
            <button
              key={tab.index}
              type="button"
              role="tab"
              aria-selected={active}
              className={`task-segment-tab${active ? ' active' : ''}`}
              title={
                tab.index === currentSegmentIndex
                  ? '当前对话：可继续对话、继续压缩'
                  : '查看压缩前对话（只读回看）'
              }
              onClick={() => void switchSegment(tab.index)}
            >
              {tab.label}
            </button>
          )
        })}
        {segmentLoading ? <span className="task-segment-note">读取中…</span> : null}
        {viewingSegment ? null : (
          <button
            type="button"
            className="task-segment-close"
            title="关闭对话记录（工具栏「对话记录」可再次显示）"
            aria-label="关闭对话记录"
            onClick={() => setSegmentBarHidden(true)}
          >
            ×
          </button>
        )}
      </div>
    ) : null
  const filtering = filters.size > 0
  /** 「仅看改动」生效：没选具体类型时平铺列出全部改动 */
  const showingChangesAll = onlyChanges && !filtering
  /** 改动平铺视图（选中具体改动类型 或 仅看改动）；版本库模式默认目录浏览，筛选/仅看改动才列改动（2026-12-31） */
  const changesView = filtering || showingChangesAll
  const lineActive = searchMode === 'line'
  const searching = !lineActive && trimmedQuery.length > 0
  const matched = useMemo(() => listChangedFiles(activeChanges, filters), [activeChanges, filters])
  // 仅看改动时按工作区拆两段（2026-12-30）：工作区内正常展示，工作区外单独分区并标「工作区外」
  // 版本库改动只识别工作区范围，不拆（2026-12-31）
  const outsidePaths = useMemo(() => {
    const set = new Set<string>()
    if (effectiveSource === 'vcs') return set
    for (const entry of matched) {
      if (isOutsideWorkspace(entry.path, workspace)) set.add(entry.path)
    }
    return set
  }, [matched, workspace, effectiveSource])
  const insideMatched = useMemo(
    () => matched.filter((entry) => !outsidePaths.has(entry.path)),
    [matched, outsidePaths]
  )
  const outsideMatched = useMemo(
    () => matched.filter((entry) => outsidePaths.has(entry.path)),
    [matched, outsidePaths]
  )
  const insideFlatItems = useMemo(() => itemsFromChanges(insideMatched), [insideMatched])
  const outsideFlatItems = useMemo(() => itemsFromChanges(outsideMatched), [outsideMatched])
  const dirItems = useMemo(() => {
    // 隐藏文件开关关闭（默认）：不显示 . 开头的文件和目录（对齐 svn-git）
    const visible = showHidden ? entries : entries.filter((entry) => !entry.name.startsWith('.'))
    // 版本库模式：不用任务改动角标，改用版本库状态角标（含干净 ✓；2026-12-31）
    const base =
      effectiveSource === 'vcs'
        ? itemsFromEntries(visible, rel, EMPTY_CHANGES)
        : itemsFromEntries(visible, rel, viewChanges)
    return applyVcsBadges(base)
  }, [entries, rel, viewChanges, showHidden, effectiveSource, applyVcsBadges])
  // 文件夹大小（2026-12-27，对齐 svn-git）：浏览目录时对当前目录里的文件夹异步统计（树视图不显示）
  const dirSizeActive = !changesView && !searching && !(lineActive && lineQuery.trim().length > 0)
  const dirPaths = useMemo(
    () =>
      dirSizeActive
        ? dirItems.filter((item) => item.isDir && !item.linkBroken).map((item) => item.rel)
        : [],
    [dirItems, dirSizeActive]
  )
  const dirSizes = useDirSizes({
    workspace: root,
    dirs: dirPaths,
    resetKey: `${root}|${rel}|${showHidden ? 'h' : 'n'}`,
    forceKey: treeKey
  })
  const changeTree = useMemo(() => buildChangeTree(insideMatched), [insideMatched])
  const outsideTree = useMemo(() => buildChangeTree(outsideMatched), [outsideMatched])
  const searchItems = useMemo(
    () => itemsFromSearch(search?.items ?? [], viewChanges),
    [search, viewChanges]
  )
  const searchTree = useMemo(() => buildItemTree(searchItems), [searchItems])
  /** 行数搜索结果 → 树（2026-12-31，对齐 svn-git：行数结果固定树视图，行尾显示「N 行」） */
  const lineItems = useMemo<FileItem[]>(() => {
    if (!lineSearch) return []
    return lineSearch.items.map((item) => {
      const index = item.rel.lastIndexOf('/')
      const change = viewChanges.get(item.rel)
      return {
        rel: item.rel,
        name: item.name,
        dir: index >= 0 ? item.rel.slice(0, index) : '',
        isDir: false,
        size: item.size,
        mtime: item.mtime,
        lineCount: item.lines,
        ...(change ? { change } : {})
      }
    })
  }, [lineSearch, viewChanges])
  const lineTree = useMemo(() => buildItemTree(lineItems), [lineItems])
  // 行数条件提交后自动切树视图（对齐 svn-git；不写 localStorage，不覆盖用户视图偏好；2026-12-31）
  useEffect(() => {
    if (lineActive && lineSubmitted && submittedCondition) setView('tree')
  }, [lineActive, lineSubmitted, submittedCondition])
  /** 当前路径面包屑（2026-12-31）：始终显示当前目录的完整绝对路径分段（工作区内外一致） */
  const absPathInfo = useMemo(() => {
    if (!currentAbs) {
      return { rootLabel: '', items: [] as Array<{ label: string; abs: string }> }
    }
    const drive = /^[a-zA-Z]:/.test(currentAbs) ? currentAbs.slice(0, 2) : ''
    const rest = drive ? currentAbs.slice(2) : currentAbs
    const items: Array<{ label: string; abs: string }> = []
    let acc = drive ? `${drive}/` : '/'
    for (const seg of rest.split('/').filter(Boolean)) {
      acc = joinAbsPath(acc, seg)
      items.push({ label: seg, abs: acc })
    }
    return { rootLabel: drive ? `${drive}/` : '/', items }
  }, [browseRoot, currentAbs])
  /** 淡色「上次路径」：仅当上次路径是当前路径的下级时接在后面（可点切回；2026-12-31） */
  const fadedCrumbs = useMemo(() => {
    if (!previousAbs || !currentAbs) return [] as Array<{ label: string; abs: string }>
    if (previousAbs === currentAbs || !isPathInside(currentAbs, previousAbs)) return []
    const suffix = relativeInside(currentAbs, previousAbs)
    if (!suffix) return []
    const out: Array<{ label: string; abs: string }> = []
    let acc = currentAbs
    for (const seg of suffix.split('/').filter(Boolean)) {
      acc = joinAbsPath(acc, seg)
      out.push({ label: seg, abs: acc })
    }
    return out
  }, [previousAbs, currentAbs])

  const toggleChip = useCallback((key: string): void => {
    if (key === 'all') {
      setFilters(new Set())
      setOnlyChanges(false)
      // 回到目录浏览：恢复用户偏好的视图（自动默认的树视图不落盘，不覆盖浏览偏好）
      setView(loadView())
      return
    }
    setOnlyChanges(false)
    setFilters((previous) => {
      const next = new Set(previous)
      const kind = key as FileChangeStatus
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
  }, [])

  /** 「仅看改动」：点亮 = 平铺全部改动；再点一次回到目录浏览（选中具体类型时点击 = 切回全部改动） */
  const toggleOnlyChanges = useCallback((): void => {
    if (showingChangesAll) {
      setOnlyChanges(false)
      setView(loadView())
      return
    }
    setFilters(new Set())
    setOnlyChanges(true)
  }, [showingChangesAll])

  /** 目录角标点击定位（2026-12-31，对齐 svn-git locateBadge）：跳到该目录子树里最近修改的该状态条目，
   *  连续点击同一角标轮转到下一个；进入所在目录并选中（展开详情） */
  const handleVcsBadgeClick = useCallback(
    (item: FileItem, code: string): void => {
      if (!item.isDir || code === 'I') return
      const candidates = vcsLocateCandidates(vcsEntries ?? [], item.rel, code)
      if (candidates.length === 0) {
        setNotice(`目录里没有找到状态为 ${code} 的改动文件`)
        return
      }
      const index = nextLocateIndex(locateIdxRef.current, `${item.rel}::${code}`, candidates.length)
      const target = candidates[index]
      if (!target) return
      const parent = target.path.includes('/') ? target.path.slice(0, target.path.lastIndexOf('/')) : ''
      setFilters(new Set())
      setOnlyChanges(false)
      setNotice(null)
      setMultiSelected(new Set())
      multiMetaRef.current.clear()
      lastClickedRef.current = target.path
      setRel(parent)
      selectWithDetail(target.path)
      setLocateFlash(target.path)
      if (locateFlashTimerRef.current !== null) window.clearTimeout(locateFlashTimerRef.current)
      locateFlashTimerRef.current = window.setTimeout(() => {
        locateFlashTimerRef.current = null
        setLocateFlash(null)
      }, 1600)
    },
    [vcsEntries, setRel]
  )

  // 定位后把目标条目滚到视野中间（等待所在目录渲染出来；2026-12-31）
  useEffect(() => {
    if (!locateFlash || changesView) return
    const el = filesRef.current?.querySelector(`[data-rel="${CSS.escape(locateFlash)}"]`)
    if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [locateFlash, rel, entries, changesView])

  /** 点击选择（2026-12-31）：普通点击=单选；Ctrl/Cmd 点击=切换多选；Shift 点击=范围选（按当前视图顺序） */
  const handleSelectWithEvent = useCallback(
    (item: FileItem, event: ReactMouseEvent, ordered: FileItem[]): void => {
      const modifier = event.ctrlKey || event.metaKey
      if (event.shiftKey && ordered.length > 0) {
        const anchorRel = lastClickedRef.current ?? selected
        const anchorIndex = anchorRel ? ordered.findIndex((entry) => entry.rel === anchorRel) : -1
        const currentIndex = ordered.findIndex((entry) => entry.rel === item.rel)
        if (anchorIndex >= 0 && currentIndex >= 0) {
          const from = Math.min(anchorIndex, currentIndex)
          const to = Math.max(anchorIndex, currentIndex)
          const picked = ordered.slice(from, to + 1)
          const next = new Set<string>()
          for (const entry of picked) {
            next.add(entry.rel)
            multiMetaRef.current.set(entry.rel, {
              name: entry.name,
              isDir: entry.isDir,
              ...(entry.deleted ? { deleted: true } : {})
            })
          }
          setMultiSelected(next)
          setSelected(item.rel)
          setDetailRel(null)
          if (!lastClickedRef.current) lastClickedRef.current = item.rel
          return
        }
      }
      if (modifier || (event.shiftKey && ordered.length === 0)) {
        // Ctrl/Cmd 点击（树视图无顺序信息时 Shift 也按切换处理）：切换该项多选状态
        const next = new Set(multiSelected)
        // 之前是一次普通单击（selected 有值、多选集合还空）：把当前单选一并并入多选
        // （普通点 A 再 Ctrl 点 B → A、B 两项都选中；2026-12-31）
        if (next.size === 0 && selected && selected !== item.rel) {
          next.add(selected)
          const selectedItem = ordered.find((entry) => entry.rel === selected)
          multiMetaRef.current.set(
            selected,
            selectedItem
              ? {
                  name: selectedItem.name,
                  isDir: selectedItem.isDir,
                  ...(selectedItem.deleted ? { deleted: true } : {})
                }
              : { name: selected.slice(selected.lastIndexOf('/') + 1), isDir: false }
          )
        }
        if (next.has(item.rel)) {
          next.delete(item.rel)
          multiMetaRef.current.delete(item.rel)
        } else {
          next.add(item.rel)
          multiMetaRef.current.set(item.rel, {
            name: item.name,
            isDir: item.isDir,
            ...(item.deleted ? { deleted: true } : {})
          })
          lastClickedRef.current = item.rel
        }
        setMultiSelected(next)
        setDetailRel(null)
        if (next.has(item.rel)) setSelected(item.rel)
        else if (selected === item.rel) setSelected(Array.from(next)[0] ?? null)
        return
      }
      // 普通点击：清多选，保持原选择逻辑
      setMultiSelected(new Set())
      multiMetaRef.current.clear()
      lastClickedRef.current = item.rel
      if (item.isDir) {
        if (item.change) selectWithDetail(item.rel)
        return
      }
      selectWithDetail(item.rel)
    },
    [selected, multiSelected, selectWithDetail]
  )

  const handlers: FileViewHandlers = {
    selected,
    multiSelected,
    onSelectWithEvent: handleSelectWithEvent,
    onVcsBadgeClick: handleVcsBadgeClick,
    onSelect: (item: FileItem) => selectWithDetail(item.rel),
    onOpenDir: (item: FileItem) => {
      setSelected(null)
      setDetailRel(null)
      setNotice(null)
      setRel(item.rel)
    },
    onOpenFile: (item: FileItem) => openPreview(item.rel),
    onContextMenu: (item: FileItem, x: number, y: number) => {
      // 多选（2026-12-31，对齐 svn-git）：右键已选中的某项且 >1 项 → 菜单作用于整个集合；
      // 右键集合外的项 → 清空多选、只作用该项
      let multi: Array<{ rel: string; name: string; isDir: boolean }> | undefined
      if (multiSelected.size > 1 && multiSelected.has(item.rel)) {
        multi = Array.from(multiSelected).map((rel) => {
          const meta = multiMetaRef.current.get(rel)
          return {
            rel,
            name: meta?.name ?? rel.slice(rel.lastIndexOf('/') + 1),
            isDir: meta?.isDir ?? false
          }
        })
      } else if (multiSelected.size > 0) {
        setMultiSelected(new Set())
        multiMetaRef.current.clear()
      }
      // 右键即选中该项（多选集合内右键保留整批高亮；右键不弹详情面板、已有面板收起；2026-12-31）
      setSelected(item.rel)
      setDetailRel(null)
      lastClickedRef.current = item.rel
      setFileMenu({
        kind: 'item',
        rel: item.rel,
        name: item.name,
        isDir: item.isDir,
        disabled: Boolean(item.deleted),
        ...(multi ? { multi } : {}),
        x,
        y
      })
    }
  }

  let body: ReactElement
  if (workspaceLoading) {
    body = <div className="work-files-state">正在解析工作区…</div>
  } else if (workspaceError) {
    body = <div className="work-files-state error">{workspaceError}</div>
  } else if (!workspace) {
    body = <div className="work-files-state">还没有可浏览的工作区。</div>
  } else if (lineActive && lineQuery.trim().length > 0) {
    // 行数模式：输入了阈值才接管主列表区；空输入时照常浏览当前目录（2026-12-27）
    // 输入有效条件后还要按回车才扫描（2026-12-31 对齐 svn-git）
    if (!lineCondition) {
      body = <div className="work-files-state">{LINE_INPUT_HINT}</div>
    } else if (!lineSubmitted) {
      body = <div className="work-files-state">{LINE_ENTER_HINT}</div>
    } else if (searchError) {
      body = <div className="work-files-state error">{searchError}</div>
    } else if (searchLoading && !lineSearch) {
      body = <div className="work-files-state">正在按行数扫描…</div>
    } else if (!lineSearch || lineSearch.items.length === 0) {
      body = (
        <div className="work-files-state">
          {searchLoading ? '正在按行数扫描…' : '没有符合条件的文件。'}
        </div>
      )
    } else {
      body = (
        <ItemTree
          nodes={lineTree}
          workspace={root}
          selected={selected}
          onSelectFile={(item) => selectWithDetail(item.rel)}
          onOpenFile={(item) => openPreview(item.rel)}
        />
      )
    }
  } else if (searching) {
    const current = searchMode === 'file' ? search : contentSearch
    if (searchError) {
      body = <div className="work-files-state error">{searchError}</div>
    } else if (searchLoading && !current) {
      body = <div className="work-files-state">正在搜索…</div>
    } else if (searchMode === 'file') {
      if (!search || search.items.length === 0) {
        body = (
          <div className="work-files-state">
            {searchLoading ? '正在搜索…' : `没有找到匹配「${trimmedQuery}」的文件。`}
          </div>
        )
      } else if (view === 'grid') {
        body = <FileGrid items={searchItems} flat workspace={root} {...handlers} />
      } else if (view === 'list') {
        body = <FileList items={searchItems} flat workspace={root} {...handlers} />
      } else {
        body = (
          <ItemTree
            nodes={searchTree}
            workspace={root}
            selected={selected}
            onSelectFile={(item) => selectWithDetail(item.rel)}
            onOpenFile={(item) => openPreview(item.rel)}
          />
        )
      }
    } else if (!contentSearch || contentSearch.hits.length === 0) {
      body = (
        <div className="work-files-state">
          {searchLoading ? '正在搜索…' : `没有找到包含「${trimmedQuery}」的内容。`}
        </div>
      )
    } else {
      body = (
        <ContentHitsView
          hits={contentSearch.hits}
          query={trimmedQuery}
          selected={selected}
          changes={changes}
          onSelect={selectWithDetail}
          onOpen={openPreview}
        />
      )
    }
  } else if (changesView) {
    if (effectiveSource === 'vcs' && vcsLoading && vcsEntries === null) {
      body = <div className="work-files-state">正在读取版本库改动…</div>
    } else if (effectiveSource === 'vcs' && vcsError) {
      body = (
        <div className="work-files-state error">
          <span>{vcsError}</span>
          <button type="button" className="work-files-tool" onClick={() => setVcsTick((v) => v + 1)}>
            重试
          </button>
        </div>
      )
    } else if (matched.length === 0) {
      body = (
        <div className="work-files-state">
          {filters.size > 0
            ? '没有符合筛选条件的改动文件。'
            : effectiveSource === 'vcs'
              ? vcsLoading
                ? '正在读取版本库改动…'
                : (
                    <span className="work-files-clean-state">
                      <span className="work-files-clean-mark" aria-hidden="true">
                        ✓
                      </span>
                      工作区没有改动
                    </span>
                  )
              : '本任务没有改动任何文件（点「全部」浏览工作区）。'}
        </div>
      )
    } else if (outsideMatched.length === 0) {
      // 全部在工作区内：保持原样单段展示
      if (view === 'grid') {
        body = (
          <FileGrid
            items={insideFlatItems}
            flat
            workspace={workspace}
            {...handlers}
            onOpenFile={(item) => openTaskChangeFile(item.rel)}
          />
        )
      } else if (view === 'list') {
        body = (
          <FileList
            items={insideFlatItems}
            flat
            workspace={workspace}
            {...handlers}
            onOpenFile={(item) => openTaskChangeFile(item.rel)}
          />
        )
      } else {
        body = (
          <ChangeTree
            nodes={changeTree}
            selected={selected}
            onSelectFile={selectWithDetail}
            onOpenFile={openTaskChangeFile}
          />
        )
      }
    } else {
      // 有工作区外改动：分「任务工作区内 / 工作区外」两段（2026-12-30）
      const renderSectionView = (
        items: typeof insideFlatItems,
        tree: typeof changeTree
      ): ReactElement => {
        if (view === 'grid') {
          return (
            <FileGrid
              items={items}
              flat
              workspace={workspace}
              {...handlers}
              onOpenFile={(item) => openTaskChangeFile(item.rel)}
              />
          )
        }
        if (view === 'list') {
          return (
            <FileList
              items={items}
              flat
              workspace={workspace}
              {...handlers}
              onOpenFile={(item) => openTaskChangeFile(item.rel)}
              />
          )
        }
        return (
          <ChangeTree
            nodes={tree}
            selected={selected}
            onSelectFile={selectWithDetail}
            onOpenFile={openTaskChangeFile}
          />
        )
      }
      body = (
        <div className="work-files-change-sections pui-scroll">
          {insideMatched.length > 0 ? (
            <div className="work-files-change-section">
              <div className="work-files-change-section-head">
                <span className="work-files-change-section-title">
                  任务工作区内（{insideMatched.length}）
                </span>
              </div>
              {renderSectionView(insideFlatItems, changeTree)}
            </div>
          ) : null}
          <div className="work-files-change-section is-outside">
            <div
              className="work-files-change-section-head"
              title={`不在当前任务工作区（${workspace}）`}
            >
              <span className="work-files-change-section-title">
                工作区外（{outsideMatched.length}）
              </span>
              <span className="work-files-change-section-hint">
                不在当前任务工作区（{workspace}）
              </span>
            </div>
            {renderSectionView(outsideFlatItems, outsideTree)}
          </div>
        </div>
      )
    }
  } else if (listingLoading && entries.length === 0) {
    body = <div className="work-files-state">正在读取目录…</div>
  } else if (listingError) {
    body = (
      <div className="work-files-state error">
        <span>{listingError}</span>
        <button type="button" className="work-files-tool" onClick={onRefresh}>
          重试
        </button>
      </div>
    )
  } else if (dirItems.length === 0 && entries.length > 0 && !showHidden) {
    body = (
      <div className="work-files-state">这个文件夹里只有隐藏文件（点「隐藏文件」可显示）。</div>
    )
  } else if (dirItems.length === 0) {
    body = <div className="work-files-state">这个文件夹是空的。</div>
  } else if (view === 'grid') {
    body = (
      <FileGrid
        items={dirItems}
        workspace={root}
        dirSizes={dirSizes}
        flashRel={locateFlash}
        {...handlers}
      />
    )
  } else if (view === 'list') {
    body = (
      <FileList
        items={dirItems}
        workspace={root}
        dirSizes={dirSizes}
        flashRel={locateFlash}
        {...handlers}
      />
    )
  } else {
    body = (
      <DirTree
        key={`${root}|${treeKey}|${showHidden ? 'h' : 'n'}`}
        items={dirItems}
        workspace={root}
        changes={effectiveSource === 'vcs' ? EMPTY_CHANGES : viewChanges}
        showHidden={showHidden}
        handlers={handlers}
        decorate={effectiveSource === 'vcs' ? applyVcsBadges : undefined}
        flashRel={locateFlash}
      />
    )
  }

  // 会话区（与任务标签同一套左栏）：点会话切到对应任务 → 文件视图跟到它的工作区文件夹
  const sidebar = (
    <TaskSidebar
      activeId={activeTaskId || undefined}
      compose={false}
      onNew={() => onNewTask?.()}
      onSelect={(id) => void selectTask(id)}
      onError={(message) => {
        if (message) setNotice(message)
      }}
      onUseWorkspace={onUseWorkspace}
      onNewTaskWithWorkspace={onNewTaskWithWorkspace}
    />
  )

  // 预览 / 编辑模式：替换右侧文件区（左侧会话区保留；返回按钮在预览顶栏右上角）
  if (previewRel && root) {
    return (
      <div className="task-layout">
        {sidebar}
        <div className="task-main">
          <div className="work-files" ref={filesRef}>
            <TaskContextBar {...contextBarProps} />
            {segmentBar}
            <FilePreview
              key={`${root}|${previewRel}`}
              workspace={root}
              rel={previewRel}
              change={viewChanges.get(previewRel)}
              onClose={() => setPreviewRel(null)}
              onSaved={handlePreviewSaved}
              onDirtyChange={handlePreviewDirty}
              onOpenExternal={openFile}
              onShowInTask={showTaskAtStep}
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="task-layout">
      {sidebar}
      <div className="task-main">
        <div
          className={`work-files${dropActive ? ' work-files-drop-active' : ''}`}
          ref={filesRef}
          onDragEnter={onFilesDragEnter}
          onDragOver={onFilesDragOver}
          onDragLeave={onFilesDragLeave}
          onDrop={onFilesDrop}
        >
          {dropActive ? (
            <div className="work-files-drop-hint">
              松开：复制到 {rel || '工作区根目录'}
            </div>
          ) : null}
          <TaskContextBar {...contextBarProps} />
          {segmentBar}
          <header className="work-files-bar">
            <div className="work-files-tools">
              <div className="work-files-group" role="group" aria-label="目录导航">
                <button
                  type="button"
                  className={`work-files-tool${browseRoot !== null ? ' work-files-tool-return' : ''}`}
                  title={workspace ? `回到工作区根目录（${workspace}）` : '回到工作区根目录'}
                  disabled={!workspace || (browseRoot === null && !rel)}
                  onClick={goWorkspace}
                >
                  <IconHome />
                  工作区
                </button>
                <button
                  type="button"
                  className="work-files-tool"
                  title={showHidden ? '隐藏以 . 开头的文件和文件夹' : '显示以 . 开头的隐藏文件和文件夹'}
                  onClick={toggleShowHidden}
                >
                  {showHidden ? <IconEye /> : <IconEyeClosed />}
                  隐藏文件
                </button>
              </div>
              {taskActive && effectiveSource === 'task' && rounds.length > 0 ? (
                <div className="work-files-group work-files-round-group" role="group" aria-label="轮次">
                  <div className="work-files-round-wrap">
                    <button
                      type="button"
                      className="work-files-tool work-files-round-btn"
                      aria-haspopup="menu"
                      aria-expanded={roundMenuOpen}
                      title="按用户轮次查看改动：标签显示输入前 16 字，悬浮看完整输入"
                      onClick={() => setRoundMenuOpen((open) => !open)}
                    >
                      {showingAllRounds ? (
                        <span className="work-files-round-text">全部轮次</span>
                      ) : showingPendingRounds ? (
                        <span className="work-files-round-text">
                          本轮次（{pendingTotal} 个文件）
                        </span>
                      ) : selectedBatch ? (
                        <RoundInputTip
                          className="work-files-round-text"
                          round={selectedBatch.toRound}
                          input=""
                          entries={selectedBatch.rounds.map((item) => ({
                            round: item.round,
                            input: item.input,
                            startedAt: item.startedAt
                          }))}
                        >
                          {`已处理批次 ${selectedBatch.index} · ${batchRangeText(
                            selectedBatch.fromRound,
                            selectedBatch.toRound
                          )}`}
                        </RoundInputTip>
                      ) : selectedRound ? (
                        <RoundInputTip
                          className="work-files-round-text"
                          round={selectedRound.round}
                          input={selectedRound.input}
                          startedAt={selectedRound.startedAt}
                        >
                          {roundText(selectedRound)}
                        </RoundInputTip>
                      ) : (
                        <span className="work-files-round-text">已处理完</span>
                      )}
                      <span className="work-files-round-caret" aria-hidden="true">
                        ▾
                      </span>
                    </button>
                    {roundMenuOpen ? (
                      <>
                        <div
                          className="work-files-round-mask"
                          onClick={() => setRoundMenuOpen(false)}
                        />
                        <div className="work-files-round-menu" role="menu" aria-label="选择轮次">
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={showingAllRounds}
                            className={`work-files-round-item${showingAllRounds ? ' active' : ''}`}
                            onClick={() => chooseRound('all')}
                          >
                            <span className="work-files-round-item-main">全部轮次</span>
                            <span className="work-files-round-item-meta">
                              <span className="work-files-round-count">{allCounts.total}</span>
                            </span>
                          </button>
                          {pendingRoundItems.length > 0 ? (
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={showingPendingRounds}
                              className={`work-files-round-item${
                                showingPendingRounds ? ' active' : ''
                              }`}
                              onClick={() => chooseRound('pending')}
                            >
                              <span className="work-files-round-item-main">本轮次（未处理）</span>
                              <span className="work-files-round-item-meta">
                                <span className="work-files-round-count">{pendingTotal}</span>
                              </span>
                            </button>
                          ) : null}
                          {/* 已处理批次（2026-12-29）：每次点「标记本轮已处理」一个批次；批次头点选看合并改动 */}
                          {batchGroups.map((group) => {
                            const batchActive = batchSel === group.index
                            return (
                              <div className="work-files-round-batch" key={group.index}>
                                <button
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={batchActive}
                                  className={`work-files-round-item work-files-round-batch-head${
                                    batchActive ? ' active' : ''
                                  }`}
                                  onClick={() => chooseBatch(group.index)}
                                >
                                  <RoundInputTip
                                    className="work-files-round-item-main"
                                    round={group.toRound}
                                    prefer="right"
                                    input=""
                                    entries={group.rounds.map((item) => ({
                                      round: item.round,
                                      input: item.input,
                                      startedAt: item.startedAt
                                    }))}
                                  >
                                    {`已处理 ${group.index} · ${batchRangeText(
                                      group.fromRound,
                                      group.toRound
                                    )}`}
                                    {group.at > 0 ? ` · ${formatBatchTime(group.at)}` : ''}
                                  </RoundInputTip>
                                  <span className="work-files-round-item-meta">
                                    <span className="work-files-round-acked">已处理</span>
                                    <span className="work-files-round-count">
                                      {group.counts.total}
                                    </span>
                                  </span>
                                </button>
                                {group.rounds.map((item) => {
                                  const roundActive =
                                    !showingAllRounds &&
                                    !selectedBatch &&
                                    selectedRound?.round === item.round
                                  return (
                                    <button
                                      key={item.round}
                                      type="button"
                                      role="menuitemradio"
                                      aria-checked={roundActive}
                                      className={`work-files-round-item work-files-round-item-child${
                                        roundActive ? ' active' : ''
                                      }`}
                                      onClick={() => chooseRound(item.round)}
                                    >
                                      <RoundInputTip
                                        className="work-files-round-item-main"
                                        round={item.round}
                                        prefer="right"
                                        input={item.input}
                                        startedAt={item.startedAt}
                                      >
                                        {roundText(item)}
                                      </RoundInputTip>
                                      <span className="work-files-round-item-meta">
                                        <span className="work-files-round-count">
                                          {item.counts.total}
                                        </span>
                                      </span>
                                    </button>
                                  )
                                })}
                              </div>
                            )
                          })}
                          {/* 未处理轮次（round > ackedRound） */}
                          {rounds
                            .filter((item) => item.round > ackedRound)
                            .map((item) => {
                              const active =
                                !showingAllRounds &&
                                !selectedBatch &&
                                selectedRound?.round === item.round
                              return (
                                <button
                                  key={item.round}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  className={`work-files-round-item${active ? ' active' : ''}`}
                                  onClick={() => chooseRound(item.round)}
                                >
                                  <RoundInputTip
                                    className="work-files-round-item-main"
                                    round={item.round}
                                    prefer="right"
                                    input={item.input}
                                    startedAt={item.startedAt}
                                  >
                                    {roundText(item)}
                                  </RoundInputTip>
                                  <span className="work-files-round-item-meta">
                                    <span className="work-files-round-count">
                                      {item.counts.total}
                                    </span>
                                  </span>
                                </button>
                              )
                            })}
                        </div>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {taskActive || vcsAvailable ? (
                <div className="work-files-group" role="group" aria-label="变更筛选">
                  {vcsAvailable ? (
                    <>
                      {taskActive ? (
                        <button
                          type="button"
                          className={`work-files-tool${effectiveSource === 'task' ? ' active' : ''}`}
                          title="AI 改动：仅统计本任务里 edit_file / write_file / delete_path 成功执行的改动"
                          onClick={() => setChangeSource('task')}
                        >
                          AI 改动
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`work-files-tool${effectiveSource === 'vcs' ? ' active' : ''}`}
                        title={`版本库改动（${vcsType === 'git' ? 'Git' : 'SVN'}）：只读查询工作区工作副本的修改文件（不联网、不含未跟踪/忽略文件）${
                          vcsLoading ? ' · 正在读取…' : ''
                        }`}
                        onClick={() => {
                          if (effectiveSource === 'vcs') {
                            if (!taskActive) {
                              setChangeSource('task')
                              return
                            }
                            // 再次点击：重新读取版本库状态（2026-12-31）
                            setVcsTick((value) => value + 1)
                            return
                          }
                          setFilters(new Set())
                          setOnlyChanges(false)
                          setChangeSource('vcs')
                          // 切入版本库模式时刷新一次，保证拿到最新工作副本状态（2026-12-31）
                          setVcsTick((value) => value + 1)
                        }}
                      >
                        版本库改动
                        <span className="work-files-tool-num">
                          {vcsType === 'git' ? 'Git' : 'SVN'}
                        </span>
                        {vcsLoading ? (
                          <span
                            className="work-files-tool-spinner"
                            title="正在读取版本库状态"
                            aria-label="正在读取版本库状态"
                          />
                        ) : (
                          <span
                            className="work-files-tool-num"
                            title={`版本库改动 ${vcsTotal} 个文件（不含未跟踪/忽略文件）`}
                          >
                            {vcsTotal}
                          </span>
                        )}
                      </button>
                    </>
                  ) : null}
                  {taskActive || effectiveSource === 'vcs' ? (
                    <>
                      {FILTER_DEFS.map((def) => {
                        const count =
                          def.key === 'all'
                            ? counts.total
                            : def.key === 'modified'
                              ? counts.modified
                              : def.key === 'created'
                                ? counts.created
                                : counts.deleted
                        const active = def.key === 'all' ? !changesView : filters.has(def.key)
                        const filterTitle =
                          effectiveSource === 'vcs'
                            ? `${def.label}：${count} 个文件（可多选；当前为版本库改动，不含未跟踪文件）`
                            : `${def.label}：${count} 个文件（可多选；仅统计本任务里 edit_file / write_file / delete_path 成功执行的改动）`
                        return (
                          <button
                            key={def.key}
                            type="button"
                            className={`work-files-tool${active ? ' active' : ''}`}
                            title={filterTitle}
                            onClick={() => toggleChip(def.key)}
                          >
                            {def.key === 'modified' ? (
                              <IconDiff />
                            ) : def.key === 'created' ? (
                              <IconPlus />
                            ) : def.key === 'deleted' ? (
                              <IconClean />
                            ) : null}
                            {def.label}
                            <span className="work-files-tool-num">{count}</span>
                          </button>
                        )
                      })}
                      <button
                        type="button"
                        className={`work-files-tool${showingChangesAll ? ' active' : ''}`}
                        title={
                          effectiveSource === 'vcs'
                            ? `仅看改动：平铺列出工作区的版本库改动文件（修改 ${counts.modified} · 新增 ${counts.created} · 删除 ${counts.deleted}，不含未跟踪/未版本化）；再点一次回到目录浏览`
                            : `仅看改动：平铺列出本任务改动的全部文件（新增 ${counts.created} · 修改 ${counts.modified} · 删除 ${counts.deleted}）；再点一次回到目录浏览`
                        }
                        onClick={toggleOnlyChanges}
                      >
                        仅看改动
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
              <div className="work-files-group" role="group" aria-label="视图切换">
                {VIEW_DEFS.map((def) => (
                  <button
                    key={def.key}
                    type="button"
                    className={`work-files-tool${view === def.key ? ' active' : ''}`}
                    onClick={() => chooseView(def.key)}
                  >
                    {def.key === 'list' ? (
                      <IconList />
                    ) : def.key === 'tree' ? (
                      <IconTree />
                    ) : (
                      <IconGrid />
                    )}
                    {def.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="work-files-bar-right">
              <div className="work-files-search" ref={modeWrapRef}>
                <button
                  type="button"
                  className="work-files-search-mode"
                  title="切换搜索范围：文件名 / 文件内容 / 行数"
                  aria-haspopup="menu"
                  aria-expanded={modeMenuOpen}
                  onClick={() => setModeMenuOpen((open) => !open)}
                >
                  {searchModeLabel(searchMode)}
                  <span className="work-files-search-mode-caret" aria-hidden="true">
                    ▾
                  </span>
                </button>
                {modeMenuOpen ? (
                  <div className="work-files-search-mode-menu" role="menu" aria-label="搜索范围">
                    {SEARCH_MODES.map((item) => {
                      const on = item.key === searchMode
                      return (
                        <button
                          key={item.key}
                          type="button"
                          role="menuitemradio"
                          aria-checked={on}
                          className={`work-files-search-mode-item${on ? ' active' : ''}`}
                          onClick={() => chooseSearchMode(item.key)}
                        >
                          <span className="work-files-search-mode-check" aria-hidden="true">
                            {on ? '✓' : ''}
                          </span>
                          <span className="work-files-search-mode-label">{item.label}</span>
                          <span className="work-files-search-mode-desc">{item.desc}</span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
                <span className="work-files-search-icon" aria-hidden="true">
                  <IconSearch size={14} />
                </span>
                <input
                  type="text"
                  className="work-files-search-input"
                  placeholder={searchModePlaceholder(searchMode)}
                  aria-label="搜索"
                  spellCheck={false}
                  value={lineActive ? lineQuery : query}
                  onChange={(event) => {
                    if (lineActive) {
                      const next = sanitizeLineQuery(event.target.value)
                      setLineQuery(next)
                      // 清空输入 → 退出行数结果（回到目录浏览）；其它输入改动要回车才重新扫描（2026-12-31）
                      if (next.trim() === '') setLineSubmitted(null)
                      return
                    }
                    setQuery(event.target.value)
                  }}
                  onKeyDown={(event) => {
                    if (!lineActive) return
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                    event.preventDefault()
                    const condition = parseLineCondition(lineQuery)
                    // 每次回车都提交新对象（相同条件也重新扫描）；无效条件不搜索（上方显示输入提示）
                    setLineSubmitted(condition ? { raw: lineQuery, at: Date.now() } : null)
                  }}
                />
                {(lineActive ? lineQuery : query) ? (
                  <button
                    type="button"
                    className="work-files-search-clear"
                    aria-label="清空搜索"
                    title="清空搜索"
                    onClick={() => {
                      if (lineActive) {
                        setLineQuery('')
                        setLineSubmitted(null)
                      } else {
                        setQuery('')
                      }
                    }}
                  >
                    ×
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                className="work-files-tool"
                title="重新读取当前目录"
                onClick={onRefresh}
              >
                <IconRefresh />
                刷新
              </button>
              <button
                type="button"
                className="work-files-tool"
                title="在系统文件管理器中打开当前目录"
                disabled={!root}
                onClick={() => void openPath(toAbsPath(root, rel))}
              >
                <IconFolder size={14} />
                打开文件夹
              </button>
            </div>
          </header>

          <nav
            className={`work-files-crumbs${browseRoot !== null ? ' is-outside' : ''}`}
            aria-label="当前目录"
            onDoubleClick={(event) => {
              const target = event.target as HTMLElement | null
              if (target?.closest('button') || target?.closest('input')) return
              beginEditPath()
            }}
          >
            {absPathInfo.rootLabel ? (
              <>
                <span className="work-files-crumb-root" title={absPathInfo.rootLabel}>
                  {absPathInfo.rootLabel}
                </span>
                {absPathInfo.items.map((crumb, index) => (
                  <Fragment key={crumb.abs}>
                    <span className="work-files-crumb-sep">›</span>
                    <button
                      type="button"
                      className={`work-files-crumb${
                        index === absPathInfo.items.length - 1 ? ' current' : ''
                      }`}
                      title={crumb.abs}
                      onClick={() => navigateAbsolute(crumb.abs)}
                    >
                      {crumb.label}
                    </button>
                  </Fragment>
                ))}
              </>
            ) : null}
            {fadedCrumbs.map((crumb) => (
              <Fragment key={`prev:${crumb.abs}`}>
                <span className="work-files-crumb-sep work-files-crumb-prev-sep">›</span>
                <button
                  type="button"
                  className="work-files-crumb work-files-crumb-prev"
                  title={`上次路径：${crumb.abs}（点击切换）`}
                  onClick={() => navigateAbsolute(crumb.abs)}
                >
                  {crumb.label}
                </button>
              </Fragment>
            ))}
            {browseRoot !== null ? (
              <span className="work-files-outside-tag" title={`任务工作区：${workspace}`}>
                工作区外
              </span>
            ) : null}
            {pathEditing ? (
              <input
                ref={pathInputRef}
                className="work-files-path-input"
                value={pathInput}
                autoFocus
                spellCheck={false}
                aria-label="输入目录路径"
                placeholder="输入或粘贴路径，回车跳转"
                onChange={(event) => setPathInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commitPathInput()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    setPathEditing(false)
                  }
                }}
                onBlur={() => setPathEditing(false)}
              />
            ) : (
              <button
                type="button"
                className="work-files-path-edit"
                title="编辑路径（也可双击路径行）"
                aria-label="编辑路径"
                onClick={beginEditPath}
              >
                ✎
              </button>
            )}
          </nav>

          {notice ? (
            <div className="work-files-notice">
              <span>{notice}</span>
              <button type="button" aria-label="关闭提示" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
          ) : null}
          {lineActive && submittedCondition && lineSearch && !searchLoading ? (
            <div className="work-files-search-info">
              {lineConditionText(submittedCondition)} · 共 {lineSearch.items.length} 个文件 · 扫描{' '}
              {lineSearch.scanned} 个
              {lineSearch.truncated ? '（结果过多或超时，结果可能不完整）' : ''}
              {lineStale ? '（条件已改，按回车重新搜索）' : ''}
              <button
                type="button"
                className="work-files-search-exit"
                title="退出行数搜索（恢复上一个搜索模式与视图）"
                onClick={exitLineMode}
              >
                全部
              </button>
            </div>
          ) : null}
          {searching && searchMode === 'content' && contentSearch && !searchLoading ? (
            <div className="work-files-search-info">
              找到 {contentSearch.hits.length} 处匹配
              {contentSearch.truncated ? '（结果过多或超时，仅显示前 ' + contentSearch.hits.length + ' 条）' : ''}
            </div>
          ) : null}
          {searching && searchMode === 'file' && search?.truncated ? (
            <div className="work-files-notice">搜索结果较多，只显示前 {search.items.length} 项，请输入更精确的关键词。</div>
          ) : null}
          {truncated && !changesView && !searching && !lineActive ? (
            <div className="work-files-notice">条目太多，只显示前 2000 项。</div>
          ) : null}
          {effectiveSource === 'vcs' && vcsShallow && !vcsLoading ? (
            <div className="work-files-notice">
              工作副本改动过多，只列出当前目录的直接改动（已降级为浅扫描）。
            </div>
          ) : null}
          {effectiveSource === 'vcs' && vcsError && !changesView ? (
            <div className="work-files-notice">
              <span>版本库状态读取失败：{vcsError}</span>
              <button
                type="button"
                className="work-files-tool"
                onClick={() => setVcsTick((value) => value + 1)}
              >
                重试
              </button>
            </div>
          ) : null}

          <div
            className="work-files-body"
            onClick={(event: ReactMouseEvent<HTMLDivElement>) => {
              // 点空白处清空选中与多选（2026-12-31）
              const target = event.target as HTMLElement | null
              if (!target) return
              const isBlank =
                target === event.currentTarget ||
                target.classList.contains('work-files-grid') ||
                target.classList.contains('work-files-list') ||
                target.classList.contains('work-files-tree')
              if (!isBlank) return
              setSelected(null)
              setDetailRel(null)
              setMultiSelected(new Set())
              multiMetaRef.current.clear()
              lastClickedRef.current = null
            }}
            onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
              if (!root) return
              event.preventDefault()
              setFileMenu({ kind: 'blank', x: event.clientX, y: event.clientY })
            }}
          >
            {body}
          </div>

          {(taskActive || effectiveSource === 'vcs') && detailRel ? (
            <div
              ref={detailRef}
              className={`work-files-detail-wrap${detailResizing ? ' resizing' : ''}`}
              style={detailHeight != null ? { height: detailHeight, maxHeight: 'none' } : undefined}
            >
              <div
                className="work-files-detail-resizer"
                title="上下拖动调整高度，双击恢复默认"
                onPointerDown={startDetailDrag}
                onPointerMove={moveDetailDrag}
                onPointerUp={endDetailDrag}
                onPointerCancel={endDetailDrag}
                onDoubleClick={resetDetailHeight}
              />
              <FileDetail
                path={detailRel}
                change={viewChanges.get(detailRel)}
                rounds={rounds}
                vcs={
                  effectiveSource === 'vcs' && vcsType
                    ? {
                        type: vcsType,
                        code: vcsByPath.get(detailRel)?.code ?? '',
                        loading: vcsDiff?.rel === detailRel ? vcsDiff.loading : true,
                        output: vcsDiff?.rel === detailRel ? vcsDiff.output : '',
                        error: vcsDiff?.rel === detailRel ? vcsDiff.error : null
                      }
                    : undefined
                }
                onClose={() => {
                  setSelected(null)
                  setDetailRel(null)
                }}
                onShowInTask={effectiveSource === 'vcs' ? undefined : showTaskAtStep}
              />
            </div>
          ) : null}
        </div>
      </div>
      {fileMenu ? (
        <FileMenu
          menu={fileMenu}
          canPaste={clipboard.length > 0}
          onClose={() => setFileMenu(null)}
          onCopy={() => {
            if (!root || fileMenu.kind !== 'item') return
            if (fileMenu.multi && fileMenu.multi.length > 1) {
              // 多选批量放入应用内剪贴板（已删除的条目没有磁盘实体，跳过；2026-12-31）
              const items: FileClipItem[] = []
              for (const entry of fileMenu.multi) {
                if (multiMetaRef.current.get(entry.rel)?.deleted) continue
                items.push({
                  abs: toAbsPath(root, entry.rel),
                  name: entry.name,
                  isDir: entry.isDir
                })
              }
              if (items.length === 0) {
                setNotice('选中的都是已删除文件，无法复制')
                return
              }
              setClipboard(items)
              saveFileClipboard(items)
              return
            }
            const item: FileClipItem = {
              abs: toAbsPath(root, fileMenu.rel),
              name: fileMenu.name,
              isDir: fileMenu.isDir
            }
            const next = [item]
            setClipboard(next)
            saveFileClipboard(next)
          }}
          onCopyPath={(rels) => {
            if (!root) return
            const paths = rels.map((rel) => toAbsPath(root, rel))
            copyText(paths.join('\n'))
          }}
          onCopyCurrentPath={() => {
            if (!root) return
            copyText(toAbsPath(root, rel))
          }}
          onOpenFileManager={() => {
            if (!root) return
            void openPath(toAbsPath(root, rel))
          }}
          onPaste={(destRel) => {
            if (clipboard.length === 0) {
              setNotice('剪贴板是空的，先右键复制文件')
              return
            }
            const dest = destRel ?? rel
            void copySourcesTo(
              clipboard.map((item) => item.abs),
              dest,
              '粘贴'
            )
          }}
          onRename={() => {
            if (fileMenu.kind !== 'item') return
            setNameError(null)
            setNameDialog({ kind: 'rename', rel: fileMenu.rel, initial: fileMenu.name })
          }}
          onDelete={() => {
            if (fileMenu.kind !== 'item') return
            if (fileMenu.multi && fileMenu.multi.length > 1) {
              // 多选批量删除：跳过已删除条目（2026-12-31）
              const entries = fileMenu.multi.filter((entry) => !multiMetaRef.current.get(entry.rel)?.deleted)
              if (entries.length === 0) {
                setNotice('选中的都是已删除文件，无法删除')
                return
              }
              void deleteEntries(
                entries.map((entry) => entry.rel),
                entries.map((entry) => entry.name),
                fileMenu.x,
                fileMenu.y
              )
              return
            }
            void deleteEntry(fileMenu.rel, fileMenu.name, fileMenu.x, fileMenu.y)
          }}
          onNew={(kind) => {
            setNameError(null)
            setNameDialog({ kind: kind === 'dir' ? 'new-dir' : 'new-file', initial: '' })
          }}
        />
      ) : null}
      <FileNameDialog
        open={nameDialog !== null}
        title={
          nameDialog?.kind === 'rename'
            ? '重命名'
            : nameDialog?.kind === 'new-dir'
              ? '新建文件夹'
              : '新建文件'
        }
        initial={nameDialog?.initial ?? ''}
        placeholder={nameDialog?.kind === 'new-dir' ? '文件夹名称' : '文件名称'}
        confirmText={nameDialog?.kind === 'rename' ? '重命名' : '创建'}
        error={nameError}
        onConfirm={(value) => void submitNameDialog(value)}
        onClose={() => {
          setNameDialog(null)
          setNameError(null)
        }}
      />
      <ConflictDialog
        open={conflictAsk !== null}
        dirLabel={conflictAsk?.dirRel || '工作区根目录'}
        conflicts={conflictAsk?.conflicts ?? []}
        onChoose={(mode) => {
          conflictAsk?.resolve(mode)
          setConflictAsk(null)
        }}
      />
    </div>
  )
}
