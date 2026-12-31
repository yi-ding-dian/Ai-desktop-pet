/**
 * 文件改动详情（2026-12-27）：点选文件后在文件标签底部展开。
 * 展示该文件在本任务里的全部改动步骤（复刻任务面板的 TaskDiff：路径、+/- 行、diff 行）。
 */
import type { ReactElement } from 'react'
import type { VcsType } from '../../../../electron/ipc/channels'
import TaskDiff from '../../task/agent-flow/TaskDiff'
import RoundInputTip from '../../shared/RoundInputTip'
import { MiniIcon } from './FileIcons'
import { VcsBadge } from './FileViews'
import {
  baseName,
  fileChangeLabel,
  fileChangeLetter,
  vcsCodeLabel,
  vcsCodeToStatus,
  type FileChangeEntry,
  type FileChangeRound
} from '../lib/file-changes'
import { parseUnifiedDiff } from '../lib/vcs-diff'

/** 版本库改动详情（2026-12-31）：「版本库改动」模式点选文件后展示状态与版本库 diff */
export interface FileDetailVcs {
  type: VcsType
  /** 统一状态码：M/A/D/C/R/! */
  code: string
  loading: boolean
  output: string
  error: string | null
}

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
  vcs,
  onClose,
  onShowInTask
}: {
  /** 相对工作区的文件路径 */
  path: string
  change?: FileChangeEntry
  /** 全部轮次（步骤按轮显示「第 N 轮」标签，悬浮看该轮完整输入；2026-12-29） */
  rounds?: readonly FileChangeRound[]
  /** 版本库改动详情（传入时按版本库模式渲染：状态 + svn/git diff；2026-12-31） */
  vcs?: FileDetailVcs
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
        {vcs ? (
          <>
            <VcsBadge codes={vcs.code ? [vcs.code] : []} />
            <span className="work-files-detail-kind">
              {vcs.code ? vcsCodeLabel(vcs.code) : '无改动'}
            </span>
            <span className="work-files-detail-origin" title="只读查询自工作区版本库状态">
              {vcs.type === 'git' ? 'Git' : 'SVN'}
            </span>
          </>
        ) : change ? (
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
        {vcs ? (
          vcs.code === '' ? (
            <div className="work-files-detail-note">没有版本库改动（干净）。</div>
          ) : vcs.code === '?' ? (
            <div className="work-files-detail-note">未跟踪文件（不在版本库中），没有版本库差异。</div>
          ) : vcs.code === 'I' ? (
            <div className="work-files-detail-note">已忽略文件（不在版本库中），没有版本库差异。</div>
          ) : vcs.code === 'X' ? (
            <div className="work-files-detail-note">外部引用（不在当前工作副本内），没有版本库差异。</div>
          ) : vcs.loading ? (
            <div className="work-files-detail-note">正在读取版本库差异…</div>
          ) : vcs.error ? (
            <div className="work-files-detail-note">{vcs.error}</div>
          ) : vcs.output.trim().length === 0 ? (
            <div className="work-files-detail-note">
              没有可显示的差异（删除/二进制/仅属性变更的文件可能没有 diff 文本）。
            </div>
          ) : (() => {
            const diff = parseUnifiedDiff(vcs.output, path)
            return diff ? (
              <TaskDiff diff={diff} hidePath />
            ) : (
              <pre className="work-files-vcs-raw pui-scroll">{vcs.output.slice(0, 4000)}</pre>
            )
          })()
        ) : !change ? (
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
                        >
                          第 {roundItem.round} 轮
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
