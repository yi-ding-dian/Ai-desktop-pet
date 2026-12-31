/**
 * 「任务 / 文件」共用的当前任务上下文条（2026-12-27）：
 * 两个标签都在顶部显示同一条「当前会话 · 状态 · 本次改动 N 个文件」，并可互相跳转，
 * 让人一眼看出文件页显示的就是当前任务的工作区与改动。
 *
 * 2026-12-29：支持按用户轮次展示（轮次标签 16 字摘要 + 悬浮全文）、累计计数与
 * 「标记本轮已处理」（已处理轮次从当前改动统计隐藏，数据保留可按轮次回看）。
 */
import type { ReactElement, ReactNode } from 'react'
import type { AgentState } from '../../../electron/ipc/channels'
import { roundText, type FileChangeCounts } from '../files/lib/file-changes'
import RoundInputTip, { type RoundInputEntry } from './RoundInputTip'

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
  /** 当前展示轮次（2026-12-29）：标签自动拼「第 N 轮 · 摘要」，悬浮显示完整输入 */
  roundInfo?: { round: number; input: string; startedAt: number } | null
  /** 自定义轮次标签文字（如「全部轮次」；缺省用 roundText(roundInfo)） */
  roundLabel?: string
  /** 全部轮次的累计改动文件数（传了显示「· 累计 M」） */
  totalCount?: number
  /** 当前改动里有几个在工作区外（传了显示「· 含 N 个工作区外」；2026-12-30） */
  outsideCount?: number
  /** 标记当前轮改动已处理（已处理轮次从当前改动统计隐藏；2026-12-29） */
  onAck?: () => void
  /** 当前轮已经是已处理状态 */
  acked?: boolean
  /** 「标记本轮次已处理」悬浮显示涉及的轮次用户输入（2026-12-30；不传则用原 title） */
  ackEntries?: RoundInputEntry[]
  /** 悬浮层顶部小标题（如「本轮次改动来自 2 轮」） */
  ackTipTitle?: string
  /** 悬浮层底部操作说明 */
  ackTipExtra?: string
  /** 点击悬浮层里的某轮条目（定位到该轮用户提问；2026-12-30） */
  onLocateAckRound?: (round: number) => void
  /** 改动计数说明（title 悬浮；缺省为工具改动口径说明） */
  countsScopeTitle?: string
  /** 改动计数文案（缺省「本次改动」；任务页传「本轮次改动」） */
  changeLabel?: string
  /** 改动已全部标记处理（仍显示横幅：保留原计数 + 按钮显示「已处理 ✓」；2026-12-30） */
  handled?: boolean
  /** 点击已处理按钮取消最近一次已处理（不传则按钮禁用；2026-12-30） */
  onUnack?: () => void
  /** 额外操作按钮（如文件页横幅关闭后的「对话记录」重开入口；2026-12-31） */
  extraAction?: ReactNode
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
  roundInfo = null,
  roundLabel,
  totalCount,
  outsideCount,
  onAck,
  acked = false,
  ackEntries,
  ackTipTitle,
  ackTipExtra,
  onLocateAckRound,
  countsScopeTitle,
  changeLabel = '本次改动',
  handled = false,
  onUnack,
  onShowFiles,
  onClose,
  onShowTask,
  extraAction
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
      {roundInfo ? (
        <>
          <span className="work-ctx-sep">·</span>
          <RoundInputTip
            className="work-ctx-round"
            round={roundInfo.round}
            input={roundInfo.input}
            startedAt={roundInfo.startedAt}
          >
            {roundLabel ?? roundText(roundInfo)}
          </RoundInputTip>
        </>
      ) : roundLabel ? (
        <>
          <span className="work-ctx-sep">·</span>
          <span className="work-ctx-round">{roundLabel}</span>
        </>
      ) : null}
      <span className="work-ctx-sep">·</span>
      <span
        className="work-ctx-changes"
        title={
          countsScopeTitle ??
          `当前改动：新增 ${counts.created} · 修改 ${counts.modified} · 删除 ${counts.deleted}（仅统计 edit_file / write_file / delete_path 成功执行的改动）`
        }
      >
        {changeLabel} <b>{counts.total}</b> 个文件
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
        {totalCount !== undefined && totalCount !== counts.total ? (
          <span className="work-ctx-total"> · 累计 {totalCount}</span>
        ) : null}
        {typeof outsideCount === 'number' && outsideCount > 0 ? (
          <span
            className="work-ctx-outside"
            title="改动中包含不在当前任务工作区内的文件（如 home / tmp 下的配置或临时文件）"
          >
            {' '}
            · 含 {outsideCount} 个工作区外
          </span>
        ) : null}
      </span>
      {handled ? (
        onUnack ? (
          <button
            type="button"
            className="work-ctx-action work-ctx-ack work-ctx-ack-handled"
            title="点击取消已处理（撤销最近一次标记）"
            onClick={onUnack}
          >
            已处理 ✓
          </button>
        ) : (
          <button
            type="button"
            className="work-ctx-action work-ctx-ack"
            disabled
            title="改动已全部标记处理"
          >
            已处理 ✓
          </button>
        )
      ) : acked && !onAck ? (
        // 只读回看（如压缩前对话）：保留已处理 ✓ 状态展示，不提供标记/取消操作（2026-12-30）
        <button
          type="button"
          className="work-ctx-action work-ctx-ack"
          disabled
          title="改动已全部标记处理"
        >
          已处理 ✓
        </button>
      ) : onAck ? (
        ackEntries && ackEntries.length > 0 ? (
          // 悬浮显示本次标记涉及的轮次用户输入（2026-12-30）；已处理且可取消时按钮可点击
          <RoundInputTip
            className="work-ctx-ack-wrap"
            title={ackTipTitle}
            entries={ackEntries}
            extra={ackTipExtra}
            onEntryClick={
              onLocateAckRound ? (entry) => onLocateAckRound(entry.round) : undefined
            }
          >
            <button
              type="button"
              className={`work-ctx-action work-ctx-ack${
                acked && onUnack ? ' work-ctx-ack-handled' : ''
              }`}
              disabled={acked && !onUnack}
              style={acked && !onUnack ? { pointerEvents: 'none' } : undefined}
              title={acked && onUnack ? '点击取消已处理（撤销最近一次标记）' : undefined}
              onClick={acked && onUnack ? onUnack : onAck}
            >
              {acked ? '已处理 ✓' : '标记本轮次已处理'}
            </button>
          </RoundInputTip>
        ) : (
          <button
            type="button"
            className={`work-ctx-action work-ctx-ack${
              acked && onUnack ? ' work-ctx-ack-handled' : ''
            }`}
            disabled={acked && !onUnack}
            title={
              acked
                ? onUnack
                  ? '点击取消已处理（撤销最近一次标记）'
                  : '改动已全部标记处理'
                : '标记本轮次改动已处理：从当前改动统计中隐藏（数据保留，可在轮次里回看）'
            }
            onClick={acked && onUnack ? onUnack : onAck}
          >
            {acked ? '已处理 ✓' : '标记本轮次已处理'}
          </button>
        )
      ) : null}
      {extraAction}
      {variant === 'task' ? (
        <button
          type="button"
          className="work-ctx-action"
          title="切到「文件」标签查看本轮次改动的文件"
          onClick={onShowFiles}
        >
          查看文件 →
        </button>
      ) : onShowTask ? (
        <button
          type="button"
          className="work-ctx-action"
          title="回到「任务」标签查看这个任务的进度"
          onClick={onShowTask}
        >
          在任务中查看 →
        </button>
      ) : null}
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

