/**
 * 任务轨迹抽屉（2026-12-25）：每轮助手回复旁「轨迹」按钮打开，右侧滑出。
 * 展示该轮（或整个任务）的全量执行轨迹：模型调用（思考/正文/耗时/token/费用）、
 * 工具调用（完整参数/结果/耗时）、权限决策、提问与待办。支持复制与导出 JSONL / Markdown。
 */
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react'
import type { AgentTraceRecord } from '../../../../electron/ipc/channels'
import { copyText } from '../../shared/clipboard'
import { agentBridge } from '../agent-bridge'
import { formatCost, formatTokens } from '../../shared/format-value'
import { showConfirm } from '../../../shared/ui'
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
  traceSandboxLabel
} from './trace-markdown'
import {
  filterTraceRecords,
  TRACE_TYPE_FILTERS,
  traceArgsSummary,
  traceQueryTokens,
  traceToolCounts,
  traceToolTitle,
  traceTypeCounts,
  type TraceTypeKey
} from './trace-filter'
import FilterChipRow from '../../shared/FilterChipRow'
import './trace.css'

export interface TraceDrawerProps {
  taskId: string
  records: AgentTraceRecord[]
  /** 点击的那条助手回复所属的模型调用 turn（用来定位用户轮） */
  targetTurn: number
  /** 压缩分段摘要（2026-12-30）：>1 段时可切换查看轨迹（当前对话 / 压缩前对话） */
  segments?: Array<{
    index: number
    startedAt?: number
    endedAt?: number
    compactedAt?: number
    roundCount?: number
  }>
  currentSegment?: number
  /** 打开时默认选中的段（点击的回复所在段） */
  initialSegment?: number
  onClose: () => void
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 轨迹抽屉宽度（2026-12-27 左缘可拖动）：默认 600px，范围 420px ~ 窗口宽-40px，存 localStorage */
const TRACE_WIDTH_KEY = 'pet.work.trace.width'
const TRACE_WIDTH_DEFAULT = 600
const TRACE_WIDTH_MIN = 420
const TRACE_WIDTH_RESERVED = 40

function loadTraceWidth(): number {
  try {
    const saved = Number(localStorage.getItem(TRACE_WIDTH_KEY))
    if (Number.isFinite(saved) && saved >= TRACE_WIDTH_MIN) return Math.round(saved)
  } catch {
    /* 隐私模式：用默认宽度 */
  }
  return TRACE_WIDTH_DEFAULT
}

/** 当前任务层的 CSS zoom（work 窗 Ctrl+滚轮缩放，默认 1） */
function zoomOf(el: HTMLElement | null): number {
  const layer = el?.closest('.work-task-layer') as HTMLElement | null
  const zoom = Number(layer?.style.zoom)
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}

/** 抽屉允许的最大 CSS 宽度：可视窗口再留一点遮罩（点击可关闭抽屉） */
function maxTraceWidth(zoom: number): number {
  return Math.max(TRACE_WIDTH_MIN, (window.innerWidth - TRACE_WIDTH_RESERVED) / zoom)
}

/** 关键词高亮（单块最多 200 处，避免 40k 字输出把 DOM 撑爆） */
function Highlighted({ text, tokens }: { text: string; tokens: string[] }): ReactElement {
  if (tokens.length === 0 || !text) return <>{text}</>
  const re = new RegExp(tokens.map(escapeRegExp).join('|'), 'gi')
  const nodes: ReactElement[] = []
  let last = 0
  let count = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null && count < 200) {
    if (match.index > last) {
      nodes.push(<span key={`t-${last}`}>{text.slice(last, match.index)}</span>)
    }
    nodes.push(
      <mark key={`m-${match.index}`} className="trace-hit">
        {match[0]}
      </mark>
    )
    last = match.index + match[0].length
    count += 1
    if (match[0].length === 0) re.lastIndex += 1
  }
  if (last < text.length) nodes.push(<span key={`t-${last}`}>{text.slice(last)}</span>)
  return <>{nodes}</>
}

