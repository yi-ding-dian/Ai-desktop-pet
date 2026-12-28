/** 消息右键菜单：复制选中 / 复制全文 / 删除。 */
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { menuPortalHost, useMenuPosition } from '../shared/menu-position'
import type { WorkMessage } from '../state/store'

export interface ContextMenuState {
  x: number
  y: number
  messageId: string
  selection: string
}

interface MessageContextMenuProps {
  menu: ContextMenuState | null
  message: WorkMessage | undefined
  onCopy: (message: WorkMessage) => void
  onCopySelection: (message: WorkMessage, selection: string) => void
  onDelete: (message: WorkMessage) => void
}

export default function MessageContextMenu(props: MessageContextMenuProps): ReactElement | null {
  if (props.menu === null || props.message === undefined) return null
  return (
    <MessageContextMenuBody
      menu={props.menu}
      message={props.message}
      onCopy={props.onCopy}
      onCopySelection={props.onCopySelection}
      onDelete={props.onDelete}
    />
  )
}

/** 菜单本体：hooks 在非空分支内，单独拆组件避免条件调用 */
function MessageContextMenuBody({
  menu,
  message,
  onCopy,
  onCopySelection,
  onDelete
}: {
  menu: ContextMenuState
  message: WorkMessage
  onCopy: (message: WorkMessage) => void
  onCopySelection: (message: WorkMessage, selection: string) => void
  onDelete: (message: WorkMessage) => void
}): ReactElement {
  const { ref, style } = useMenuPosition(menu.x, menu.y)
  return createPortal(
    <div
      ref={ref}
      className="work-context-menu"
      style={style}
      role="menu"
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="work-context-item"
        role="menuitem"
        disabled={menu.selection.trim().length === 0}
        onClick={() => void onCopySelection(message, menu.selection)}
      >
        复制选中
      </button>
      <button
        type="button"
        className="work-context-item"
        role="menuitem"
        onClick={() => void onCopy(message)}
      >
        复制全文
      </button>
      <div className="work-context-sep" role="separator" />
      <button
        type="button"
        className="work-context-item work-context-item-danger"
        role="menuitem"
        disabled={message.dbId === undefined || message.status === 'streaming'}
        title={
          message.status === 'streaming'
            ? '回复完成后才能删除'
            : message.dbId === undefined
              ? '这条消息还没落库，稍后再删'
              : undefined
        }
        onClick={() => onDelete(message)}
      >
        删除此消息
      </button>
    </div>,
    menuPortalHost()
  )
}
