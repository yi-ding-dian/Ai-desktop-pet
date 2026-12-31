/**
 * 文件标签搜索结果视图（2026-12-27）：
 *  - ContentHitsView：内容搜索命中（文件名 + 路径:行号 + 命中行，关键词高亮）
 *  - LineResultsView：行数筛选命中（文件名 + 所在目录 + 角标 + 行数）
 */
import type { ReactElement, ReactNode } from 'react'
import type { WorkspaceContentHit, WorkspaceLineMatch } from '../../../../electron/ipc/channels'
import { MiniIcon } from './FileIcons'
import { FileBadge } from './FileViews'
import {
  baseName,
  fileChangeLabel,
  fileChangeLetter,
  type FileChangeMap
} from '../lib/file-changes'
import { formatLineCount } from '../lib/search-utils'

/** 关键词高亮（大小写不敏感；高频词最多标 50 处，避免超长行把 DOM 撑爆） */
function Highlight({ text, query }: { text: string; query: string }): ReactElement {
  const q = query.trim().toLowerCase()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const parts: ReactNode[] = []
  let from = 0
  let at = lower.indexOf(q, from)
  let count = 0
  while (at >= 0 && count < 50) {
    if (at > from) parts.push(text.slice(from, at))
    parts.push(
      <mark key={`${at}:${count}`} className="work-files-hit-mark">
        {text.slice(at, at + q.length)}
      </mark>
    )
    from = at + q.length
    at = lower.indexOf(q, from)
    count += 1
  }
  if (from < text.length) parts.push(text.slice(from))
  return <>{parts}</>
}

function dirOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index >= 0 ? path.slice(0, index) : ''
}

export function ContentHitsView({
  hits,
  query,
  selected,
  changes,
  onSelect,
  onOpen
}: {
  hits: WorkspaceContentHit[]
  query: string
  selected: string | null
  changes: FileChangeMap
  onSelect: (path: string) => void
  onOpen: (path: string) => void
}): ReactElement {
  return (
    <div className="work-files-hits pui-scroll" role="list">
      {hits.map((hit) => {
        const change = changes.get(hit.path)
        const dir = dirOf(hit.path)
        return (
          <div
            key={`${hit.path}:${hit.line}`}
            data-rel={hit.path}
            role="listitem"
            className={`work-files-hit${selected === hit.path ? ' selected' : ''}`}
            title={`${hit.path}:${hit.line}`}
            onClick={() => onSelect(hit.path)}
            onDoubleClick={() => onOpen(hit.path)}
          >
            <div className="work-files-hit-head">
              <span className="work-files-hit-icon">
                <MiniIcon isDir={false} name={baseName(hit.path)} size={14} />
              </span>
              <span className="work-files-hit-name">{baseName(hit.path)}</span>
              <span className="work-files-hit-line">:{hit.line}</span>
              {dir ? <span className="work-files-hit-dir">{dir}</span> : null}
              {change ? <FileBadge entry={change} /> : null}
            </div>
            <div className="work-files-hit-text">
              <Highlight text={hit.text} query={query} />
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function LineResultsView({
  items,
  selected,
  changes,
  onSelect,
  onOpen
}: {
  items: WorkspaceLineMatch[]
  selected: string | null
  changes: FileChangeMap
  onSelect: (path: string) => void
  onOpen: (path: string) => void
}): ReactElement {
  return (
    <div className="work-files-list pui-scroll" role="list">
      <div className="work-files-row work-files-row-lines work-files-row-head" aria-hidden="true">
        <span className="work-files-row-icon" />
        <span className="work-files-row-name">名称</span>
        <span className="work-files-row-badge" />
        <span className="work-files-row-linecount">行数</span>
      </div>
      {items.map((item) => {
        const change = changes.get(item.rel)
        const dir = dirOf(item.rel)
        const letter = change ? fileChangeLetter(change.change) : ''
        return (
          <div
            key={item.rel}
            role="listitem"
            className={`work-files-row work-files-row-lines${selected === item.rel ? ' selected' : ''}`}
            title={change ? `${item.rel}（${fileChangeLabel(change.change)}）` : item.rel}
            onClick={() => onSelect(item.rel)}
            onDoubleClick={() => onOpen(item.rel)}
          >
            <span className="work-files-row-icon">
              <MiniIcon isDir={false} name={item.name} size={16} />
            </span>
            <span className="work-files-row-name">
              <span className="work-files-row-title">{item.name}</span>
              {dir ? <span className="work-files-row-dir">{dir}</span> : null}
            </span>
            <span className="work-files-row-badge">
              {change ? <FileBadge entry={change} /> : null}
            </span>
            <span className="work-files-row-linecount" aria-label={letter || undefined}>
              {formatLineCount(item.lines)}
            </span>
          </div>
        )
      })}
    </div>
  )
}
