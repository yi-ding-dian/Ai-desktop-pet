/**
 * 文件标签的三种视图（2026-12-27）：浏览（网格）/ 列表 / 树。
 * 只消费 FileItem（file-item.ts）——目录浏览与改动过滤共用同一套渲染。
 */
import {
  useMemo,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import type { WorkspaceDirEntry } from '../../../../electron/ipc/channels'
import { agentBridge } from '../../task/agent-bridge'
import { errorText } from '../../task/error-text'
import { GridIcon, MiniIcon } from './FileIcons'
import ImageThumb from './ImageThumb'
import { dirOfPath, WORKSPACE_DIR_MIME, WORKSPACE_ITEMS_MIME } from '../../shared/workspace-path'
import {
  fileChangeLabel,
  fileChangeLetter,
  vcsCodeLabel,
  formatFileSize,
  formatMtime,
  toAbsPath,
  type ChangeTreeNode,
  type FileChangeEntry,
  type FileChangeMap
} from '../lib/file-changes'
import { itemsFromEntries, type FileItem, type ItemTreeNode } from '../lib/file-item'
import { formatLineCount } from '../lib/search-utils'
import { formatDirSize, type DirSizeState } from '../hooks/useDirSizes'

/** 版本库状态码 → 角标配色类名（对齐 svn-git：M 黄 / A 绿 / D 红 / ! 紫 / ? 灰，干净 √ 绿） */
function vcsBadgeClass(code: string): string {
  switch (code) {
    case 'M':
      return 'modified'
    case 'A':
      return 'created'
    case 'D':
      return 'deleted'
    case 'C':
      return 'conflict'
    case 'R':
      return 'replaced'
    case '!':
      return 'missing'
    case '~':
      return 'type'
    case '?':
      return 'untracked'
    case 'I':
      return 'ignored'
    case 'X':
      return 'external'
    default:
      return 'other'
  }
}

/**
 * 版本库状态角标（2026-12-31，对齐 svn-git）：空 = 干净绿色 ✓；多码并排（目录聚合）；
 * count > 0（目录）再显示蓝色变更项数徽标（对齐 svn-git 网格的 M + 数字效果）。
 */
export function VcsBadge({
  codes,
  count = 0,
  onCodeClick
}: {
  codes: string[]
  count?: number
  /** 点击状态码（目录角标定位用；I 同 svn-git 不可点；数量徽标不可点） */
  onCodeClick?: (code: string) => void
}): ReactElement {
  return (
    <span className="work-files-vcs-badges">
      {codes.length === 0 ? (
        <span className="work-files-vcs-badge work-files-vcs-clean" title="无改动（干净）">
          ✓
        </span>
      ) : (
        codes.map((code) => {
          const clickable = Boolean(onCodeClick) && code !== 'I'
          return (
            <span
              key={code}
              className={`work-files-vcs-badge work-files-vcs-${vcsBadgeClass(code)}${
                clickable ? ' clickable' : ''
              }`}
              title={`${vcsCodeLabel(code)}（版本库状态 ${code}）${
                clickable ? ' · 点击定位最近的该状态文件（连点切换下一个）' : ''
              }`}
              onClick={
                clickable
                  ? (event) => {
                      event.stopPropagation()
                      onCodeClick?.(code)
                    }
                  : undefined
              }
              onDoubleClick={clickable ? (event) => event.stopPropagation() : undefined}
            >
              {code}
            </span>
          )
        })
      )}
      {count > 0 ? (
        <span className="work-files-vcs-count" title={`${count} 项改动`}>
          {count}
        </span>
      ) : null}
    </span>
  )
}

/** 条目角标：版本库模式用版本库角标（含干净 √），其余模式用改动角标 */
export function ItemBadge({
  item,
  onVcsBadgeClick
}: {
  item: FileItem
  onVcsBadgeClick?: (code: string) => void
}): ReactElement | null {
  if (item.vcsCodes !== undefined) {
    return (
      <VcsBadge
        codes={item.vcsCodes}
        count={item.vcsCount}
        onCodeClick={item.isDir ? onVcsBadgeClick : undefined}
      />
    )
  }
  if (item.change) return <FileBadge entry={item.change} />
  return null
}

/** 改动角标（A 新增 / M 修改 / D 删除；版本库模式显示原始状态码如 C 冲突） */
export function FileBadge({ entry }: { entry: FileChangeEntry }): ReactElement {
  const letter = entry.vcsCode ?? fileChangeLetter(entry.change)
  const label = entry.vcsCode ? vcsCodeLabel(entry.vcsCode) : fileChangeLabel(entry.change)
  const title = entry.vcsCode
    ? `${label}（版本库状态 ${entry.vcsCode}）`
    : `${label}（本任务 +${entry.added} −${entry.deleted}）`
  return (
    <span className={`work-files-badge work-files-badge-${entry.change}`} title={title}>
      {letter}
    </span>
  )
}

export interface FileViewHandlers {
  selected: string | null
  onSelect: (item: FileItem) => void
  onOpenDir: (item: FileItem) => void
  onOpenFile: (item: FileItem) => void
  /** 条目右键（2026-12-28）：坐标用于弹出文件菜单 */
  onContextMenu?: (item: FileItem, x: number, y: number) => void
  /** 版本库模式：点击目录状态角标（2026-12-31；定位到最近的该状态改动文件，对齐 svn-git） */
  onVcsBadgeClick?: (item: FileItem, code: string) => void
  /** 多选集合（Ctrl/Shift 多选高亮；2026-12-31） */
  multiSelected?: Set<string>
  /** 点击选择（带事件区分 Ctrl/Shift 多选；ordered=当前视图顺序，Shift 范围选用；2026-12-31） */
  onSelectWithEvent?: (item: FileItem, event: ReactMouseEvent, ordered: FileItem[]) => void
}

function metaText(item: FileItem, dirSizes?: Map<string, DirSizeState>): string {
  if (item.fromChanges) return item.deleted ? '已删除' : ''
  if (item.lineCount !== undefined) return formatLineCount(item.lineCount)
  if (item.deleted) return '已删除'
  if (item.isDir) {
    // 文件夹大小异步统计（与 svn-git 一致：加载中 "…"，超限加 "+"；链接失效不统计）
    if (item.linkBroken) return ''
    return (
      formatDirSize(dirSizes?.get(item.rel)) ??
      (item.change
        ? item.change.vcsCode
          ? vcsCodeLabel(item.change.vcsCode)
          : fileChangeLabel(item.change.change)
        : '')
    )
  }
  if (item.linkBroken) return '链接失效'
  return formatFileSize(item.size)
}

/** 拖拽文件项到任务侧栏（2026-12-28）：把「目标工作区目录」写进自定义 MIME（文件取所在目录） */
function beginWorkspaceDrag(
  event: DragEvent<HTMLDivElement>,
  item: FileItem,
  workspace?: string
): void {
  if (!workspace || item.deleted || item.linkBroken) {
    event.preventDefault()
    return
  }
  const abs = toAbsPath(workspace, item.rel)
  const dir = item.isDir ? abs : dirOfPath(abs)
  if (!dir) {
    event.preventDefault()
    return
  }
  event.dataTransfer.setData(WORKSPACE_DIR_MIME, dir)
  event.dataTransfer.setData(
    WORKSPACE_ITEMS_MIME,
    JSON.stringify([{ abs, isDir: item.isDir }])
  )
  event.dataTransfer.effectAllowed = 'copy'
}

/** 改动行数（+新增 −删除；改动平铺列表替代磁盘大小展示；2026-12-27） */
function ChangeLines({ entry }: { entry?: FileChangeEntry }): ReactElement | null {
  if (!entry || entry.added + entry.deleted <= 0) return null
  return (
    <>
      <span className="work-files-stat-add">+{entry.added}</span>{' '}
      <span className="work-files-stat-del">−{entry.deleted}</span>
    </>
  )
}

/** 网格视图（浏览）：图标 + 名称 + 大小/状态；双击文件夹进入、双击文件用系统程序打开 */
export function FileGrid({
  items,
  flat,
  workspace,
  dirSizes,
  selected,
  onSelect,
  onOpenDir,
  onOpenFile,
  onContextMenu,
  onVcsBadgeClick,
  multiSelected,
  onSelectWithEvent,
  flashRel
}: FileViewHandlers & {
  items: FileItem[]
  flat?: boolean
  workspace?: string
  dirSizes?: Map<string, DirSizeState>
  /** 定位脉冲高亮的条目（角标点击定位；2026-12-31） */
  flashRel?: string | null
}): ReactElement {
  return (
    <div className="work-files-grid pui-scroll">
      {items.map((item) => {
        const meta = metaText(item, dirSizes)
        const changeLines =
          item.fromChanges && !item.deleted && item.change && item.change.added + item.change.deleted > 0
        return (
          <div
            key={item.rel}
            data-rel={item.rel}
            className={`work-files-grid-item${
              selected === item.rel || Boolean(multiSelected?.has(item.rel)) ? ' selected' : ''
            }${
              item.deleted ? ' deleted' : ''
            }${item.linkBroken ? ' broken' : ''}${
              flashRel === item.rel ? ' work-files-locate-flash' : ''
            }`}
            title={item.rel}
            draggable={Boolean(workspace) && !item.deleted && !item.linkBroken}
            onDragStart={(event) => beginWorkspaceDrag(event, item, workspace)}
            onContextMenu={(event) => {
              if (!onContextMenu) return
              event.preventDefault()
              event.stopPropagation()
              onContextMenu(item, event.clientX, event.clientY)
            }}
            onClick={(event) => {
              if (onSelectWithEvent) {
                onSelectWithEvent(item, event, items)
                return
              }
              if (item.isDir) {
                if (item.change) onSelect(item)
              } else {
                onSelect(item)
              }
            }}
            onDoubleClick={() => {
              if (item.deleted || item.linkBroken) return
              if (item.isDir) onOpenDir(item)
              else onOpenFile(item)
            }}
          >
            <span className="work-files-grid-icon">
              <ImageThumb
                workspace={workspace ?? ''}
                rel={item.rel}
                name={item.name}
                size={item.size}
                mtime={item.mtime}
                isDir={item.isDir}
                deleted={item.deleted}
                linkBroken={item.linkBroken}
                box={40}
                fallback={<GridIcon isDir={item.isDir} name={item.name} size={40} />}
              />
              <ItemBadge
                item={item}
                onVcsBadgeClick={
                  onVcsBadgeClick ? (code) => onVcsBadgeClick(item, code) : undefined
                }
              />
            </span>
            <span className={`work-files-grid-name${item.isDir ? ' dir' : ''}`}>{item.name}</span>
            {flat && item.dir ? (
              <span className="work-files-grid-sub" title={item.dir}>
                {item.dir}
              </span>
            ) : null}
            {meta ? (
              <span className="work-files-grid-meta">{meta}</span>
            ) : changeLines ? (
              <span className="work-files-grid-meta">
                <ChangeLines entry={item.change} />
              </span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/** 列表视图：图标 + 名称（+ 所在目录）+ 角标 + 大小 + 修改时间 */
export function FileList({
  items,
  flat,
  workspace,
  dirSizes,
  selected,
  onSelect,
  onOpenDir,
  onOpenFile,
  onContextMenu,
  onVcsBadgeClick,
  multiSelected,
  onSelectWithEvent,
  flashRel
}: FileViewHandlers & {
  items: FileItem[]
  flat?: boolean
  workspace?: string
  dirSizes?: Map<string, DirSizeState>
  /** 定位脉冲高亮的条目（角标点击定位；2026-12-31） */
  flashRel?: string | null
}): ReactElement {
  return (
    <div className="work-files-list pui-scroll" role="list">
      <div className="work-files-row work-files-row-head" aria-hidden="true">
        <span className="work-files-row-icon" />
        <span className="work-files-row-name">名称</span>
        <span className="work-files-row-badge" />
        <span className="work-files-row-size">大小</span>
        <span className="work-files-row-mtime">修改时间</span>
      </div>
      {items.map((item) => (
        <div
          key={item.rel}
          role="listitem"
          data-rel={item.rel}
          className={`work-files-row${
            selected === item.rel || Boolean(multiSelected?.has(item.rel)) ? ' selected' : ''
          }${
            item.deleted ? ' deleted' : ''
          }${item.isDir ? ' dir' : ''}${
            flashRel === item.rel ? ' work-files-locate-flash' : ''
          }`}
          title={item.rel}
          draggable={Boolean(workspace) && !item.deleted && !item.linkBroken}
          onDragStart={(event) => beginWorkspaceDrag(event, item, workspace)}
          onContextMenu={(event) => {
            if (!onContextMenu) return
            event.preventDefault()
            event.stopPropagation()
            onContextMenu(item, event.clientX, event.clientY)
          }}
          onClick={(event) => {
            if (onSelectWithEvent) {
              onSelectWithEvent(item, event, items)
              return
            }
            if (item.isDir) {
              if (item.change) onSelect(item)
            } else {
              onSelect(item)
            }
          }}
          onDoubleClick={() => {
            if (item.deleted || item.linkBroken) return
            if (item.isDir) onOpenDir(item)
            else onOpenFile(item)
          }}
        >
          <span className="work-files-row-icon">
            <ImageThumb
              workspace={workspace ?? ''}
              rel={item.rel}
              name={item.name}
              size={item.size}
              mtime={item.mtime}
              isDir={item.isDir}
              deleted={item.deleted}
              linkBroken={item.linkBroken}
              box={16}
              fallback={<MiniIcon isDir={item.isDir} name={item.name} size={16} />}
            />
          </span>
          <span className="work-files-row-name">
            <span className="work-files-row-title">{item.name}</span>
            {flat && item.dir ? <span className="work-files-row-dir">{item.dir}</span> : null}
          </span>
          <span className="work-files-row-badge">
            <ItemBadge
              item={item}
              onVcsBadgeClick={onVcsBadgeClick ? (code) => onVcsBadgeClick(item, code) : undefined}
            />
          </span>
          <span className="work-files-row-size">
            {item.fromChanges
              ? item.deleted || !item.change || item.change.added + item.change.deleted <= 0
                ? '—'
                : <ChangeLines entry={item.change} />
              : item.deleted
                ? '—'
                : item.isDir
                  ? formatDirSize(dirSizes?.get(item.rel)) || '—'
                  : formatFileSize(item.size)}
          </span>
          <span className="work-files-row-mtime">
            {item.deleted || item.fromChanges ? '—' : formatMtime(item.mtime)}
          </span>
        </div>
      ))}
    </div>
  )
}

/** 树视图 · 目录浏览：展开目录时懒加载下一层（不一次性递归整个工作区） */
function DirTreeNode({
  item,
  depth,
  workspace,
  changes,
  showHidden,
  handlers,
  decorate,
  flashRel
}: {
  item: FileItem
  depth: number
  workspace: string
  changes: FileChangeMap
  showHidden: boolean
  handlers: FileViewHandlers
  /** 给懒加载出来的子项补角标（版本库模式用；2026-12-31） */
  decorate?: (items: FileItem[]) => FileItem[]
  /** 定位脉冲高亮的条目（角标点击定位；2026-12-31） */
  flashRel?: string | null
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const [rawEntries, setRawEntries] = useState<WorkspaceDirEntry[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const children = useMemo(() => {
    if (!rawEntries) return null
    const visible = showHidden ? rawEntries : rawEntries.filter((entry) => !entry.name.startsWith('.'))
    const items = itemsFromEntries(visible, item.rel, changes)
    return decorate ? decorate(items) : items
  }, [rawEntries, item.rel, changes, showHidden, decorate])

  const toggle = (): void => {
    if (!item.isDir) return
    const next = !expanded
    setExpanded(next)
    if (!next || rawEntries !== null || loading) return
    const api = agentBridge()
    if (!api?.listDir) {
      setError('文件浏览不可用：请重启应用')
      return
    }
    setLoading(true)
    setError(null)
    api
      .listDir(workspace, item.rel)
      .then((result) => {
        if (result.ok) setRawEntries(result.listing.entries)
        else setError(result.error)
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setLoading(false))
  }

  const meta = metaText(item)
  return (
    <>
      <div
        data-rel={item.rel}
        className={`work-files-tree-row${item.isDir ? ' dir' : ''}${
          handlers.selected === item.rel || Boolean(handlers.multiSelected?.has(item.rel))
            ? ' selected'
            : ''
        }${item.deleted ? ' deleted' : ''}${
          flashRel === item.rel ? ' work-files-locate-flash' : ''
        }`}
        style={{ paddingLeft: 8 + depth * 14 }}
        title={item.rel}
        draggable={!item.deleted && !item.linkBroken}
        onDragStart={(event) => beginWorkspaceDrag(event, item, workspace)}
        onContextMenu={(event) => {
          if (!handlers.onContextMenu) return
          event.preventDefault()
          event.stopPropagation()
          handlers.onContextMenu(item, event.clientX, event.clientY)
        }}
        onClick={(event) => {
          if (item.isDir) {
            toggle()
            return
          }
          if (handlers.onSelectWithEvent) {
            handlers.onSelectWithEvent(item, event, [])
            return
          }
          handlers.onSelect(item)
        }}
        onDoubleClick={() => {
          if (item.deleted || item.linkBroken || item.isDir) return
          handlers.onOpenFile(item)
        }}
      >
        <span className="work-files-tree-caret" aria-hidden="true">
          {item.isDir ? (expanded ? '▾' : '▸') : ''}
        </span>
        <span className="work-files-tree-icon">
          <ImageThumb
            workspace={workspace}
            rel={item.rel}
            name={item.name}
            size={item.size}
            mtime={item.mtime}
            isDir={item.isDir}
            deleted={item.deleted}
            linkBroken={item.linkBroken}
            box={15}
            fallback={<MiniIcon isDir={item.isDir} name={item.name} size={15} />}
          />
        </span>
        <span className="work-files-tree-name">{item.name}</span>
        <ItemBadge
          item={item}
          onVcsBadgeClick={
            handlers.onVcsBadgeClick ? (code) => handlers.onVcsBadgeClick?.(item, code) : undefined
          }
        />
        {meta ? <span className="work-files-tree-meta">{meta}</span> : null}
      </div>
      {item.isDir && expanded ? (
        loading ? (
          <div className="work-files-tree-hint" style={{ paddingLeft: 8 + (depth + 1) * 14 }}>
            加载中…
          </div>
        ) : error ? (
          <div className="work-files-tree-hint error" style={{ paddingLeft: 8 + (depth + 1) * 14 }}>
            {error}
          </div>
        ) : children && children.length > 0 ? (
          children.map((child) => (
            <DirTreeNode
              key={child.rel}
              item={child}
              depth={depth + 1}
              workspace={workspace}
              changes={changes}
              showHidden={showHidden}
              handlers={handlers}
              decorate={decorate}
              flashRel={flashRel}
            />
          ))
        ) : (
          <div className="work-files-tree-hint" style={{ paddingLeft: 8 + (depth + 1) * 14 }}>
            （空文件夹）
          </div>
        )
      ) : null}
    </>
  )
}

/** 树视图（目录浏览入口）；refreshKey 变化时整棵树重挂载以重新取数据 */
export function DirTree({
  items,
  workspace,
  changes,
  showHidden = false,
  handlers,
  decorate,
  flashRel
}: {
  items: FileItem[]
  workspace: string
  changes: FileChangeMap
  showHidden?: boolean
  handlers: FileViewHandlers
  /** 给懒加载出来的子项补角标（版本库模式用；2026-12-31） */
  decorate?: (items: FileItem[]) => FileItem[]
  /** 定位脉冲高亮的条目（角标点击定位；2026-12-31） */
  flashRel?: string | null
}): ReactElement {
  return (
    <div className="work-files-tree pui-scroll" role="tree">
      {items.map((item) => (
        <DirTreeNode
          key={item.rel}
          item={item}
          depth={0}
          workspace={workspace}
          changes={changes}
          showHidden={showHidden}
          handlers={handlers}
          decorate={decorate}
          flashRel={flashRel}
        />
      ))}
    </div>
  )
}

/** 树视图（搜索结果）：按目录把命中的文件分组展示（目录默认展开，可折叠） */
export function ItemTree({
  nodes,
  workspace,
  selected,
  onSelectFile,
  onOpenFile
}: {
  nodes: ItemTreeNode[]
  workspace?: string
  selected: string | null
  onSelectFile: (item: FileItem) => void
  onOpenFile: (item: FileItem) => void
}): ReactElement {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const renderNodes = (list: ItemTreeNode[], depth: number): ReactElement[] =>
    list.map((node) => {
      if (node.dir) {
        const closed = collapsed.has(node.path)
        return (
          <div key={`d:${node.path}`}>
            <div
              className="work-files-tree-row dir"
              style={{ paddingLeft: 8 + depth * 14 }}
              title={node.path}
              onClick={() =>
                setCollapsed((current) => {
                  const next = new Set(current)
                  if (next.has(node.path)) next.delete(node.path)
                  else next.add(node.path)
                  return next
                })
              }
            >
              <span className="work-files-tree-caret" aria-hidden="true">
                {closed ? '▸' : '▾'}
              </span>
              <span className="work-files-tree-icon">
                <MiniIcon isDir name={node.name} size={15} />
              </span>
              <span className="work-files-tree-name">{node.name}</span>
            </div>
            {closed ? null : renderNodes(node.children ?? [], depth + 1)}
          </div>
        )
      }
      const item = node.item as FileItem
      return (
        <div
          key={`f:${node.path}`}
          data-rel={node.path}
          className={`work-files-tree-row${selected === node.path ? ' selected' : ''}${
            item.linkBroken ? ' deleted' : ''
          }`}
          style={{ paddingLeft: 8 + depth * 14 }}
          title={node.path}
          onClick={() => onSelectFile(item)}
          onDoubleClick={() => {
            if (!item.linkBroken) onOpenFile(item)
          }}
        >
          <span className="work-files-tree-caret" aria-hidden="true" />
          <span className="work-files-tree-icon">
            <ImageThumb
              workspace={workspace ?? ''}
              rel={item.rel}
              name={item.name}
              size={item.size}
              mtime={item.mtime}
              linkBroken={item.linkBroken}
              box={15}
              fallback={<MiniIcon isDir={false} name={node.name} size={15} />}
            />
          </span>
          <span className="work-files-tree-name">{node.name}</span>
          <ItemBadge item={item} />
          <span className="work-files-tree-meta">
            {item.lineCount !== undefined
              ? formatLineCount(item.lineCount)
              : item.linkBroken
                ? '链接失效'
                : formatFileSize(item.size)}
          </span>
        </div>
      )
    })
  return (
    <div className="work-files-tree pui-scroll" role="tree">
      {renderNodes(nodes, 0)}
    </div>
  )
}

/** 树视图（改动过滤）：按目录把命中的改动文件分组展示（目录默认展开，可折叠） */
export function ChangeTree({
  nodes,
  selected,
  onSelectFile,
  onOpenFile
}: {
  nodes: ChangeTreeNode[]
  selected: string | null
  onSelectFile: (path: string) => void
  onOpenFile: (path: string) => void
}): ReactElement {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const renderNodes = (list: ChangeTreeNode[], depth: number): ReactElement[] =>
    list.map((node) => {
      if (node.dir) {
        const closed = collapsed.has(node.path)
        return (
          <div key={`d:${node.path}`}>
            <div
              className="work-files-tree-row dir"
              style={{ paddingLeft: 8 + depth * 14 }}
              title={node.path}
              onClick={() =>
                setCollapsed((current) => {
                  const next = new Set(current)
                  if (next.has(node.path)) next.delete(node.path)
                  else next.add(node.path)
                  return next
                })
              }
            >
              <span className="work-files-tree-caret" aria-hidden="true">
                {closed ? '▸' : '▾'}
              </span>
              <span className="work-files-tree-icon">
                <MiniIcon isDir name={node.name} size={15} />
              </span>
              <span className="work-files-tree-name">{node.name}</span>
            </div>
            {closed ? null : renderNodes(node.children ?? [], depth + 1)}
          </div>
        )
      }
      const entry = node.entry
      const deleted = entry?.change === 'deleted'
      return (
        <div
          key={`f:${node.path}`}
          data-rel={node.path}
          className={`work-files-tree-row${selected === node.path ? ' selected' : ''}${
            deleted ? ' deleted' : ''
          }`}
          style={{ paddingLeft: 8 + depth * 14 }}
          title={node.path}
          onClick={() => onSelectFile(node.path)}
          onDoubleClick={() => {
            if (!deleted) onOpenFile(node.path)
          }}
        >
          <span className="work-files-tree-caret" aria-hidden="true" />
          <span className="work-files-tree-icon">
            <MiniIcon isDir={false} name={node.name} size={15} />
          </span>
          <span className="work-files-tree-name">{node.name}</span>
          {entry ? <FileBadge entry={entry} /> : null}
          {entry && entry.added + entry.deleted > 0 ? (
            <span className="work-files-tree-meta">
              <span className="work-files-stat-add">+{entry.added}</span>{' '}
              <span className="work-files-stat-del">−{entry.deleted}</span>
            </span>
          ) : null}
        </div>
      )
    })
  return (
    <div className="work-files-tree pui-scroll" role="tree">
      {renderNodes(nodes, 0)}
    </div>
  )
}
