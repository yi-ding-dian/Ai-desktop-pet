/**
 * 文件修改 diff 摘要（2026-12-25）：任务工具行下方默认展示的紧凑 diff。
 *
 * 默认只显示前 10 行（看相关上下文即可），可展开全部（后端最多记录 400 行，
 * 超出部分提示未保存/见轨迹）。+ 绿色、- 红色、上下文灰色，改动块间省略行灰色斜体。
 * 2026-12-27 起每行带行号（单列，对齐 svn-git diff 观感：删除行显示旧行号，
 * 新增/上下文行显示新行号）；旧记录没有行号时不显示行号列。
 */
import { useState, type ReactElement } from 'react'
import type { AgentStepDiff } from '../../../../electron/ipc/channels'

const DEFAULT_VISIBLE_LINES = 10

export default function TaskDiff({
  diff,
  onOpen,
  hidePath = false
}: {
  diff: AgentStepDiff
  /** 切到文件标签查看这个文件（2026-12-27；不传则路径不可点） */
  onOpen?: () => void
  /** 上方标题已包含同一路径时不再重复显示（2026-12-27；统计与「查看文件 →」保留） */
  hidePath?: boolean
}): ReactElement | null {
  const [expanded, setExpanded] = useState(false)
  if (diff.lines.length === 0 && !diff.omitted) return null
  const totalKnown = diff.lines.length + (diff.omitted ?? 0)
  const hasMore = diff.lines.length > DEFAULT_VISIBLE_LINES || (diff.omitted ?? 0) > 0
  const visible = expanded ? diff.lines : diff.lines.slice(0, DEFAULT_VISIBLE_LINES)
  /** 行号（2026-12-27）：新记录带旧/新行号；旧记录没有 → 不渲染行号列，保持原样 */
  const showLineNos = diff.lines.some(
    (line) => line.oldLine !== undefined || line.newLine !== undefined
  )
  const showPath = Boolean(diff.path) && !hidePath
  return (
    <div className="task-diff">
      <div className={`task-diff-head${showPath ? '' : ' task-diff-head-end'}`}>
        {showPath ? (
          onOpen ? (
            <button
              type="button"
              className="task-diff-path task-diff-path-link"
              title={`在「文件」标签查看 ${diff.path}`}
              onClick={onOpen}
            >
              {diff.path}
            </button>
          ) : (
            <span className="task-diff-path" title={diff.path}>
              {diff.path}
            </span>
          )
        ) : null}
        <span className="task-diff-stat task-diff-stat-add">+{diff.added}</span>
        <span className="task-diff-stat task-diff-stat-del">−{diff.deleted}</span>
        {hasMore && !expanded ? (
          <span className="task-diff-count">共 {totalKnown} 行差量</span>
        ) : null}
        {onOpen ? (
          <button
            type="button"
            className="task-diff-open"
            title="切到「文件」标签查看这个文件（含完整改动详情）"
            onClick={onOpen}
          >
            查看文件 →
          </button>
        ) : null}
      </div>
      <div className="task-diff-lines pui-scroll">
        {visible.map((line, index) => (
          <div key={index} className={`task-diff-line task-diff-line-${line.kind}`}>
            {showLineNos ? (
              <span className="task-diff-no" aria-hidden="true">
                {line.kind === 'del'
                  ? (line.oldLine ?? '')
                  : (line.newLine ?? line.oldLine ?? '')}
              </span>
            ) : null}
            <span className="task-diff-prefix" aria-hidden="true">
              {line.kind === 'add'
                ? '+'
                : line.kind === 'del'
                  ? '-'
                  : line.kind === 'meta'
                    ? '…'
                    : ' '}
            </span>
            <span className="task-diff-text">{line.text}</span>
          </div>
        ))}
      </div>
      {hasMore ? (
        <button
          type="button"
          className="task-diff-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : `展开全部（共 ${totalKnown} 行）`}
        </button>
      ) : null}
      {expanded && (diff.omitted ?? 0) > 0 ? (
        <div className="task-diff-omitted">
          仅记录了前 {diff.lines.length} 行，其余 {diff.omitted} 行未保存（完整修改见轨迹）
        </div>
      ) : null}
    </div>
  )
}
