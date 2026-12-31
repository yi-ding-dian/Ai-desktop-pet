/** 任务页左侧列表：按时间分组、可拖动宽度、可吸附折叠。 */
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import type { AgentTaskSummary } from '../../../../electron/ipc/channels'
import { MODE_LABELS } from '../new-task/TaskModeSelector'
import { relativeTime, type TimeGroup } from '../../shared/time'
import { useTaskSelection } from './useTaskSelection'

export interface TaskListProps {
  groups: TimeGroup<AgentTaskSummary>[]
  collapsed: boolean
  /** 展开态的宽度（折叠态由本组件用固定窄条宽度） */
  width: number
  compose: boolean
  activeId?: string
  onNew: () => void
  onExpand: () => void
  onSelect: (id: string) => void
  onContextMenu: (id: string, x: number, y: number) => void
  /** 重命名任务（2026-12-25；只改显示名，不改任务原话） */
  onRename: (id: string, title: string) => void
  /** 管理模式：批量删除（父级负责确认与刷新，逐条复用单条删除接口） */
  onDeleteMany: (ids: string[], anchor?: HTMLElement | null) => void
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void
  /** 虚拟任务草稿（2026-12-28）：不落库的草稿条目，显示在列表顶部，可重命名/删除（右键） */
  draft?: { title: string; active: boolean } | null
  onSelectDraft?: () => void
  onRenameDraft?: (title: string) => void
  onContextMenuDraft?: (x: number, y: number) => void
  /** 右键菜单「重命名草稿」递增后进入行内编辑 */
  draftRenameTick?: number
  /** 拖文件到侧栏生成工作区（2026-12-28）：拖入高亮与放置事件由 TaskSidebar 提供 */
  dropActive?: boolean
  onDragEnter?: (event: DragEvent<HTMLElement>) => void
  onDragOver?: (event: DragEvent<HTMLElement>) => void
  onDragLeave?: (event: DragEvent<HTMLElement>) => void
  onDrop?: (event: DragEvent<HTMLElement>) => void
  /** 侧栏底部插槽（主题快捷切换；2026-12-31，折叠态不渲染） */
  footer?: ReactNode
}

/** 折叠后的窄条宽度 */
const COLLAPSED_WIDTH = 36
/** 草稿条目在行内重命名里的占位 id（不会与真实任务 id 冲突） */
const DRAFT_ID = '__draft__'

