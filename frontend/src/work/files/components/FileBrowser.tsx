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
import { ContentHitsView, LineResultsView } from './SearchViews'
import TaskContextBar from '../../shared/TaskContextBar'
import {
  buildChangeTree,
  fileChangeCounts,
  listChangedFiles,
  normalizeChangePath,
  toAbsPath,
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
import { useDirSizes } from '../hooks/useDirSizes'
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
const DETAIL_MAX_RATIO = 0.75
/** 搜索输入防抖（ms） */
const SEARCH_DEBOUNCE_MS = 220
/** 行数扫描防抖（ms，扫描比文件名搜索重一些） */
const LINE_DEBOUNCE_MS = 350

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
  /** 任务/文件联动：上下文条「在任务中查看 →」切回任务标签（2026-12-27） */
  onShowTask?: () => void
  /** 任务/文件联动：改动详情/预览「在任务中查看 →」切回任务标签并定位到该步骤（2026-12-27） */
  onShowTaskAtStep?: (stepId: string) => void
  /** 任务/文件联动：任务页「查看文件 →」跳过来的目标文件（workspace 匹配后应用，tick 去重；2026-12-27） */
  focusFile?: { rel: string; workspace: string; tick: number } | null
  /** 定位已应用：通知上层清掉 focusFile（避免后续手动进入文件页还带着旧定位请求；2026-12-27） */
  onFocusFileHandled?: (tick: number) => void
  /** 拖文件到左栏：用该目录切任务/新建任务草稿（files = 拖入的普通文件，作为草稿附件） */
  onUseWorkspace?: (dir: string, files: string[]) => void
  /** 右键任务「开启新任务」（2026-12-28）：切回任务标签，用该任务文件夹开全新草稿 */
  onNewTaskWithWorkspace?: (workspace: string) => void
} = {}): ReactElement {
  const {
    activeTaskId,
    taskActive,
    taskTitle,
    taskStatus,
    workspace,
    workspaceLoading,
    workspaceError,
    rel,
    setRel,
    entries,
    listingLoading,
    listingError,
    truncated,
    refresh,
    changes
  } = useWorkspaceFiles()

  const [view, setView] = useState<ViewMode>(loadView)
  const [filters, setFilters] = useState<Set<FileChangeStatus>>(() => new Set())
  /** 「仅看改动」：平铺列出本任务全部改动文件（不选具体类型时用；2026-12-27） */
  const [onlyChanges, setOnlyChanges] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** 树视图重挂载用（刷新时让已展开的目录重新取数据） */
  const [treeKey, setTreeKey] = useState(0)
  /** 正在预览/编辑的文件（相对工作区路径；null = 浏览列表；2026-12-27） */
  const [previewRel, setPreviewRel] = useState<string | null>(null)
  const previewDirtyRef = useRef(false)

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
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const modeWrapRef = useRef<HTMLDivElement | null>(null)
  /** 文件名 / 内容模式共用的关键词输入 */
  const [query, setQuery] = useState('')
  const trimmedQuery = query.trim()
  /** 行数模式单独存阈值输入（清洗后只含开头的 >/< 和数字） */
  const [lineQuery, setLineQuery] = useState('')
  const lineCondition = useMemo(() => parseLineCondition(lineQuery), [lineQuery])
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
    setFilters(new Set())
    setOnlyChanges(false)
    setNotice(null)
    setQuery('')
    setLineQuery('')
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
    setConflictAsk((current) => {
      current?.resolve(null)
      return null
    })
  }, [workspace, activeTaskId])

  // 任务页「查看文件 →」跳转过来：定位到该文件并展开底部改动详情（2026-12-27）。
  // 只在文件页的工作区与发起跳转的任务工作区一致时应用（避开默认工作区先加载完的竞态）。
  const focusAppliedRef = useRef('')
  useEffect(() => {
    const focus = focusFile
    if (!focus || !workspace || focus.workspace !== workspace) return
    const key = `${focus.tick}|${workspace}`
    if (focusAppliedRef.current === key) return
    focusAppliedRef.current = key
    const target = normalizeChangePath(focus.rel)
    const entry = changes.get(target)
    searchSeqRef.current += 1
    setNotice(null)
    setQuery('')
    setLineQuery('')
    setSearch(null)
    setContentSearch(null)
    setLineSearch(null)
    setSearchError(null)
    setSearchLoading(false)
    setModeMenuOpen(false)
    setPreviewRel(null)
    previewDirtyRef.current = false
    setRel(parentRel(target) ?? '')
    setSelected(target)
    setOnlyChanges(false)
    // 已删除的文件不在目录里：切到「删除」改动筛选（平铺列表）才能选中并显示详情
    setFilters(new Set<FileChangeStatus>(entry?.change === 'deleted' ? ['deleted'] : []))
    onFocusFileHandled?.(focus.tick)
  }, [focusFile, workspace, changes, setRel, onFocusFileHandled])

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
    if (changes.size > 0) {
      setFilters(new Set())
      setOnlyChanges(true)
      setView('tree')
    } else {
      setOnlyChanges(false)
      setView(loadView())
    }
  }, [taskActive, workspace, activeTaskId, changes, focusFile])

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
      if (ok) onShowTask?.()
    })
  }, [confirmLeavePreview, onShowTask])

  const showTaskAtStep = useCallback(
    (stepId: string): void => {
      void confirmLeavePreview().then((ok) => {
        if (ok) onShowTaskAtStep?.(stepId)
      })
    },
    [confirmLeavePreview, onShowTaskAtStep]
  )

  const chooseView = useCallback((next: ViewMode): void => {
    setView(next)
    try {
      localStorage.setItem(VIEW_KEY, next)
    } catch {
      /* 忽略存储异常 */
    }
  }, [])

  const onRefresh = useCallback((): void => {
    setNotice(null)
    refresh()
    setTreeKey((value) => value + 1)
  }, [refresh])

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
      if (!workspace) return
      setNotice(null)
      void openPath(toAbsPath(workspace, path))
    },
    [openPath, workspace]
  )

  /** 双击文件：打开预览/编辑（替换右侧文件区；2026-12-27） */
  const openPreview = useCallback((path: string): void => {
    setSelected(null)
    setNotice(null)
    setPreviewRel(path)
  }, [])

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
      if (!workspace || sources.length === 0) return
      if (!api?.getWorkspaceCopyConflicts || !api?.copyIntoWorkspace) {
        setNotice('当前版本不支持文件操作，请重启应用')
        return
      }
      try {
        const pre = await api.getWorkspaceCopyConflicts(workspace, destRel, sources)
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
        const result = await api.copyIntoWorkspace(workspace, destRel, sources, mode)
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
        if (okCount === 1 && items[0]?.targetRel) setSelected(items[0].targetRel)
      } catch (err) {
        setNotice(`${actionLabel}失败：${errorText(err)}`)
      }
    },
    [workspace, askConflict, refreshFiles]
  )

  /** 删除条目：确认 → 移回收站；回收站不可用二次确认后彻底删除 */
  const deleteEntry = useCallback(
    async (relToDelete: string, name: string, anchorX: number, anchorY: number): Promise<void> => {
      if (!workspace) return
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
        if (previewRel === relToDelete) setPreviewRel(null)
        refreshFiles()
        setNotice(text)
      }
      try {
        const result = await api.trashWorkspaceEntries(workspace, [relToDelete], false)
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
          const forced = await api.trashWorkspaceEntries(workspace, [relToDelete], true)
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
    [workspace, selected, previewRel, refreshFiles]
  )

  /** 名称弹窗确认：重命名 / 新建文件 / 新建文件夹 */
  const submitNameDialog = useCallback(
    async (name: string): Promise<void> => {
      const dialog = nameDialog
      const api = agentBridge()
      if (!dialog || !workspace || !api) return
      setNameError(null)
      try {
        if (dialog.kind === 'rename') {
          if (!api.renameWorkspaceEntry) {
            setNameError('当前版本不支持重命名，请重启应用')
            return
          }
          const prev = dialog.rel ?? ''
          const result = await api.renameWorkspaceEntry(workspace, prev, name)
          if (!result.ok) {
            setNameError(result.error ?? '重命名失败')
            return
          }
          const newRel = result.rel ?? name
          setNameDialog(null)
          if (selected === prev) setSelected(newRel)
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
        const result = await api.createWorkspaceEntry(workspace, rel, name, kind)
        if (!result.ok) {
          setNameError(result.error ?? '新建失败')
          return
        }
        setNameDialog(null)
        refreshFiles()
        if (result.rel) setSelected(result.rel)
        setNotice(kind === 'dir' ? `已新建文件夹「${name}」` : `已新建文件「${name}」`)
      } catch (err) {
        setNameError(`${dialog.kind === 'rename' ? '重命名' : '新建'}失败：${errorText(err)}`)
      }
    },
    [nameDialog, workspace, rel, selected, previewRel, refreshFiles]
  )

  /** 系统文件管理器拖入：只接受 Files 类型（文件页内部拖拽走自定义 MIME，不在此处理） */
  const dragHasLocalFiles = (dataTransfer: DataTransfer | null): boolean =>
    Boolean(dataTransfer) && Array.from(dataTransfer?.types ?? []).includes('Files')

  const onFilesDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!workspace || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      dropDepthRef.current += 1
      setDropActive(true)
    },
    [workspace]
  )

  const onFilesDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!workspace || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    [workspace]
  )

  const onFilesDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!workspace || !dragHasLocalFiles(event.dataTransfer)) return
      event.preventDefault()
      dropDepthRef.current = Math.max(0, dropDepthRef.current - 1)
      if (dropDepthRef.current === 0) setDropActive(false)
    },
    [workspace]
  )

  const onFilesDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (!workspace || !dragHasLocalFiles(event.dataTransfer)) return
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
    [workspace, rel, copySourcesTo]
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
      setSearchMode(next)
      try {
        localStorage.setItem(SEARCH_MODE_KEY, next)
      } catch {
        /* 忽略存储异常 */
      }
      setQuery('')
      setLineQuery('')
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
    if (!trimmedQuery || !workspace) {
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
          .searchFiles(workspace, trimmedQuery)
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
          .searchContent(workspace, trimmedQuery)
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
  }, [searchMode, trimmedQuery, workspace])

  // 搜索（行数）：合法的行数条件防抖后扫描
  useEffect(() => {
    if (searchMode !== 'line') return
    const condition = parseLineCondition(lineQuery)
    if (!workspace || !condition) {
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
    const timer = window.setTimeout(() => {
      api
        .searchLines(workspace, condition.operator, condition.value)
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
    }, LINE_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [searchMode, lineQuery, workspace])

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

  const counts = useMemo(() => fileChangeCounts(changes), [changes])
  const filtering = filters.size > 0
  /** 「仅看改动」生效：没选具体类型时平铺列出全部改动 */
  const showingChangesAll = onlyChanges && !filtering
  /** 改动平铺视图（选中具体改动类型 或 仅看改动） */
  const changesView = filtering || showingChangesAll
  const lineActive = searchMode === 'line'
  const searching = !lineActive && trimmedQuery.length > 0
  const matched = useMemo(() => listChangedFiles(changes, filters), [changes, filters])
  const flatItems = useMemo(() => itemsFromChanges(matched), [matched])
  const dirItems = useMemo(() => {
    // 隐藏文件开关关闭（默认）：不显示 . 开头的文件和目录（对齐 svn-git）
    const visible = showHidden ? entries : entries.filter((entry) => !entry.name.startsWith('.'))
    return itemsFromEntries(visible, rel, changes)
  }, [entries, rel, changes, showHidden])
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
    workspace,
    dirs: dirPaths,
    resetKey: `${workspace}|${rel}|${showHidden ? 'h' : 'n'}`,
    forceKey: treeKey
  })
  const changeTree = useMemo(() => buildChangeTree(matched), [matched])
  const searchItems = useMemo(
    () => itemsFromSearch(search?.items ?? [], changes),
    [search, changes]
  )
  const searchTree = useMemo(() => buildItemTree(searchItems), [searchItems])
  const crumbs = useMemo(() => buildCrumbs(workspace, rel), [workspace, rel])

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

  const handlers: FileViewHandlers = {
    selected,
    onSelect: (item: FileItem) => setSelected(item.rel),
    onOpenDir: (item: FileItem) => {
      setSelected(null)
      setNotice(null)
      setRel(item.rel)
    },
    onOpenFile: (item: FileItem) => openPreview(item.rel),
    onContextMenu: (item: FileItem, x: number, y: number) =>
      setFileMenu({
        kind: 'item',
        rel: item.rel,
        name: item.name,
        isDir: item.isDir,
        disabled: Boolean(item.deleted),
        x,
        y
      })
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
    if (!lineCondition) {
      body = <div className="work-files-state">{LINE_INPUT_HINT}</div>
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
        <LineResultsView
          items={lineSearch.items}
          selected={selected}
          changes={changes}
          onSelect={setSelected}
          onOpen={openPreview}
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
        body = <FileGrid items={searchItems} flat workspace={workspace} {...handlers} />
      } else if (view === 'list') {
        body = <FileList items={searchItems} flat workspace={workspace} {...handlers} />
      } else {
        body = (
          <ItemTree
            nodes={searchTree}
            workspace={workspace}
            selected={selected}
            onSelectFile={(item) => setSelected(item.rel)}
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
          onSelect={setSelected}
          onOpen={openPreview}
        />
      )
    }
  } else if (changesView) {
    if (matched.length === 0) {
      body = (
        <div className="work-files-state">
          {filters.size > 0
            ? '没有符合筛选条件的改动文件。'
            : '本任务没有改动任何文件（点「全部」浏览工作区）。'}
        </div>
      )
    } else if (view === 'grid') {
      body = <FileGrid items={flatItems} flat workspace={workspace} {...handlers} />
    } else if (view === 'list') {
      body = <FileList items={flatItems} flat workspace={workspace} {...handlers} />
    } else {
      body = (
        <ChangeTree
          nodes={changeTree}
          selected={selected}
          onSelectFile={setSelected}
          onOpenFile={openPreview}
        />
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
    body = <FileGrid items={dirItems} workspace={workspace} dirSizes={dirSizes} {...handlers} />
  } else if (view === 'list') {
    body = <FileList items={dirItems} workspace={workspace} dirSizes={dirSizes} {...handlers} />
  } else {
    body = (
      <DirTree
        key={`${workspace}|${treeKey}|${showHidden ? 'h' : 'n'}`}
        items={dirItems}
        workspace={workspace}
        changes={changes}
        showHidden={showHidden}
        handlers={handlers}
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
  if (previewRel && workspace) {
    return (
      <div className="task-layout">
        {sidebar}
        <div className="task-main">
          <div className="work-files" ref={filesRef}>
            <TaskContextBar
              variant="files"
              taskActive={taskActive}
              title={taskTitle}
              status={taskStatus}
              counts={counts}
              onShowTask={showTask}
            />
            <FilePreview
              key={`${workspace}|${previewRel}`}
              workspace={workspace}
              rel={previewRel}
              change={changes.get(previewRel)}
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
          <TaskContextBar
            variant="files"
            taskActive={taskActive}
            title={taskTitle}
            status={taskStatus}
            counts={counts}
            onShowTask={showTask}
          />
          <header className="work-files-bar">
            <div className="work-files-tools">
              <div className="work-files-group" role="group" aria-label="目录导航">
                <button
                  type="button"
                  className="work-files-tool"
                  title="回到工作区根目录"
                  disabled={!workspace || !rel}
                  onClick={() => {
                    setSelected(null)
                    setNotice(null)
                    setQuery('')
                    setLineQuery('')
                    setRel('')
                  }}
                >
                  <IconHome />
                  根目录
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
              {taskActive ? (
                <div className="work-files-group" role="group" aria-label="变更筛选">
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
                    return (
                      <button
                        key={def.key}
                        type="button"
                        className={`work-files-tool${active ? ' active' : ''}`}
                        title={`${def.label}：${count} 个文件（可多选；仅统计本任务里 edit_file / write_file / delete_path 成功执行的改动）`}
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
                    title={`仅看改动：平铺列出本任务改动的全部文件（新增 ${counts.created} · 修改 ${counts.modified} · 删除 ${counts.deleted}）；再点一次回到目录浏览`}
                    onClick={toggleOnlyChanges}
                  >
                    仅看改动
                  </button>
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
                      setLineQuery(sanitizeLineQuery(event.target.value))
                      return
                    }
                    setQuery(event.target.value)
                  }}
                />
                {(lineActive ? lineQuery : query) ? (
                  <button
                    type="button"
                    className="work-files-search-clear"
                    aria-label="清空搜索"
                    title="清空搜索"
                    onClick={() => {
                      if (lineActive) setLineQuery('')
                      else setQuery('')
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
                disabled={!workspace}
                onClick={() => void openPath(toAbsPath(workspace, rel))}
              >
                <IconFolder size={14} />
                打开文件夹
              </button>
            </div>
          </header>

          <nav className="work-files-crumbs" aria-label="当前目录">
            {crumbs.map((crumb, index) => (
              <Fragment key={crumb.rel || '__root__'}>
                {index > 0 ? <span className="work-files-crumb-sep">›</span> : null}
                <button
                  type="button"
                  className={`work-files-crumb${index === crumbs.length - 1 ? ' current' : ''}`}
                  title={workspace ? toAbsPath(workspace, crumb.rel) : crumb.label}
                  onClick={() => {
                    setSelected(null)
                    setNotice(null)
                    setQuery('')
                    setLineQuery('')
                    setRel(crumb.rel)
                  }}
                >
                  {crumb.label}
                </button>
              </Fragment>
            ))}
          </nav>

          {notice ? (
            <div className="work-files-notice">
              <span>{notice}</span>
              <button type="button" aria-label="关闭提示" onClick={() => setNotice(null)}>
                ×
              </button>
            </div>
          ) : null}
          {lineActive && lineCondition && lineSearch && !searchLoading ? (
            <div className="work-files-search-info">
              {lineConditionText(lineCondition)} · 共 {lineSearch.items.length} 个文件 · 扫描{' '}
              {lineSearch.scanned} 个
              {lineSearch.truncated ? '（结果过多或超时，结果可能不完整）' : ''}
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

          <div
            className="work-files-body"
            onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
              if (!workspace) return
              event.preventDefault()
              setFileMenu({ kind: 'blank', x: event.clientX, y: event.clientY })
            }}
          >
            {body}
          </div>

          {taskActive && selected ? (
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
                path={selected}
                change={changes.get(selected)}
                onClose={() => setSelected(null)}
                onShowInTask={showTaskAtStep}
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
            if (!workspace || fileMenu.kind !== 'item') return
            const item: FileClipItem = {
              abs: toAbsPath(workspace, fileMenu.rel),
              name: fileMenu.name,
              isDir: fileMenu.isDir
            }
            const next = [item]
            setClipboard(next)
            saveFileClipboard(next)
            setNotice(`已复制「${item.name}」，到目标目录右键粘贴`)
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
