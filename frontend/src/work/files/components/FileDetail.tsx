/**
 * 文件改动详情（2026-12-27）：点选文件后在文件标签底部展开。
 * 展示该文件在本任务里的全部改动步骤（复刻任务面板的 TaskDiff：路径、+/- 行、diff 行）。
 */
import type { ReactElement } from 'react'
import TaskDiff from '../../task/agent-flow/TaskDiff'
import RoundInputTip from '../../shared/RoundInputTip'
import { MiniIcon } from './FileIcons'
import {
  baseName,
  fileChangeLabel,
  fileChangeLetter,
  type FileChangeEntry,
  type FileChangeRound
} from '../lib/file-changes'

function clock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export default function FileDetail({
  path,
  change,
  rounds = [],
  onClose,
  onShowInTask
}: {
  /** 相对工作区的文件路径 */
  path: string
  change?: FileChangeEntry
  /** 全部轮次（步骤按轮显示「第 N 轮」标签，悬浮看该轮完整输入；2026-12-29） */
  rounds?: readonly FileChangeRound[]
  onClose: () => void
  /** 任务/文件联动：切回任务标签并定位到该步骤（2026-12-27） */
  onShowInTask?: (stepId: string) => void
}): ReactElement {
  const name = baseName(path)
  return (
    <div className="work-files-detail">
      <div className="work-files-detail-head">
        <span className="work-files-detail-icon">
          <MiniIcon isDir={false} name={name} size={15} />
        </span>
        <span className="work-files-detail-name" title={path}>
          {name}
        </span>
        {change ? (
          <>
            <span className={`work-files-badge work-files-badge-${change.change}`}>
              {fileChangeLetter(change.change)}
            </span>
            <span className="work-files-detail-kind">{fileChangeLabel(change.change)}</span>
            <span className="work-files-detail-origin" title="以下改动来自当前会话的任务步骤">
              本任务
            </span>
            {change.added + change.deleted > 0 ? (
              <span className="work-files-detail-stat">
                <span className="work-files-stat-add">+{change.added}</span>{' '}
                <span className="work-files-stat-del">−{change.deleted}</span>
              </span>
            ) : null}
          </>
        ) : (
          <span className="work-files-detail-kind">未改动</span>
        )}
        <button
          type="button"
          className="work-files-detail-close"
          aria-label="关闭改动详情"
          title="关闭"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="work-files-detail-path" title={path}>
        {path}
      </div>
      <div className="work-files-detail-body pui-scroll">
        {!change ? (
          <div className="work-files-detail-note">本任务没有改动这个文件（只看改动请点上方「变更」筛选）。</div>
        ) : change.steps.length === 0 ? (
          <div className="work-files-detail-note">没有记录到具体改动。</div>
        ) : (
          change.steps.map((step, index) => (
            <div className="work-files-detail-step" key={`${step.stepId}:${index}`}>
              <div className="work-files-detail-step-head">
                {step.round
                  ? (() => {
                      const roundItem = rounds.find((item) => item.round === step.round)
                      return roundItem ? (
                        <RoundInputTip
                          className="work-files-detail-step-round"
                          round={roundItem.round}
                          input={roundItem.input}
                          startedAt={roundItem.startedAt}
                          beforeCompact={roundItem.beforeCompact}
                        >
                          {roundItem.beforeCompact
                            ? `压缩前 · 第 ${roundItem.round} 轮`
                            : `第 ${roundItem.round} 轮`}
                        </RoundInputTip>
                      ) : null
                    })()
                  : null}
                <span className={`work-files-detail-step-kind kind-${step.change}`}>
                  {fileChangeLabel(step.change)}
                </span>
                <span className="work-files-detail-step-title" title={step.title}>
                  {step.title}
                </span>
                {step.added + step.deleted > 0 ? (
                  <span className="work-files-detail-step-stat">
                    <span className="work-files-stat-add">+{step.added}</span>{' '}
                    <span className="work-files-stat-del">−{step.deleted}</span>
                  </span>
                ) : null}
                {onShowInTask ? (
                  <button
                    type="button"
                    className="work-files-detail-step-jump"
                    title="回到「任务」标签并定位到这一步"
                    onClick={() => onShowInTask(step.stepId)}
                  >
                    在任务中查看 →
                  </button>
                ) : null}
                <span className="work-files-detail-step-time">{clock(step.startedAt)}</span>
              </div>
              {step.diff && step.diff.lines.length > 0 ? (
                <TaskDiff
                  diff={step.diff}
                  hidePath={
                    Boolean(step.diff.path) &&
                    step.title
                      .replace(/\\/g, '/')
                      .includes((step.diff.path ?? '').replace(/\\/g, '/'))
                  }
                />
              ) : (
                <div className="work-files-detail-note">
                  {step.change === 'deleted'
                    ? '已移到系统回收站（可恢复），没有 diff 摘要。'
                    : '这一步没有记录 diff 摘要。'}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )
}