export default function TaskList({
  groups,
  collapsed,
  width,
  compose,
  activeId,
  onNew,
  onExpand,
  onSelect,
  onContextMenu,
  onRename,
  onDeleteMany,
  onResizeStart,
  draft = null,
  onSelectDraft,
  onRenameDraft,
  onContextMenuDraft,
  draftRenameTick = 0,
  dropActive = false,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
  footer
}: TaskListProps): ReactElement {
  // 相对时间需要随时间推进刷新（"刚刚" → "n 分钟前" → "HH:MM"）
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  // 重命名（2026-12-25，与对话左栏同款）：行内输入框，Enter/失焦提交，Esc 取消
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const submitRename = (id: string): void => {
    const title = editingTitle.trim()
    setEditingId(null)
    if (!title) return
    if (id === DRAFT_ID) onRenameDraft?.(title)
    else onRename(id, title)
  }

  // 右键菜单「重命名草稿」→ 进入行内编辑（只在 tick 变化时触发；不依赖 draft，避免提交后再次进入编辑）
  const draftRef = useRef<{ title: string; active: boolean } | null>(null)
  draftRef.current = draft
  useEffect(() => {
    if (draftRenameTick <= 0) return
    const current = draftRef.current
    if (!current) return
    setEditingId(DRAFT_ID)
    setEditingTitle(current.title || '新任务')
  }, [draftRenameTick])

  // 管理模式（2026-10-26，与对话左栏同款）：运行中的任务不可选；列表推送刷新后剔除失效项
  const {
    selectMode,
    selected,
    selectableIds,
    enter: enterSelectMode,
    exit: exitSelectMode,
    toggleItem,
    toggleGroup,
    toggleAll
  } = useTaskSelection(groups)

  return (
    <aside
      className={`task-sidebar${collapsed ? ' task-sidebar-collapsed' : ''}${
        dropActive ? ' task-sidebar-drop-active' : ''
      }`}
      style={{ width: collapsed ? COLLAPSED_WIDTH : width }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {collapsed ? (
        <button
          type="button"
          className="task-sidebar-expand"
          title="展开任务列表"
          aria-label="展开任务列表"
          onClick={onExpand}
        >
          ▸
        </button>
      ) : (
        <>
          <div className="conv-sidebar-top">
            <button
              type="button"
              className={`task-new${compose ? ' task-new-active' : ''}`}
              onClick={onNew}
            >
              <span aria-hidden="true">＋</span> 新任务
            </button>
            <button
              type="button"
              className={`conv-batch-toggle${selectMode ? ' conv-batch-toggle-on' : ''}`}
              title={selectMode ? '退出管理' : '任务管理'}
              onClick={() => (selectMode ? exitSelectMode() : enterSelectMode())}
            >
              管理
            </button>
          </div>
          <div className="task-list pui-scroll">
            {draft ? (
              <div
                className={`task-item task-item-draft${
                  draft.active && !selectMode ? ' task-item-active' : ''
                }`}
                role="button"
                tabIndex={0}
                title={`${draft.title || '新任务'}\n草稿：尚未开始，开始后转为正式任务`}
                onClick={() => {
                  if (!selectMode) onSelectDraft?.()
                }}
                onKeyDown={(event) => {
                  if (editingId === DRAFT_ID) return
                  if (event.target !== event.currentTarget) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    if (!selectMode) onSelectDraft?.()
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  if (selectMode) return
                  event.stopPropagation()
                  onContextMenuDraft?.(event.clientX, event.clientY)
                }}
              >
                <span className="task-item-dot task-item-dot-draft" />
                {editingId === DRAFT_ID ? (
                  <input
                    className="conv-rename-input"
                    value={editingTitle}
                    autoFocus
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => setEditingTitle(event.target.value)}
                    onKeyDown={(event) => {
                      event.stopPropagation()
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        submitRename(DRAFT_ID)
                      }
                      if (event.key === 'Escape') {
                        setEditingTitle('')
                        setEditingId(null)
                      }
                    }}
                    onBlur={() => submitRename(DRAFT_ID)}
                  />
                ) : (
                  <span className="task-item-text">{draft.title || '新任务'}</span>
                )}
                <span className="task-item-badge task-item-badge-draft">草稿</span>
                {selectMode ? null : (
                  <span className="conv-item-actions">
                    <button
                      type="button"
                      className="conv-item-action"
                      title="重命名"
                      onClick={(event) => {
                        event.stopPropagation()
                        setEditingId(DRAFT_ID)
                        setEditingTitle(draft.title || '新任务')
                      }}
                    >
                      ✎
                    </button>
                  </span>
                )}
              </div>
            ) : null}
            {groups.length === 0 ? (
              draft ? null : <div className="task-list-empty">还没有任务</div>
            ) : (
              groups.map((group) => {
                const groupIds = group.items
                  .map((item) => item.id)
                  .filter((id) => selectableIds.has(id))
                const groupAllSelected =
                  groupIds.length > 0 && groupIds.every((id) => selected.has(id))
                return (
                  <div className="task-group" key={group.label}>
                    <div className="task-group-label">
                      <span>{group.label}</span>
                      {selectMode && groupIds.length > 0 ? (
                        <button
                          type="button"
                          className="conv-group-select"
                          title={groupAllSelected ? '取消本组选择' : '选中本组全部'}
                          onClick={() => toggleGroup(group)}
                        >
                          {groupAllSelected ? '取消' : '全选'}
                        </button>
                      ) : null}
                    </div>
                    {group.items.map((item) => {
                      const selectable = selectableIds.has(item.id)
                      const checked = selected.has(item.id)
                      const label = item.title ?? item.task
                      return (
                        <div
                          key={item.id}
                          className={`task-item${
                            !compose && !selectMode && activeId === item.id
                              ? ' task-item-active'
                              : ''
                          }${item.hasUpdate ? ' task-item-unread' : ''}${
                            selectMode ? ' conv-select-mode' : ''
                          }${selectMode && checked ? ' conv-item-selected' : ''}${
                            selectMode && !selectable ? ' conv-item-disabled' : ''
                          }`}
                          role="button"
                          tabIndex={0}
                          title={
                            selectMode
                              ? selectable
                                ? `${label}\n点击选择/取消`
                                : `${label}\n运行中，暂不能删除`
                              : `${label}\n${MODE_LABELS[item.mode]} · ${item.workspace}`
                          }
                          onClick={() => {
                            if (selectMode) toggleItem(item.id)
                            else onSelect(item.id)
                          }}
                          onKeyDown={(event) => {
                            // 行内改名输入框里的按键不触发整行选中
                            if (editingId === item.id) return
                            if (event.target !== event.currentTarget) return
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              if (selectMode) toggleItem(item.id)
                              else onSelect(item.id)
                            }
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            if (selectMode) return
                            event.stopPropagation()
                            onContextMenu(item.id, event.clientX, event.clientY)
                          }}
                        >
                          {selectMode ? (
                            <span
                              className={`conv-check${checked ? ' conv-check-on' : ''}`}
                              aria-hidden="true"
                            >
                              {checked ? '✓' : ''}
                            </span>
                          ) : (
                            <span className={`task-item-dot task-item-dot-${item.status}`} />
                          )}
                          {editingId === item.id ? (
                            <input
                              className="conv-rename-input"
                              value={editingTitle}
                              autoFocus
                              onClick={(event) => event.stopPropagation()}
                              onChange={(event) => setEditingTitle(event.target.value)}
                              onKeyDown={(event) => {
                                event.stopPropagation()
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  submitRename(item.id)
                                }
                                if (event.key === 'Escape') {
                                  setEditingTitle('')
                                  setEditingId(null)
                                }
                              }}
                              onBlur={() => submitRename(item.id)}
                            />
                          ) : (
                            <span className="task-item-text">{label}</span>
                          )}
                          {item.waitingFor ? (
                            <span
                              className={`task-item-badge task-item-badge-${item.waitingFor}`}
                            >
                              {item.waitingFor === 'question' ? '待提交' : '待确认'}
                            </span>
                          ) : item.queuePosition !== undefined ? (
                            <span className="task-item-badge">排队 {item.queuePosition}</span>
                          ) : null}
                          <span className="task-item-time">
                            {relativeTime(item.updatedAt || item.createdAt, now)}
                          </span>
                          {item.hasUpdate ? (
                            <span
                              className="task-item-unread-dot"
                              aria-label="任务已完成，点击查看"
                            />
                          ) : null}
                          {selectMode ? null : (
                            <span className="conv-item-actions">
                              <button
                                type="button"
                                className="conv-item-action"
                                title="重命名"
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setEditingId(item.id)
                                  setEditingTitle(label)
                                }}
                              >
                                ✎
                              </button>
                            </span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )
              })
            )}
          </div>
          {selectMode ? (
            <div className="conv-batch-bar">
              <span className="conv-batch-count">已选 {selected.size} 项</span>
              <div className="conv-batch-actions">
                <button type="button" className="conv-batch-btn" onClick={toggleAll}>
                  {selected.size > 0 && selected.size === selectableIds.size
                    ? '取消全选'
                    : '全选'}
                </button>
                <button
                  type="button"
                  className="conv-batch-btn conv-batch-btn-danger"
                  disabled={selected.size === 0}
                  onClick={(event) => onDeleteMany([...selected], event.currentTarget)}
                >
                  删除{selected.size > 0 ? `（${selected.size}）` : ''}
                </button>
                <button type="button" className="conv-batch-btn" onClick={exitSelectMode}>
                  完成
                </button>
              </div>
            </div>
          ) : null}
          <div
            className="task-sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整任务列表宽度"
            onPointerDown={onResizeStart}
          />
        </>
      )}
      {dropActive && !collapsed ? (
        <div className="task-sidebar-drop-hint" aria-hidden="true">
          松开：以文件所在目录新建任务
        </div>
      ) : null}
      {!collapsed && footer ? footer : null}
    </aside>
  )
}