/** mm:ss 展示（与任务面板「本轮统计」一致） */
function mmss(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** 输出首行预览（失败时直接显示在折叠标题上，不用展开就知道原因） */
function firstLinePreview(text: string, max = 90): string {
  const line = (text.split(/\r?\n/).find((item) => item.trim()) ?? '').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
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
  segments,
  currentSegment,
  initialSegment,
  onClose
}: TraceDrawerProps): ReactElement {
  // 压缩分段（2026-12-30）：默认看所点轮次所在段（当前段或正在查看的旧段），可切到其他段
  const [segmentSel, setSegmentSel] = useState<number>(() => initialSegment ?? currentSegment ?? 1)
  const segmentChoices = useMemo(() => {
    const set = new Set<number>()
    for (const seg of segments ?? []) set.add(seg.index)
    set.add(currentSegment ?? 1)
    if (typeof initialSegment === 'number') set.add(initialSegment)
    return [...set].sort((a, b) => a - b)
  }, [segments, currentSegment, initialSegment])
  /** 界面标签（不说「第 N 段」；2026-12-30）：当前对话 / 压缩前 · HH:mm（N 轮） */
  const segmentLabelOf = useCallback(
    (idx: number): string => {
      if (idx === (currentSegment ?? 1)) return '当前对话'
      const seg = (segments ?? []).find((item) => item.index === idx)
      const at = seg?.compactedAt ?? seg?.endedAt ?? seg?.startedAt
      const clock =
        typeof at === 'number' && Number.isFinite(at) && at > 0
          ? formatTraceClock(at).slice(0, 5)
          : ''
      const rounds =
        typeof seg?.roundCount === 'number' && seg.roundCount > 0 ? `（${seg.roundCount} 轮）` : ''
      return `${clock ? `压缩前 · ${clock}` : '压缩前对话'}${rounds}`
    },
    [segments, currentSegment]
  )
  const segmentRecords = useMemo(
    () => records.filter((record) => (record.segment ?? 1) === segmentSel),
    [records, segmentSel]
  )
  const targetRound = useMemo(
    () => findRoundOfTurn(segmentRecords, targetTurn),
    [segmentRecords, targetTurn]
  )
  const [scope, setScope] = useState<'round' | 'task'>('round')
  const [copied, setCopied] = useState(false)
  const [notice, setNotice] = useState('')
  // 过滤与搜索（2026-12-27）：类型 chip ∩ 工具 chip ∩ 搜索词（组内多选 OR）
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [types, setTypes] = useState<TraceTypeKey[]>([])
  const [tools, setTools] = useState<string[]>([])

  useEffect(() => {
    setScope('round')
    setCopied(false)
    setNotice('')
    setQuery('')
    setTypes([])
    setTools([])
  }, [taskId, targetTurn])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
      // Ctrl/Cmd+F：聚焦轨迹内搜索框
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const scopeRecords = useMemo<AgentTraceRecord[]>(() => {
    if (scope === 'round' && targetRound !== null) return filterTraceByRound(segmentRecords, targetRound)
    return segmentRecords
  }, [segmentRecords, scope, targetRound])

  const queryTokens = useMemo(() => traceQueryTokens(deferredQuery), [deferredQuery])
  const searching = queryTokens.length > 0
  const filterActive = deferredQuery.trim() !== '' || types.length > 0 || tools.length > 0
  const visible = useMemo<AgentTraceRecord[]>(
    () => filterTraceRecords(scopeRecords, { types, tools, query: deferredQuery }),
    [scopeRecords, types, tools, deferredQuery]
  )
  const typeCounts = useMemo(() => traceTypeCounts(scopeRecords), [scopeRecords])
  const toolCounts = useMemo(() => traceToolCounts(scopeRecords), [scopeRecords])
  /** 隐藏零计数类型（已选中的即使当前范围无数据也保留） */
  const typeItems = useMemo(
    () =>
      TRACE_TYPE_FILTERS.filter(
        ({ key }) => typeCounts[key] > 0 || types.includes(key)
      ).map(({ key, label }) => ({ key, label, count: typeCounts[key] })),
    [typeCounts, types]
  )
  const toolItems = useMemo(
    () => toolCounts.map(({ key, label, count }) => ({ key, label, count })),
    [toolCounts]
  )
  /** 自动放行决策（按 toolCallId 配对到工具调用条目上显示，不占独立行） */
  const autoAllowByCall = useMemo(() => {
    const map = new Map<string, string>()
    for (const record of scopeRecords) {
      if (record.type === 'tool_decision' && record.action === 'allow') {
        map.set(record.toolCallId, decisionLabel(record))
      }
    }
    return map
  }, [scopeRecords])
  const searchRef = useRef<HTMLInputElement | null>(null)
  const asideRef = useRef<HTMLElement | null>(null)
  const [width, setWidth] = useState(loadTraceWidth)
  const [resizing, setResizing] = useState(false)
  const resizeRef = useRef<{
    right: number
    zoom: number
    rafId: number
    pending: number | null
  } | null>(null)
  const widthRef = useRef(width)
  widthRef.current = width

  // 卸载时清理拖动中的 rAF
  useEffect(
    () => () => {
      if (resizeRef.current?.rafId) cancelAnimationFrame(resizeRef.current.rafId)
    },
    []
  )

  // 窗口缩小（或缩放变化）时把宽度夹回可视范围
  useEffect(() => {
    const clampWidth = (): void => {
      const aside = asideRef.current
      const max = maxTraceWidth(zoomOf(aside))
      setWidth((prev) => Math.min(Math.max(TRACE_WIDTH_MIN, prev), max))
    }
    clampWidth()
    window.addEventListener('resize', clampWidth)
    return () => window.removeEventListener('resize', clampWidth)
  }, [])

  const saveWidth = (value: number): void => {
    try {
      localStorage.setItem(TRACE_WIDTH_KEY, String(Math.round(value)))
    } catch {
      /* 隐私模式：仅本次生效 */
    }
  }

  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const aside = asideRef.current
    if (!aside) return
    const rect = aside.getBoundingClientRect()
    resizeRef.current = {
      right: rect.right,
      zoom: zoomOf(aside),
      rafId: 0,
      pending: null
    }
    setResizing(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 指针捕获不可用：窗口内拖动仍可工作 */
    }
  }

  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = resizeRef.current
    if (!drag) return
    // 右缘固定：可视宽度 = 右缘 - 指针 x，再按 zoom 换算回 CSS 宽度
    const visualWidth = drag.right - event.clientX
    const next = Math.round(
      Math.min(Math.max(visualWidth / drag.zoom, TRACE_WIDTH_MIN), maxTraceWidth(drag.zoom))
    )
    widthRef.current = next
    drag.pending = next
    // 拖动中直接改 DOM style + rAF 合帧：不走 React 重渲染（列表上千条记录，每帧 setState 会卡）
    if (!drag.rafId) {
      drag.rafId = requestAnimationFrame(() => {
        const current = resizeRef.current
        if (!current) return
        current.rafId = 0
        if (current.pending !== null && asideRef.current) {
          asideRef.current.style.width = `${current.pending}px`
        }
      })
    }
  }

  const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = resizeRef.current
    if (!drag) return
    resizeRef.current = null
    if (drag.rafId) cancelAnimationFrame(drag.rafId)
    const final = drag.pending ?? widthRef.current
    if (asideRef.current) asideRef.current.style.width = `${final}px`
    widthRef.current = final
    // 松手时只提交一次 state 和持久化
    setWidth(final)
    setResizing(false)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* 忽略 */
    }
    saveWidth(final)
  }

  const resetWidth = (): void => {
    const next = Math.round(
      Math.min(TRACE_WIDTH_DEFAULT, maxTraceWidth(zoomOf(asideRef.current)))
    )
    setWidth(next)
    saveWidth(next)
  }

  const toggleType = (key: TraceTypeKey): void => {
    setTypes((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }
  const toggleTool = (key: string): void => {
    setTools((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
  }
  const resetFilters = (): void => {
    setQuery('')
    setTypes([])
    setTools([])
  }

  // 统计（2026-12-25）：与任务面板底部「本轮统计」一致的完整信息（耗时/调用/生成/token 速率/
  // 未命中/命中率/输出/费用/上下文占用）；按范围计算，不随筛选变化
  const stats = useMemo(() => computeTraceStats(scopeRecords), [scopeRecords])
  const tps = tokensPerSecondOf(stats)
  const hitRate = hitRateOf(stats)
  const promptTokens = stats.input + stats.cacheRead

  const baseTitle =
    scope === 'round' && targetRound !== null ? `第 ${targetRound} 轮轨迹` : '整个任务轨迹'
  const title =
    segmentChoices.length > 1 ? `${segmentLabelOf(segmentSel)} · ${baseTitle}` : baseTitle

  const handleCopy = (): void => {
    copyText(traceToJsonl(visible))
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const exportTrace = async (
    format: 'jsonl' | 'md',
    anchor: HTMLElement | null = null
  ): Promise<void> => {
    if (filterActive) {
      const ok = await showConfirm({
        anchor,
        title: '导出筛选结果',
        message: `当前启用了筛选，将只导出筛选后的 ${visible.length} / ${scopeRecords.length} 条记录（不含被筛掉的）。`,
        detail: `导出格式：${format === 'md' ? 'Markdown' : 'JSONL'}`,
        confirmText: '导出'
      })
      if (!ok) return
    }
    const content = format === 'jsonl' ? traceToJsonl(visible) : traceToMarkdown(visible)
    const suffix =
      (segmentChoices.length > 1 && segmentSel !== (currentSegment ?? 1)
        ? `before-compact-${segmentSel}-`
        : '') + (scope === 'round' && targetRound !== null ? `round-${targetRound}` : 'all')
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
                  <pre className="trace-pre pui-scroll">{record.systemPrompt}</pre>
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
              <div className="trace-text">
                <Highlighted text={record.text} tokens={queryTokens} />
              </div>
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
                <details className="trace-detail trace-detail-think" open={searching || undefined}>
                  <summary>
                    <span className="trace-kind-tag trace-tag-think">思考</span>
                    {record.thinking.length} 字
                  </summary>
                  <pre className="trace-pre trace-pre-think pui-scroll">
                    <Highlighted text={record.thinking} tokens={queryTokens} />
                  </pre>
                </details>
              ) : null}
              {record.text ? (
                <div className="trace-block trace-block-reply">
                  <div className="trace-block-head">
                    <span className="trace-kind-tag trace-tag-reply">回复</span>
                  </div>
                  <pre className="trace-pre trace-pre-text trace-pre-reply pui-scroll">
                    <Highlighted text={record.text} tokens={queryTokens} />
                  </pre>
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
        case 'tool_call': {
          const argsSummary = traceArgsSummary(record.name, record.args)
          const autoAllow = autoAllowByCall.get(record.toolCallId)
          nodes.push(
            <div className="trace-item trace-tool" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">
                  工具调用 · {traceToolTitle(record.name)}
                </span>
                <span className="trace-item-meta">
                  {autoAllow ? (
                    <span className="trace-allow-tag" title="权限决策：自动放行">
                      {autoAllow}
                    </span>
                  ) : null}
                  {traceSandboxLabel(record.sandbox) ? (
                    <span className="trace-sandbox">{traceSandboxLabel(record.sandbox)}</span>
                  ) : null}
                  {formatTraceClock(record.at)}
                </span>
              </div>
              <details className="trace-detail" open={searching || undefined}>
                <summary title={argsSummary}>
                  参数{argsSummary ? ` · ${argsSummary}` : ''}
                </summary>
                <pre className="trace-pre pui-scroll">
                  <Highlighted text={prettyJson(record.args)} tokens={queryTokens} />
                </pre>
              </details>
            </div>
          )
          break
        }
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
              权限 · {traceToolTitle(record.name)} · {decisionLabel(record)}
              {record.reason ? (
                <>
                  {' — '}
                  <Highlighted text={record.reason} tokens={queryTokens} />
                </>
              ) : null}
            </div>
          )
          break
        case 'tool_result': {
          const errPreview = record.isError ? firstLinePreview(record.output) : ''
          nodes.push(
            <div
              className={`trace-item trace-result${record.isError ? ' trace-result-error' : ''}`}
              key={key}
            >
              <div className="trace-item-head">
                <span className="trace-item-title">
                  工具结果 · {traceToolTitle(record.name)} · {record.isError ? '失败' : '成功'}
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
              <details className="trace-detail" open={searching || undefined}>
                <summary title={errPreview || undefined}>
                  输出（{record.output.length} 字）
                  {errPreview ? (
                    <>
                      {' · '}
                      <span className="trace-summary-err">{errPreview}</span>
                    </>
                  ) : null}
                </summary>
                <pre className="trace-pre pui-scroll">
                  <Highlighted text={record.output} tokens={queryTokens} />
                </pre>
              </details>
            </div>
          )
          break
        }
        case 'question':
          nodes.push(
            <div className="trace-item trace-question" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">向用户提问</span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <div className="trace-text">
                <Highlighted text={record.question} tokens={queryTokens} />
              </div>
              <div className="trace-item-sub">
                选项：<Highlighted text={record.options.join(' / ')} tokens={queryTokens} />
              </div>
            </div>
          )
          break
        case 'question_answer':
          nodes.push(
            <div className="trace-chip" key={key}>
              用户提交：
              <Highlighted text={record.answer ?? '（未提交）'} tokens={queryTokens} />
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
                    {item.status === 'done' ? '☑' : item.status === 'active' ? '▸' : '☐'}{' '}
                    <Highlighted text={item.text} tokens={queryTokens} />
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
        case 'continuation': {
          nodes.push(
            <div className="trace-item trace-continuation" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">接续自压缩前对话</span>
                <span className="trace-item-meta">{formatTraceClock(record.at)}</span>
              </div>
              <div className="trace-item-sub">
                上文已压缩归档（
                {record.keptTurns
                  ? `保留最近 ${record.keptTurns} 轮原文`
                  : '未保留原文'}
                ）；新一轮对话从第 1 轮重新计数
              </div>
            </div>
          )
          break
        }
        case 'compact': {
          const reason = record.reason === 'auto' ? '自动' : '手动'
          const summaryText = record.summary ?? ''
          nodes.push(
            <div className="trace-item trace-compact" key={key}>
              <div className="trace-item-head">
                <span className="trace-item-title">
                  上下文压缩 · {reason}
                  {record.mode === 'brief' ? ' · 简要摘要' : ''}
                  {record.nextSegment ? ' · 已开始新一轮对话' : ''}
                </span>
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
              {summaryText ? (
                <details className="trace-detail" open={searching || undefined}>
                  <summary>摘要</summary>
                  <pre className="trace-text">
                    <Highlighted text={summaryText} tokens={queryTokens} />
                  </pre>
                </details>
              ) : null}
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

  // 列表元素按筛选结果缓存：抽屉调宽（resizing 状态切换）等无关重渲染复用它，上千条记录不重算
  const recordNodes = useMemo(
    () => renderRecords(visible),
    [visible, scope, queryTokens, searching, autoAllowByCall]
  )

  return (
    <div className="trace-overlay" onClick={onClose}>
      <aside
        ref={asideRef}
        className={`trace-drawer${resizing ? ' trace-drawer-resizing' : ''}`}
        style={{ width }}
        role="dialog"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="trace-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整轨迹抽屉宽度"
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onDoubleClick={resetWidth}
        />
        <header className="trace-head">
          <div className="trace-head-top">
            <span className="trace-title">{title}</span>
            <div className="trace-head-actions">
              <button
                type="button"
                className="work-action"
                title={filterActive ? '复制筛选后的轨迹（JSONL）' : '复制轨迹（JSONL）'}
                onClick={handleCopy}
              >
                {copied ? '已复制' : '复制'}
              </button>
              <button
                type="button"
                className="work-action"
                onClick={(event) => void exportTrace('jsonl', event.currentTarget)}
              >
                导出 JSONL
              </button>
              <button
                type="button"
                className="work-action"
                onClick={(event) => void exportTrace('md', event.currentTarget)}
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
          {segmentChoices.length > 1 ? (
            <div className="trace-segments" role="tablist" aria-label="对话记录">
              {segmentChoices.map((idx) => {
                const active = segmentSel === idx
                const isCurrent = idx === (currentSegment ?? 1)
                return (
                  <button
                    key={idx}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`trace-segment-tab${active ? ' trace-segment-tab-on' : ''}`}
                    title={isCurrent ? '当前对话轨迹' : '查看压缩前对话轨迹（只读归档）'}
                    onClick={() => {
                      setSegmentSel(idx)
                      setScope('task')
                    }}
                  >
                    {segmentLabelOf(idx)}
                  </button>
                )
              })}
            </div>
          ) : null}
          <div className="trace-filters">
            <div className="trace-search-row">
              <input
                ref={searchRef}
                className="trace-search"
                value={query}
                placeholder="搜索参数 / 输出 / 思考 / 回复…（空格分词）"
                aria-label="搜索轨迹"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query ? (
                <button
                  type="button"
                  className="trace-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                >
                  ×
                </button>
              ) : null}
              <span className="trace-count">
                显示 {visible.length} / {scopeRecords.length} 条
              </span>
              {filterActive ? (
                <button type="button" className="trace-clear" onClick={resetFilters}>
                  清除筛选
                </button>
              ) : null}
            </div>
            <FilterChipRow
              label="类型"
              items={typeItems}
              selected={types}
              paused={resizing}
              onToggle={(key) => toggleType(key as TraceTypeKey)}
            />
            {toolItems.length > 0 ? (
              <FilterChipRow
                label="工具"
                items={toolItems}
                selected={tools}
                paused={resizing}
                onToggle={toggleTool}
              />
            ) : null}
          </div>
          {notice ? <div className="trace-notice">{notice}</div> : null}
        </header>
        <div className="trace-body pui-scroll">
          {scopeRecords.length === 0 ? (
            <div className="trace-empty">这里还没有完整轨迹记录（旧版本任务或尚未开始）。</div>
          ) : visible.length === 0 ? (
            <div className="trace-empty">
              没有匹配的轨迹记录。
              <button type="button" className="trace-clear" onClick={resetFilters}>
                清除筛选
              </button>
            </div>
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
              {recordNodes}
            </>
          )}
        </div>
      </aside>
    </div>
  )
}
