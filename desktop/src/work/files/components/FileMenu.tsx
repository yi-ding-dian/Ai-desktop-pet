/**
 * 文件标签页右键菜单（2026-12-28）：
 *  - 文件/文件夹行：复制 / 复制完整路径 / 粘贴到这里（文件夹）/ 重命名 / 删除；
 *  - 多选（右键项在选中集合内且 >1 项）：整批复制 / 复制完整路径（N 项）/ 删除（N 项）（2026-12-31）；
 *  - 空白区：粘贴 / 复制当前路径 / 打开文件管理器 / 新建文件夹 / 新建文件（2026-12-31）；
 * 点外面 / Esc 关闭；样式复用任务菜单（.task-menu）。
 */
import { useEffect, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { menuPortalHost, useMenuPosition } from '../../shared/menu-position'
import {
  IconCopy,
  IconFile,
  IconFolder,
  IconPaste,
  IconRename,
  IconTrash
} from '../../../shared/icons/index'

/** 菜单项图标包裹（对齐 svn-git .ctx-icon 列宽 18px；2026-12-31） */
function MenuIcon({ children }: { children: ReactElement }): ReactElement {
  return (
    <span className="task-menu-icon" aria-hidden="true">
      {children}
    </span>
  )
}

export interface FileClipItem {
  /** 源文件/文件夹的绝对路径（粘贴时交给主进程复制） */
  abs: string
  name: string
  isDir: boolean
}

export const FILE_CLIPBOARD_KEY = 'pet.work.fileClipboard'

export function loadFileClipboard(): FileClipItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FILE_CLIPBOARD_KEY) ?? '[]') as unknown
    if (!Array.isArray(raw)) return []
    return raw
      .filter(
        (item): item is FileClipItem =>
          Boolean(item) &&
          typeof (item as FileClipItem).abs === 'string' &&
          typeof (item as FileClipItem).name === 'string'
      )
      .map((item) => ({ abs: item.abs, name: item.name, isDir: item.isDir === true }))
  } catch {
    return []
  }
}

export function saveFileClipboard(items: FileClipItem[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(FILE_CLIPBOARD_KEY)
    else localStorage.setItem(FILE_CLIPBOARD_KEY, JSON.stringify(items))
  } catch {
    /* 隐私模式：仅本次生效 */
  }
}

/** 多选菜单条目（rel 相对当前浏览根；2026-12-31） */
export interface FileMenuEntry {
  rel: string
  name: string
  isDir: boolean
}

export type FileMenuState =
  | {
      kind: 'item'
      rel: string
      name: string
      isDir: boolean
      /** 已删除的改动项等没有磁盘实体：仅可查看，不提供操作 */
      disabled?: boolean
      /** 多选集合（右键项在选中集合内且 >1 项）：菜单作用于整个集合（2026-12-31） */
      multi?: FileMenuEntry[]
      x: number
      y: number
    }
  | { kind: 'blank'; x: number; y: number }

export interface FileMenuProps {
  menu: FileMenuState
  /** 剪贴板非空时才显示粘贴 */
  canPaste: boolean
  onClose: () => void
  onCopy: () => void
  /** destRel=null 表示粘贴到当前浏览目录；文件夹行传该文件夹相对路径 */
  onPaste: (destRel: string | null) => void
  onRename: () => void
  onDelete: () => void
  onNew: (kind: 'file' | 'dir') => void
  /** 复制完整路径（绝对路径；多选每行一个；对齐 svn-git；2026-12-31） */
  onCopyPath: (paths: string[]) => void
  /** 空白区：复制当前目录路径 / 打开文件管理器（2026-12-31） */
  onCopyCurrentPath: () => void
  onOpenFileManager: () => void
}

export default function FileMenu({
  menu,
  canPaste,
  onClose,
  onCopy,
  onPaste,
  onRename,
  onDelete,
  onNew,
  onCopyPath,
  onCopyCurrentPath,
  onOpenFileManager
}: FileMenuProps): ReactElement {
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

  const run = (action: () => void): void => {
    action()
    onClose()
  }

  const { ref, style } = useMenuPosition(menu.x, menu.y)
  const multi = menu.kind === 'item' && menu.multi && menu.multi.length > 1 ? menu.multi : null
  return createPortal(
    <div
      ref={ref}
      className="task-menu"
      role="menu"
      style={style}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {menu.kind === 'item' ? (
        <>
          <button
            type="button"
            className="task-menu-item"
            disabled={menu.disabled}
            onClick={() => run(onCopy)}
          >
            <MenuIcon>
              <IconCopy />
            </MenuIcon>
            {multi ? `复制（${multi.length} 项）` : '复制'}
          </button>
          {!multi && menu.isDir && !menu.disabled && canPaste ? (
            <button
              type="button"
              className="task-menu-item"
              onClick={() => run(() => onPaste(menu.rel))}
            >
              <MenuIcon>
                <IconPaste />
              </MenuIcon>
              粘贴到这里
            </button>
          ) : null}
          <button
            type="button"
            className="task-menu-item"
            disabled={menu.disabled}
            onClick={() => run(() => onCopyPath(multi ? multi.map((entry) => entry.rel) : [menu.rel]))}
          >
            <MenuIcon>
              <IconCopy />
            </MenuIcon>
            {multi ? `复制完整路径（${multi.length} 项）` : '复制完整路径'}
          </button>
          {!multi ? (
            <>
              <div className="task-menu-sep" aria-hidden="true" />
              <button
                type="button"
                className="task-menu-item"
                disabled={menu.disabled}
                onClick={() => run(onRename)}
              >
                <MenuIcon>
                  <IconRename />
                </MenuIcon>
                重命名
              </button>
            </>
          ) : null}
          <div className="task-menu-sep" aria-hidden="true" />
          <button
            type="button"
            className="task-menu-item task-menu-item-danger"
            disabled={menu.disabled}
            onClick={() => run(onDelete)}
          >
            <MenuIcon>
              <IconTrash />
            </MenuIcon>
            {multi ? `删除（${multi.length} 项）` : '删除'}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="task-menu-item"
            disabled={!canPaste}
            title={canPaste ? '' : '先右键文件「复制」'}
            onClick={() => run(() => onPaste(null))}
          >
            <MenuIcon>
              <IconPaste />
            </MenuIcon>
            粘贴
          </button>
          <button
            type="button"
            className="task-menu-item"
            onClick={() => run(onCopyCurrentPath)}
          >
            <MenuIcon>
              <IconCopy />
            </MenuIcon>
            复制当前路径
          </button>
          <button
            type="button"
            className="task-menu-item"
            onClick={() => run(onOpenFileManager)}
          >
            <MenuIcon>
              <IconFolder />
            </MenuIcon>
            打开文件管理器
          </button>
          <div className="task-menu-sep" aria-hidden="true" />
          <button type="button" className="task-menu-item" onClick={() => run(() => onNew('dir'))}>
            <MenuIcon>
              <IconFolder />
            </MenuIcon>
            新建文件夹
          </button>
          <button type="button" className="task-menu-item" onClick={() => run(() => onNew('file'))}>
            <MenuIcon>
              <IconFile />
            </MenuIcon>
            新建文件
          </button>
        </>
      )}
    </div>,
    menuPortalHost()
  )
}
