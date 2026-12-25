/**
 * 任务轨迹抽屉（2026-12-25）：每轮助手回复旁「轨迹」按钮打开，右侧滑出。
 * 展示该轮（或整个任务）的全量执行轨迹：模型调用（思考/正文/耗时/token/费用）、
 * 工具调用（完整参数/结果/耗时）、权限决策、提问与待办。支持复制与导出 JSONL / Markdown。
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type { AgentTraceRecord } from '../../../electron/ipc/channels'
import { copyText } from '../shared/clipboard'
import { agentBridge } from './agent-bridge'
import { formatCost, formatTokens } from '../shared/format-value'
import {
  computeTraceStats,
  filterTraceByRound,
  findRoundOfTurn,
  formatTraceClock,
  formatTraceDuration,
  hitRateOf,
  tokensPerSecondOf,
  traceToJsonl,
  traceToMarkdown,
  traceSandboxLabel,
  traceToolLabel
} from './trace-markdown'

export interface TraceDrawerProps {
  taskId: string
  records: AgentTraceRecord[]
  /** 点击的那条助手回复所属的模型调用 turn（用来定位用户轮） */
  targetTurn: number
  onClose: () => void
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

/** mm:ss 展示（与任务面板「本轮统计」一致） */
function mmss(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

function modeLabel(mode: string): string {
  if (mode === 'auto') return '自动'
  if (mode === 'full') return '全自动'
  if (mode === 'plan') return '计划'
  return '标准'
}

function decisionLabel(record: Extract<AgentTraceRecord, { type: 'tool_decision' }>): string {
  if (record.action === 'allow') return '自动放行'
  if (record.action === 'deny') return '拒绝'
  return record.allowed ? '确认允许' : '用户拒绝'
}

export default function TraceDrawer({
  taskId,
  records,
  targetTurn,
  onClose
}: TraceDrawerProps): ReactElement {
  const targetRound = useMemo(() => findRoundOfTurn(records, targetTurn), [records, targetTurn])
  const [scope, setScope] = useState<'round' | 'task'>('round')
  const [copied, setCopied] = useState(false)
  const [notice, setNotice] = useState('')

  useEffect(() => {
    setScope('round')
    setCopied(false)
    setNotice('')
  }, [taskId, targetTurn])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const visible = useMemo<AgentTraceRecord[]>(() => {
    if (scope === 'round' && targetRound !== null) return filterTraceByRound(records, targetRound)
    return records
  }, [records, scope, targetRound])

  // 统计（2026-12-25）：与任务面板底部「本轮统计」一致的完整信息（耗时/调用/生成/token 速率/
  // 未命中/命中率/输出/费用/上下文占用）
  const stats = useMemo(() => computeTraceStats(visible), [visible])
  const tps = tokensPerSecondOf(stats)
  const hitRate = hitRateOf(stats)
  const promptTokens = stats.input + stats.cacheRead

  const title =
    scope === 'round' && targetRound !== null ? `第 ${targetRound} 轮轨迹` : '整个任务轨迹'

  const handleCopy = (): void => {
    copyText(traceToJsonl(visible))
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const exportTrace = async (format: 'jsonl' | 'md'): Promise<void> => {
    const content = format === 'jsonl' ? traceToJsonl(visible) : traceToMarkdown(visible)
    const suffix =
      scope === 'round' && targetRound !== null ? `round-${targetRound}` : 'all'
    const suggestedName = `task-${taskId.slice(0, 8)}-${suffix}.${format === 'md' ? 'md' : 'jsonl'}`
    setNotice('')
    try {
      const result = await agentBridge()?.saveTrace({ suggestedName, content })
      if (!result) {
        setNotice('当前环境不支持导出')
        return
      }
      if (result.canceled) return
      setNotice(result.ok ? `已导出：${result.path ?? suggestedName}` : result.error ?? '导出失败')
    } catch (err) {
      setNotice((err as Error).message || '导出失败')
    }
  }

  const renderRecords = (list: AgentTraceRecord[]): ReactElement[] => {
    const nodes: ReactElement[] = []
    let lastRound = -1
    list.forEach((record, index) => {
      const key = `${index}-${record.type}`
      if (
        scope === 'task' &&
        typeof record.round === 'number' &&
        record.round !== lastRound &&
        (record.type === 'user_message' || record.type === 'follow_up')
      ) {
        lastRound = record.round
        nodes.push(
          <div className="trace-round-sep" key={`sep-${record.round}`}>
            第 {record.round} 轮
          </div>
        )
      }
      switch (record.type) {
        case 'task_start':
          nodes.push(
            <div className="trace-item trace-start" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">任务开始 · {record.model} · {modeLabel(record.mode)}</span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <div className="trace-item-sub">工作区：{record.workspace}</div>
              {record.systemPrompt ? (
                <details className="trace-detail">
                  <summary>系统提示词快照</summary>
                  <pre className="trace-pre">{record.systemPrompt}</pre>
                </details>
              ) : null}
            </div>
          )
          break
        case 'user_message':
        case 'follow_up':
          nodes.push(
            <div className="trace-item trace-user" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">
                  {record.type === 'follow_up' ? '用户追问' : '用户'}
                </span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <div className="trace-text">{record.text}</div>
              {record.attachments && record.attachments.length > 0 ? (
                <div className="trace-item-sub">附件：{record.attachments.join('、')}</div>
              ) : null}
            </div>
          )
          break
        case 'turn_start':
          break
        case 'llm_response': {
          const cost = typeof record.cost === 'number' ? ` · 费用 ≈¥${record.cost.toFixed(4)}` : ''
          nodes.push(
            <div className="trace-item trace-llm" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">模型调用 #{record.turn}</span>
                <span className="trace-item-meta">
                  {formatTraceClock(record.at)} · 耗时 {formatTraceDuration(record.durationMs)}
                </span>
              </div>
              <div className="trace-item-sub">
                入 {record.input} / 出 {record.output} / 缓存 {record.cacheRead} tokens{cost}
              </div>
              {record.thinking ? (
                <details className="trace-detail trace-detail-think">
                  <summary>
                    <span className="trace-kind-tag trace-tag-think">思考</span>
                    {record.thinking.length} 字
                  </summary>
                  <pre className="trace-pre trace-pre-think">{record.thinking}</pre>
                </details>
              ) : null}
              {record.text ? (
                <div className="trace-block trace-block-reply">
                  <div className="trace-block-head">
                    <span className="trace-kind-tag trace-tag-reply">回复</span>
                  </div>
                  <pre className="trace-pre trace-pre-text trace-pre-reply">{record.text}</pre>
                </div>
              ) : null}
              {record.stopReason === 'error' || record.errorMessage ? (
                <div className="trace-error">
                  错误：{record.stopReason ?? ''} {record.errorMessage ?? ''}
                </div>
              ) : null}
            </div>
          )
          break
        }
        case 'tool_call':
          nodes.push(
            <div className="trace-item trace-tool" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">
                  工具调用 · {traceToolLabel(record.name)}
                </span>
                <span className="trace-item-meta">
                  {traceSandboxLabel(record.sandbox) ? (
                    <span className="trace-sandbox">{traceSandboxLabel(record.sandbox)}</span>
                  ) : null}
                  {formatTraceClock(record.at)}
                </span>
              </div>
              <details className="trace-detail">
                <summary>参数</summary>
                <pre className="trace-pre">{prettyJson(record.args)}</pre>
              </details>
            </div>
          )
          break
        case 'tool_decision':
          nodes.push(
            <div
              className={`trace-chip${
                record.action === 'deny' || record.allowed === false
                  ? ' trace-chip-bad'
                  : record.action === 'allow'
                    ? ' trace-chip-allow'
                    : ' trace-chip-confirm'
              }`}
              key={key}
            >
              权限 · {decisionLabel(record)}
              {record.reason ? ` — ${record.reason}` : ''}
            </div>
          )
          break
        case 'tool_result':
          nodes.push(
            <div
              className={`trace-item trace-result${record.isError ? ' trace-result-error' : ''}`}
              key={key}
            >
              <div className="trace-item-head">
                <span className="trace-item-title">
                  工具结果 · {traceToolLabel(record.name)} · {record.isError ? '失败' : '成功'}
                </span>
                <span className="trace-item-meta">
                  {traceSandboxLabel(record.sandbox) ? (
                    <span className="trace-sandbox">{traceSandboxLabel(record.sandbox)}</span>
                  ) : null}
                  {formatTraceClock(record.at)}
                  {typeof record.durationMs === 'number'
                    ? ` · 耗时 ${formatTraceDuration(record.durationMs)}`
                    : ''}
                </span>
              </div>
              <details className="trace-detail">
                <summary>输出（{record.output.length} 字）</summary>
                <pre className="trace-pre">{record.output}</pre>
              </details>
            </div>
          )
          break
        case 'question':
          nodes.push(
            <div className="trace-item trace-question" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">向用户提问</span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <div className="trace-text">{record.question}</div>
              <div className="trace-item-sub">选项：{record.options.join(' / ')}</div>
            </div>
          )
          break
        case 'question_answer':
          nodes.push(
            <div className="trace-chip" key={key}>
              用户回答：{record.answer ?? '（未回答）'}
            </div>
          )
          break
        case 'todo':
          nodes.push(
            <div className="trace-item trace-todo" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">待办</span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <ul className="trace-todo-list">
                {record.items.map((item, i) => (
                  <li key={i} className={`trace-todo-${item.status}`}>
                    {item.status === 'done' ? '☑' : item.status === 'active' ? '▸' : '☐'} {item.text}
                  </li>
                ))}
              </ul>
            </div>
          )
          break
        case 'round_end':
          nodes.push(
            <div className="trace-round-end" key={key}>
              本轮结束 · {record.status} · 耗时 {formatTraceDuration(record.durationMs)}
              {record.error ? ` · 错误：${record.error}` : ''}
            </div>
          )
          break
        case 'compact': {
          const reason = record.reason === 'auto' ? '自动' : '手动'
          nodes.push(
            <div className="trace-item trace-compact" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">上下文压缩 · {reason}</span>
                <span className="trace-item-meta">
                  {formatTraceClock(record.at)}
                  {typeof record.durationMs === 'number'
                    ? ` · 耗时 ${formatTraceDuration(record.durationMs)}`
                    : ''}
                </span>
              </div>
              <div className="trace-item-sub">
                上下文 {formatTokens(record.beforeUsed ?? 0)} → 约{' '}
                {formatTokens(record.afterUsed ?? 0)}
                {typeof record.keptRecent === 'number'
                  ? ` · 保留最近 ${record.keptTurns ?? 1} 轮原文（${record.keptRecent} 条消息）`
                  : ''}
                {typeof record.dropped === 'number' ? ` · 摘要替代 ${record.dropped} 条` : ''}
                {typeof record.input === 'number'
                  ? ` · 摘要调用 入 ${formatTokens(record.input)} / 出 ${formatTokens(record.output ?? 0)}`
                  : ''}
              </div>
              <details className="trace-detail">
                <summary>摘要</summary>
                <pre className="trace-text">{record.summary}</pre>
              </details>
            </div>
          )
          break
        }
        case 'task_summary':
          break
        default:
          break
      }
    })
    return nodes
  }

  return (
    <div className="trace-overlay" onClick={onClose}>
      <aside
        className="trace-drawer"
        role="dialog"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="trace-head">
          <div className="trace-head-top">
            <span className="trace-title">{title}</span>
            <div className="trace-head-actions">
              <button type="button" className="work-action" title="复制轨迹（JSONL）" onClick={handleCopy}>
                {copied ? '已复制' : '复制'}
              </button>
              <button
                type="button"
                className="work-action"
                onClick={() => void exportTrace('jsonl')}
              >
                导出 JSONL
              </button>
              <button
                type="button"
                className="work-action"
                onClick={() => void exportTrace('md')}
              >
                导出 MD
              </button>
              <button type="button" className="trace-close" aria-label="关闭" onClick={onClose}>
                ✕
              </button>
            </div>
          </div>
          <div className="trace-tabs">
            <button
              type="button"
              className={`trace-tab${scope === 'round' ? ' trace-tab-on' : ''}`}
              disabled={targetRound === null}
              onClick={() => setScope('round')}
            >
              本轮
            </button>
            <button
              type="button"
              className={`trace-tab${scope === 'task' ? ' trace-tab-on' : ''}`}
              onClick={() => setScope('task')}
            >
              整个任务
            </button>
          </div>
          {notice ? <div className="trace-notice">{notice}</div> : null}
        </header>
        <div className="trace-body pui-scroll">
          {visible.length === 0 ? (
            <div className="trace-empty">该任务还没有完整轨迹记录（旧版本任务或尚未开始）。</div>
          ) : (
            <>
              {stats.calls > 0 ? (
                <div className="trace-stats">
                  <div className="trace-stats-line">
                    {scope === 'task' ? '总耗时' : '本轮耗时'} {mmss(stats.durationMs)} · 调用{' '}
                    {stats.calls} 次 · 生成 {mmss(stats.genMs)}
                    {tps > 0 ? ` · ${tps}token/s` : ''}
                  </div>
                  <div className="trace-stats-line">
                    未命中 {formatTokens(stats.input)} / 命中 {formatTokens(stats.cacheRead)}
                    {promptTokens > 0 ? `（${hitRate}%）` : ''} / 输出{' '}
                    {formatTokens(stats.output)} tokens
                    {stats.cost !== undefined ? ` · 费用 ≈${formatCost(stats.cost)}` : ''}
                    {stats.contextUsed !== undefined && stats.contextWindow
                      ? ` · 上下文 ${formatTokens(stats.contextUsed)} / ${formatTokens(
                          stats.contextWindow
                        )}（${Math.round((stats.contextUsed / stats.contextWindow) * 100)}%）`
                      : ''}
                  </div>
                </div>
              ) : null}
              {renderRecords(visible)}
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
