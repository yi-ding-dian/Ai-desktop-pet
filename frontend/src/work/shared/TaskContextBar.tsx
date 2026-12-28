/**
 * 「任务 / 文件」共用的当前任务上下文条（2026-12-27）：
 * 两个标签都在顶部显示同一条「当前会话 · 状态 · 本次改动 N 个文件」，并可互相跳转，
 * 让人一眼看出文件页显示的就是当前任务的工作区与改动。
 */
import type { ReactElement } from 'react'
import type { AgentState } from '../../../electron/ipc/channels'
import type { FileChangeCounts } from '../files/lib/file-changes'

const STATUS_TEXT: Record<AgentState['status'], string> = {
  idle: '待命',
  queued: '排队中',
  preparing: '准备中',
  running: '执行中',
  waiting: '等你确认',
  planned: '待执行',
  done: '已完成',
  failed: '出错了',
  cancelled: '已中止'
}

export interface TaskContextBarProps {
  /** task = 任务页（提供「查看文件 →」）；files = 文件页（提供「在任务中查看 →」） */
  variant: 'task' | 'files'
  taskActive: boolean
  title?: string
  status?: AgentState['status']
  counts?: FileChangeCounts
  /** task 变体：切到文件标签 */
  onShowFiles?: () => void
  /** task 变体：关闭横幅（有新文件改动时会再次显示；2026-12-28） */
  onClose?: () => void
  /** files 变体：切到任务标签 */
  onShowTask?: () => void
}

const EMPTY_COUNTS: FileChangeCounts = { total: 0, created: 0, modified: 0, deleted: 0 }

export default function TaskContextBar({
  variant,
  taskActive,
  title,
  status = 'idle',
  counts = EMPTY_COUNTS,
  onShowFiles,
  onClose,
  onShowTask
}: TaskContextBarProps): ReactElement {
  if (!taskActive) {
    return (
      <div className="work-ctx-bar work-ctx-bar-muted" role="note">
        <span className="work-ctx-dot work-ctx-dot-idle" aria-hidden="true" />
        <span className="work-ctx-title">未选中任务</span>
        <span className="work-ctx-sep">·</span>
        <span className="work-ctx-note">
          正在浏览默认工作区（左侧选一个会话，即可看到该任务的改动文件）
        </span>
      </div>
    )
  }
  const text = (title ?? '').trim() || '当前任务'
  const statusText =
    status === 'waiting' ? '等你确认 / 回答' : STATUS_TEXT[status]
  return (
    <div className={`work-ctx-bar work-ctx-bar-${variant}`} role="note">
      <span className={`work-ctx-dot work-ctx-dot-${status}`} aria-hidden="true" />
      <span className="work-ctx-label">当前会话</span>
      <span className="work-ctx-title" title={text}>
        {text}
      </span>
      <span className={`work-ctx-status work-ctx-status-${status}`}>{statusText}</span>
      <span className="work-ctx-sep">·</span>
      <span
        className="work-ctx-changes"
        title={`本任务改动：新增 ${counts.created} · 修改 ${counts.modified} · 删除 ${counts.deleted}`}
      >
        本次改动 <b>{counts.total}</b> 个文件
        {counts.total > 0 ? (
          <span className="work-ctx-counts">
            {counts.created > 0 ? (
              <span className="work-ctx-count created">A {counts.created}</span>
            ) : null}
            {counts.modified > 0 ? (
              <span className="work-ctx-count modified">M {counts.modified}</span>
            ) : null}
            {counts.deleted > 0 ? (
              <span className="work-ctx-count deleted">D {counts.deleted}</span>
            ) : null}
          </span>
        ) : null}
      </span>
      {variant === 'task' ? (
        <button
          type="button"
          className="work-ctx-action"
          title="切到「文件」标签查看本任务改动的文件"
          onClick={onShowFiles}
        >
          查看文件 →
        </button>
      ) : (
        <button
          type="button"
          className="work-ctx-action"
          title="回到「任务」标签查看这个任务的进度"
          onClick={onShowTask}
        >
          在任务中查看 →
        </button>
      )}
      <span className="work-ctx-spacer" />
      {onClose ? (
        <button
          type="button"
          className="work-ctx-close"
          title="关闭横幅（有新改动会再次提示）"
          aria-label="关闭横幅"
          onClick={onClose}
        >
          ×
        </button>
      ) : null}
    </div>
  )
}

