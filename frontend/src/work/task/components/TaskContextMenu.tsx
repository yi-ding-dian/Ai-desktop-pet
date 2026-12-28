/**
 * 任务页右键菜单（2026-10-26 从 TaskPanel 抽出）：
 * 任务行 = 删除任务；选中文字 = 复制；命令块 = 复制命令。
 * 点外面 / Esc 关闭。
 */
import { useEffect, type ReactElement } from 'react'
import { copyText } from '../../shared/clipboard'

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
  /** 虚拟任务草稿右键（2026-12-28）：重命名（进入行内编辑）/ 删除草稿 */
  onRenameDraft?: () => void
  onDeleteDraft?: () => void
}

export default function TaskContextMenu({
  menu,
  onClose,
  onDeleteTask,
  onRenameDraft,
  onDeleteDraft
}: TaskContextMenuProps): ReactElement {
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

  return (
    <div
      className="task-menu"
      style={{ left: menu.x, top: menu.y }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {menu.kind === 'task' ? (
        <button
          type="button"
          className="task-menu-item"
          onClick={() => onDeleteTask(menu.taskId)}
        >
          删除任务
        </button>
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
            onClick={() => {
              copyText(menu.text)
              onClose()
            }}
          >
            复制全文
          </button>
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
    </div>
  )
}
