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
  useState,
  type ReactElement
} from 'react'
import type { AgentTaskSummary } from '../../../../electron/ipc/channels'
import { groupByTime } from '../../shared/time'
import { agentBridge } from '../agent-bridge'
import TaskContextMenu from '../TaskContextMenu'
import { useTaskSidebar } from '../useTaskSidebar'
import TaskList from './TaskList'
import { useTaskDeletion } from './useTaskDeletion'

export interface TaskSidebarProps {
  /** 当前选中的任务 id */
  activeId?: string
  /** 「新任务」按钮高亮（处于新任务草稿页） */
  compose?: boolean
  onNew: () => void
  onSelect: (id: string) => void
  /** 删除/重命名失败等错误（清空传 null） */
  onError?: (message: string | null) => void
}

export default function TaskSidebar({
  activeId,
  compose = false,
  onNew,
  onSelect,
  onError
}: TaskSidebarProps): ReactElement {
  const [tasks, setTasks] = useState<AgentTaskSummary[]>([])
  const [menu, setMenu] = useState<{ taskId: string; x: number; y: number } | null>(null)
  const sidebar = useTaskSidebar()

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
        onContextMenu={(taskId, x, y) => setMenu({ taskId, x, y })}
        onRename={(id, title) => void renameTask(id, title)}
        onDeleteMany={(ids, anchor) => void deleteTasks(ids, anchor)}
        onResizeStart={sidebar.onResizeStart}
      />
      {menu ? (
        <TaskContextMenu
          menu={{ kind: 'task', taskId: menu.taskId, x: menu.x, y: menu.y }}
          onClose={closeMenu}
          onDeleteTask={(id) => void deleteTask(id)}
        />
      ) : null}
    </>
  )
}
