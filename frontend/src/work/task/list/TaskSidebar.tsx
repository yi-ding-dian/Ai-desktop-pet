/**
 * 工作窗左侧会话/任务栏（2026-12-27 从 TaskPanel 抽出）。
 *
 * 职责：任务列表加载与推送订阅、分组、新建/管理按钮、拖动调宽/折叠、行内重命名、
 * 右键删除与批量删除。任务标签与文件标签共用：
 *  - 任务标签：点击会话切换任务（并切到该任务的对话视图）；
 *  - 文件标签：点击会话切换任务 → 文件浏览器跟着切到该任务的工作区文件夹。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactElement
} from 'react'
import type { AgentTaskSummary } from '../../../../electron/ipc/channels'
import { groupByTime } from '../../shared/time'
import { agentBridge } from '../agent-bridge'
import TaskContextMenu from '../components/TaskContextMenu'
import ThemeQuickSwitch from '../../shared/ThemeQuickSwitch'
import { useTaskSidebar } from '../hooks/useTaskSidebar'
import TaskList from './TaskList'
import { useTaskDeletion } from './useTaskDeletion'
import { dragHasWorkspacePayload, resolveDropWorkspace } from './workspace-drop'

export interface TaskSidebarProps {
  /** 当前选中的任务 id */
  activeId?: string
  /** 「新任务」按钮高亮（处于新任务草稿页） */
  compose?: boolean
  onNew: () => void
  onSelect: (id: string) => void
  /** 删除/重命名失败等错误（清空传 null） */
  onError?: (message: string | null) => void
  /** 拖文件/文件夹到侧栏松手：用该目录新建任务或切到同目录已有任务（files = 拖入的普通文件，作附件） */
  onUseWorkspace?: (dir: string, files: string[]) => void
  /** 右键任务「开启新任务」（2026-12-28）：以该任务的文件夹作为新任务草稿的工作区 */
  onNewTaskWithWorkspace?: (workspace: string) => void
  /** 虚拟任务草稿（2026-12-28）：列表顶部条目，可选中/重命名/删除 */
  draft?: { title: string; active: boolean } | null
  onSelectDraft?: () => void
  onRenameDraft?: (title: string) => void
  onDeleteDraft?: () => void
}

export default function TaskSidebar({
  activeId,
  compose = false,
  onNew,
  onSelect,
  onError,
  onUseWorkspace,
  onNewTaskWithWorkspace,
  draft = null,
  onSelectDraft,
  onRenameDraft,
  onDeleteDraft
}: TaskSidebarProps): ReactElement {
  const [tasks, setTasks] = useState<AgentTaskSummary[]>([])
  const [menu, setMenu] = useState<
    | { kind: 'task'; taskId: string; x: number; y: number }
    | { kind: 'draft'; x: number; y: number }
    | null
  >(null)
  const [draftRenameTick, setDraftRenameTick] = useState(0)
  const sidebar = useTaskSidebar()
  /** 拖文件到侧栏（2026-12-28）：进入高亮 + 松手解析文件所在目录生成工作区 */
  const [dropActive, setDropActive] = useState(false)
  const dragDepthRef = useRef(0)
  const onDragEnter = useCallback((event: DragEvent<HTMLElement>): void => {
    if (!dragHasWorkspacePayload(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDropActive(true)
  }, [])
  const onDragOver = useCallback((event: DragEvent<HTMLElement>): void => {
    if (!dragHasWorkspacePayload(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }, [])
  const onDragLeave = useCallback((event: DragEvent<HTMLElement>): void => {
    if (!dragHasWorkspacePayload(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDropActive(false)
  }, [])
  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!dragHasWorkspacePayload(event.dataTransfer)) return
      event.preventDefault()
      dragDepthRef.current = 0
      setDropActive(false)
      const dataTransfer = event.dataTransfer
      void resolveDropWorkspace(dataTransfer).then((result) => {
        if (result.dir) onUseWorkspace?.(result.dir, result.files)
        else if (result.error) onError?.(result.error)
      })
    },
    [onUseWorkspace, onError]
  )

  useEffect(() => {
    const api = agentBridge()
    if (!api) return
    let alive = true
    void api.getTasks().then((list) => {
      if (alive) setTasks(list)
    })
    const offTasks = api.onTasks((list) => setTasks(list))
    return () => {
      alive = false
      offTasks()
    }
  }, [])

  const groups = useMemo(
    () => groupByTime(tasks, (task) => task.updatedAt || task.createdAt),
    [tasks]
  )

  const closeMenu = useCallback((): void => setMenu(null), [])
  const { deleteTask, deleteTasks } = useTaskDeletion({
    onStart: closeMenu,
    onError: (message) => onError?.(message)
  })

  /** 右键任务「开启新任务」：取该任务的工作区交给上层进入全新草稿 */
  const startNewTask = useCallback(
    (taskId: string): void => {
      const target = tasks.find((task) => task.id === taskId)
      if (!target?.workspace?.trim()) {
        onError?.('这个任务没有工作区')
        return
      }
      onNewTaskWithWorkspace?.(target.workspace)
    },
    [tasks, onNewTaskWithWorkspace, onError]
  )

  const renameTask = useCallback(
    async (id: string, title: string): Promise<void> => {
      const api = agentBridge()
      if (!api?.renameTask) return
      try {
        const result = await api.renameTask(id, title)
        if (!result.ok) onError?.(result.error ?? '重命名失败')
      } catch {
        onError?.('重命名失败')
      }
    },
    [onError]
  )

  return (
    <>
      <TaskList
        groups={groups}
        collapsed={sidebar.collapsed}
        width={sidebar.width}
        compose={compose}
        activeId={activeId}
        onNew={onNew}
        onExpand={sidebar.expand}
        onSelect={onSelect}
        onContextMenu={(taskId, x, y) => setMenu({ kind: 'task', taskId, x, y })}
        onRename={(id, title) => void renameTask(id, title)}
        onDeleteMany={(ids, anchor) => void deleteTasks(ids, anchor)}
        onResizeStart={sidebar.onResizeStart}
        draft={draft}
        onSelectDraft={onSelectDraft}
        onRenameDraft={onRenameDraft}
        onContextMenuDraft={(x, y) => setMenu({ kind: 'draft', x, y })}
        draftRenameTick={draftRenameTick}
        dropActive={dropActive}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        footer={<ThemeQuickSwitch />}
      />
      {menu ? (
        <TaskContextMenu
          menu={
            menu.kind === 'task'
              ? { kind: 'task', taskId: menu.taskId, x: menu.x, y: menu.y }
              : { kind: 'draft', x: menu.x, y: menu.y }
          }
          onClose={closeMenu}
          onNewTask={startNewTask}
          onDeleteTask={(id) => void deleteTask(id)}
          onRenameDraft={() => setDraftRenameTick((value) => value + 1)}
          onDeleteDraft={() => onDeleteDraft?.()}
        />
      ) : null}
    </>
  )
}
