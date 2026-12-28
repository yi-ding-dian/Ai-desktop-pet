/**
 * 任务页右键菜单（2026-10-26 从 TaskPanel 抽出）：
 * 任务行 = 删除任务；选中文字 = 复制；命令块 = 复制命令。
 * 点外面 / Esc 关闭。
 * 2026-12-28：菜单 portal 到 .work-root 并夹在窗口内（不受正文 CSS zoom 影响）；
 * 选中文字时「复制选中」排第一项，其次「复制全文」。
 */
import { useEffect, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { copyText } from '../../shared/clipboard'
import { menuPortalHost, useMenuPosition } from '../../shared/menu-position'

export type TaskMenu =
  | { kind: 'task'; taskId: string; x: number; y: number }
  | { kind: 'draft'; x: number; y: number }
  | { kind: 'text'; text: string; x: number; y: number }
  | { kind: 'message'; text: string; selection: string; x: number; y: number }
  | { kind: 'command'; text: string; x: number; y: number }

export interface TaskContextMenuProps {
  menu: TaskMenu
  onClose: () => void
  onDeleteTask: (id: string) => void
  /** 右键任务「开启新任务」（2026-12-28）：用该任务的文件夹作为新任务草稿的工作区 */
  onNewTask?: (id: string) => void
  /** 虚拟任务草稿右键（2026-12-28）：重命名（进入行内编辑）/ 删除草稿 */
  onRenameDraft?: () => void
  onDeleteDraft?: () => void
}

export default function TaskContextMenu({
  menu,
  onClose,
  onDeleteTask,
  onNewTask,
  onRenameDraft,
  onDeleteDraft
}: TaskContextMenuProps): ReactElement {
  const { ref, style } = useMenuPosition(menu.x, menu.y)

  useEffect(() => {
    const close = (): void => onClose()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={ref}
      className="task-menu"
      role="menu"
      style={style}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.kind === 'task' ? (
        <>
          <button
            type="button"
            className="task-menu-item"
            onClick={() => {
              onNewTask?.(menu.taskId)
              onClose()
            }}
          >
            开启新任务
          </button>
          <div className="task-menu-sep" aria-hidden="true" />
          <button
            type="button"
            className="task-menu-item"
            onClick={() => onDeleteTask(menu.taskId)}
          >
            删除任务
          </button>
        </>
      ) : menu.kind === 'draft' ? (
        <>
          <button
            type="button"
            className="task-menu-item"
            onClick={() => {
              onRenameDraft?.()
              onClose()
            }}
          >
            重命名草稿
          </button>
          <button
            type="button"
            className="task-menu-item task-menu-item-danger"
            onClick={() => {
              onDeleteDraft?.()
              onClose()
            }}
          >
            删除草稿
          </button>
        </>
      ) : menu.kind === 'message' ? (
        <>
          <button
            type="button"
            className="task-menu-item"
            disabled={menu.selection.trim().length === 0}
            onClick={() => {
              copyText(menu.selection)
              onClose()
            }}
          >
            复制选中
          </button>
          <button
            type="button"
            className="task-menu-item"
            onClick={() => {
              copyText(menu.text)
              onClose()
            }}
          >
            复制全文
          </button>
        </>
      ) : menu.kind === 'command' ? (
        <button
          type="button"
          className="task-menu-item"
          onClick={() => {
            copyText(menu.text)
            onClose()
          }}
        >
          复制命令
        </button>
      ) : (
        <button
          type="button"
          className="task-menu-item"
          onClick={() => {
            copyText(menu.text)
            onClose()
          }}
        >
          复制
        </button>
      )}
    </div>,
    menuPortalHost()
  )
}
