/** 助手消息：思考块 + Markdown 正文 + 引用链接悬浮卡片 + 时间/操作。 */
import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react'
import type { WorkRoundStats, WorkToolStep } from '../../../electron/ipc/channels'
import { copyCodeFromClick, renderMarkdownWithCitations } from '../../board/markdown'
import ThinkingBlock from './ThinkingBlock'
import type { WorkMessage } from '../state/store'
import { formatCost, formatTokens } from '../shared/format-value'
import LinkPreviewCard from './LinkPreviewCard'
import MessageMeta from './MessageMeta'
import { useLinkHover } from './useLinkHover'
import type { MessageActionProps } from './types'

/** mm:ss 展示（统计行用，与任务模式「本轮统计」一致） */
function mmss(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** 本轮工具步骤（2026-12-25；对话模式：联网搜索/提醒/记忆本等工具执行进度） */
function WorkSteps({ steps }: { steps: WorkToolStep[] }): ReactElement {
  return (
    <div className="work-steps">
      {steps.map((step) => (
        <div
          key={step.id || step.name}
          className={`work-step work-step-${step.status}`}
          title={step.detail ?? step.title}
        >
          <span className="work-step-icon" aria-hidden="true">
            {step.status === 'running' ? (
              <span className="work-step-spinner" />
            ) : step.status === 'failed' ? (
              '✗'
            ) : (
              '✓'
            )}
          </span>
          <span className="work-step-title">{step.title}</span>
          {typeof step.durationMs === 'number' ? (
            <span className="work-step-meta">{(step.durationMs / 1000).toFixed(1)}s</span>
          ) : null}
        </div>
      ))}
    </div>
  )
}

/** 本轮统计（2026-12-25；与任务模式底部统计同口径：耗时/调用/生成/token/命中/费用/上下文） */
function RoundStats({ stats }: { stats: WorkRoundStats }): ReactElement {
  const promptTokens = stats.input + stats.cacheRead
  const hitRate = promptTokens > 0 ? Math.round((stats.cacheRead / promptTokens) * 100) : 0
  const tokensPerSecond =
    stats.genMs > 0 ? Math.round(stats.output / (stats.genMs / 1000)) : 0
  return (
    <div className="work-round-stats">
      <div>
        本轮耗时 {mmss(stats.durationMs)} · 调用 {stats.calls} 次 · 生成{' '}
        {mmss(stats.genMs)}
        {tokensPerSecond > 0 ? ` · ${tokensPerSecond}token/s` : ''}
      </div>
      <div>
        未命中 {formatTokens(stats.input)} / 命中 {formatTokens(stats.cacheRead)}
        {promptTokens > 0 ? `（${hitRate}%）` : ''} / 输出 {formatTokens(stats.output)} tokens
        {typeof stats.cost === 'number' ? ` · 费用 ≈${formatCost(stats.cost)}` : ''}
        {typeof stats.contextUsed === 'number' && stats.contextWindow
          ? ` · 上下文 ${formatTokens(stats.contextUsed)} / ${formatTokens(
              stats.contextWindow
            )}（${Math.round((stats.contextUsed / stats.contextWindow) * 100)}%）`
          : ''}
      </div>
    </div>
  )
}

export default function AssistantMessage({
  message,
  onLinkClick,
  ...actions
}: MessageActionProps & {
  message: WorkMessage
  onLinkClick?: (event: ReactMouseEvent<HTMLDivElement>) => void
}): ReactElement {
  // 悬浮卡片逻辑与任务模式共用（useLinkHover，2026-10-24）
  const linkHover = useLinkHover(message.sources, message.text)

  return (
    <div
      className="work-msg work-msg-assistant"
      data-key={message.id}
      onContextMenu={(event) => actions.onContextMenu(event, message)}
    >
      <ThinkingBlock
        reasoning={message.reasoning}
        streaming={message.status === 'streaming'}
        startedAt={message.sentAt}
        thinkingMs={message.thinkingMs}
      />
      {message.steps && message.steps.length > 0 ? <WorkSteps steps={message.steps} /> : null}
      {message.text.length > 0 ? (
        <div
          className="md-body work-markdown"
          onClick={(event) => {
            if (copyCodeFromClick(event.target)) return
            linkHover.clear()
            onLinkClick?.(event)
          }}
          onMouseOver={linkHover.onMouseOver}
          onMouseOut={linkHover.onMouseOut}
          dangerouslySetInnerHTML={{
            __html: renderMarkdownWithCitations(message.text)
          }}
        />
      ) : message.status === 'streaming' ? (
        <span className="work-dots" aria-label="思考中">
          <span />
          <span />
          <span />
        </span>
      ) : null}
      {message.status === 'streaming' && message.text.length > 0 ? (
        <span className="work-cursor" aria-hidden="true" />
      ) : null}
      {message.interrupted === true ? <div className="work-note">（已打断）</div> : null}
      <MessageMeta
        message={message}
        align="start"
        copied={actions.copied}
        outputTokens={message.stats?.output}
        onCopy={actions.onCopy}
        onDelete={actions.onDelete}
      />
      {message.stats ? <RoundStats stats={message.stats} /> : null}
      {linkHover.preview !== null ? (
        <LinkPreviewCard
          key={linkHover.preview.url}
          preview={linkHover.preview}
          onMeasure={linkHover.onMeasure}
        />
      ) : null}
    </div>
  )
}
