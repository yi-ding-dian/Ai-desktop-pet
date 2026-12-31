/**
 * 任务轨迹的纯函数工具（2026-12-25）：轮次定位 / 统计 / JSONL / Markdown 导出。
 * 2026-12-27：过滤/搜索/工具命名拆到 trace-filter.ts。
 * 不依赖 DOM 与 Electron，离线单测直接跑（trace-markdown.test.ts）。
 */
import type { AgentTraceRecord } from '../../../../electron/ipc/channels'
import { traceToolTitle } from './trace-filter'

/** 找到某次模型调用（turn）所属的用户轮（round）；找不到时退到第一轮 */
export function findRoundOfTurn(records: AgentTraceRecord[], turn: number): number | null {
  for (const record of records) {
    const item = record as { round?: unknown; turn?: unknown }
    if (item.turn === turn && typeof item.round === 'number') return item.round
  }
  for (const record of records) {
    if (typeof record.round === 'number' && record.round > 0) return record.round
  }
  return null
}

/** 过滤出某一用户轮的全部轨迹记录 */
export function filterTraceByRound(records: AgentTraceRecord[], round: number): AgentTraceRecord[] {
  return records.filter((record) => record.round === round)
}

/** 轨迹 → JSONL 文本（每行一条原始记录） */
export function traceToJsonl(records: AgentTraceRecord[]): string {
  if (records.length === 0) return ''
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatTraceClock(ms: number): string {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

export function formatTraceDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${pad2(Math.round((ms % 60_000) / 1000))}s`
}

export interface TraceStats {
  calls: number
  durationMs: number
  genMs: number
  input: number
  output: number
  cacheRead: number
  cost?: number
  contextUsed?: number
  contextWindow?: number
}

/**
 * 汇总一段轨迹（某一轮或整个任务）的统计：耗时、调用次数、生成时长、token、缓存命中、
 * 费用、上下文占用。优先用 round_end / task_summary 的权威字段；旧记录缺字段时按
 * llm_response 聚合（上下文占用旧记录没有，就不显示）。
 */
export function computeTraceStats(records: AgentTraceRecord[]): TraceStats {
  let calls = 0
  let genMs = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cost = 0
  let hasCost = false
  let contextUsed: number | undefined
  let contextWindow: number | undefined
  let durationMs = 0
  let firstAt = 0
  let lastAt = 0
  for (const record of records) {
    if (!firstAt) firstAt = record.at
    if (record.at > lastAt) lastAt = record.at
    if (record.type === 'llm_response') {
      calls += 1
      genMs += record.durationMs
      input += record.input
      output += record.output
      cacheRead += record.cacheRead
      if (typeof record.cost === 'number') {
        cost += record.cost
        hasCost = true
      }
      if (typeof record.contextUsed === 'number') contextUsed = record.contextUsed
      if (typeof record.contextWindow === 'number' && record.contextWindow > 0) {
        contextWindow = record.contextWindow
      }
    } else if (record.type === 'compact') {
      // 压缩摘要调用也计入调用次数/用量/费用，并刷新压缩后的上下文占用
      calls += 1
      genMs += record.durationMs ?? 0
      input += record.input ?? 0
      output += record.output ?? 0
      cacheRead += record.cacheRead ?? 0
      if (typeof record.cost === 'number') {
        cost += record.cost
        hasCost = true
      }
      if (typeof record.afterUsed === 'number') contextUsed = record.afterUsed
      if (typeof record.beforeWindow === 'number' && record.beforeWindow > 0) {
        contextWindow = record.beforeWindow
      }
    }
  }
  for (const record of records) {
    if (record.type === 'round_end') {
      durationMs = record.durationMs
      if (typeof record.calls === 'number') calls = record.calls
      if (typeof record.genMs === 'number') genMs = record.genMs
      if (typeof record.input === 'number') input = record.input
      if (typeof record.output === 'number') output = record.output
      if (typeof record.cacheRead === 'number') cacheRead = record.cacheRead
      if (typeof record.cost === 'number') {
        cost = record.cost
        hasCost = true
      }
      if (typeof record.contextUsed === 'number') contextUsed = record.contextUsed
      if (typeof record.contextWindow === 'number' && record.contextWindow > 0) {
        contextWindow = record.contextWindow
      }
    } else if (record.type === 'task_summary') {
      durationMs = record.durationMs
      calls = record.calls
      if (typeof record.genMs === 'number') genMs = record.genMs
      input = record.input
      output = record.output
      cacheRead = record.cacheRead
      if (typeof record.cost === 'number') {
        cost = record.cost
        hasCost = true
      }
      if (typeof record.contextUsed === 'number') contextUsed = record.contextUsed
      if (typeof record.contextWindow === 'number' && record.contextWindow > 0) {
        contextWindow = record.contextWindow
      }
    }
  }
  if (!durationMs && firstAt && lastAt) durationMs = Math.max(0, lastAt - firstAt)
  return {
    calls,
    durationMs,
    genMs,
    input,
    output,
    cacheRead,
    cost: hasCost ? cost : undefined,
    contextUsed,
    contextWindow
  }
}

/** 缓存命中率（%，命中 / 全部输入） */
export function hitRateOf(stats: TraceStats): number {
  const promptTokens = stats.input + stats.cacheRead
  return promptTokens > 0 ? Math.round((stats.cacheRead / promptTokens) * 100) : 0
}

/** 生成速度（token/s = 输出 tokens / 生成时长；无生成时长返回 0） */
export function tokensPerSecondOf(stats: TraceStats): number {
  return stats.genMs > 0 ? Math.round(stats.output / (stats.genMs / 1000)) : 0
}

/** 统计两行文本（Markdown 导出/面板文案用；原始数字） */
export function traceStatsLines(stats: TraceStats, prefix = '本轮'): string[] {
  const tps = tokensPerSecondOf(stats)
  const line1 =
    `${prefix}耗时 ${formatTraceDuration(stats.durationMs)} · 调用 ${stats.calls} 次 · ` +
    `生成 ${formatTraceDuration(stats.genMs)}${tps > 0 ? ` · ${tps}token/s` : ''}`
  const promptTokens = stats.input + stats.cacheRead
  const parts = [
    `未命中 ${stats.input}`,
    `命中 ${stats.cacheRead}${promptTokens > 0 ? `（${hitRateOf(stats)}%）` : ''}`,
    `输出 ${stats.output} tokens`
  ]
  if (stats.cost !== undefined) parts.push(`费用 ≈¥${stats.cost.toFixed(4)}`)
  if (stats.contextUsed !== undefined && stats.contextWindow) {
    parts.push(
      `上下文 ${stats.contextUsed} / ${stats.contextWindow}（${Math.round(
        (stats.contextUsed / stats.contextWindow) * 100
      )}%）`
    )
  }
  return [line1, parts.join(' · ')]
}

/** 用四反引号围栏包住任意文本（内容里出现 ``` 也不会破坏 Markdown 结构） */
function fence(text: string, lang = ''): string {
  return `\`\`\`\`${lang}\n${text}\n\`\`\`\``
}

function formatCost(cost: number | undefined): string {
  if (typeof cost !== 'number') return ''
  return ` · 费用 ≈¥${cost.toFixed(4)}`
}

/** token 数紧凑展示（上下文压缩记录的 before/after/摘要调用用量） */
function compactTokenText(count: number | undefined): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return '0'
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(Math.round(count))
}

function modeLabel(mode: string): string {
  if (mode === 'auto') return '自动'
  if (mode === 'full') return '全自动'
  if (mode === 'plan') return '计划'
  return '标准'
}

/** bash 执行位置标签（2026-12-25；轨迹 / Markdown 导出共用） */
export function traceSandboxLabel(mode: string | undefined): string {
  if (mode === 'sandbox') return '沙箱内·断网'
  if (mode === 'sandbox-net') return '沙箱内·联网'
  if (mode === 'host') return '沙箱外'
  if (mode === 'unavailable') return '沙箱不可用'
  return ''
}

/**
 * 轨迹 → 可读的 Markdown（导出/评估用）。
 * 按用户轮分节；每轮内按时间顺序列模型调用（思考/正文）、工具参数与结果、决策、待办、轮次结束。
 */
export function traceToMarkdown(records: AgentTraceRecord[]): string {
  const lines: string[] = []
  const start = records.find(
    (record): record is Extract<AgentTraceRecord, { type: 'task_start' }> =>
      record.type === 'task_start'
  )
  lines.push('# 任务轨迹')
  lines.push('')
  if (start) {
    lines.push(`- 任务：${start.task}`)
    lines.push(`- 工作区：${start.workspace}`)
    lines.push(`- 模型：${start.model} · 模式：${modeLabel(start.mode)}`)
    lines.push(`- 开始时间：${formatTraceClock(start.at)}`)
  }
  const summary = [...records]
    .reverse()
    .find(
      (record): record is Extract<AgentTraceRecord, { type: 'task_summary' }> =>
        record.type === 'task_summary'
    )
  if (summary) {
    const toolText = Object.entries(summary.tools)
      .map(([name, count]) => `${name}×${count}`)
      .join('、')
    lines.push(
      `- 汇总：状态 ${summary.status} · 模型调用 ${summary.calls} 次` +
        `${toolText ? ` · 工具 ${toolText}` : ''} · 错误 ${summary.errors} 次`
    )
    const [sumLine1, sumLine2] = traceStatsLines(computeTraceStats(records), '总')
    lines.push(`- ${sumLine1}`)
    lines.push(`- ${sumLine2}`)
  }
  lines.push('')

  // 分段接续记录（round=0）在轮次之前单独输出（2026-12-30）
  for (const record of records) {
    if (record.type !== 'continuation') continue
    lines.push(`## 接续自压缩前对话（${formatTraceClock(record.at)}）`)
    lines.push('')
    lines.push(
      record.keptTurns
        ? `上文已压缩归档，保留最近 ${record.keptTurns} 轮原文；新一轮对话从第 1 轮重新计数。`
        : '上文已压缩归档，未保留原文；新一轮对话从第 1 轮重新计数。'
    )
    lines.push('')
  }
  const rounds: number[] = []
  for (const record of records) {
    if (typeof record.round === 'number' && record.round > 0 && !rounds.includes(record.round)) {
      rounds.push(record.round)
    }
  }
  for (const round of rounds.sort((a, b) => a - b)) {
    const list = filterTraceByRound(records, round)
    if (list.length === 0) continue
    const prompt = list.find(
      (record) => record.type === 'user_message' || record.type === 'follow_up'
    )
    const promptText =
      prompt && (prompt.type === 'user_message' || prompt.type === 'follow_up') ? prompt.text : ''
    lines.push(`## 第 ${round} 轮${promptText ? ` · 用户：${promptText.replace(/\s+/g, ' ')}` : ''}`)
    lines.push('')
    const roundStats = computeTraceStats(list)
    if (roundStats.calls > 0) {
      const [statLine1, statLine2] = traceStatsLines(roundStats)
      lines.push(`> ${statLine1}`)
      lines.push('>')
      lines.push(`> ${statLine2}`)
      lines.push('')
    }
    for (const record of list) {
      switch (record.type) {
        case 'task_start':
          if (record.systemPrompt) {
            lines.push('<details><summary>系统提示词快照</summary>')
            lines.push('')
            lines.push(fence(record.systemPrompt, 'text'))
            lines.push('')
            lines.push('</details>')
            lines.push('')
          }
          break
        case 'user_message':
        case 'follow_up': {
          const attach = record.attachments?.length ? `（附件：${record.attachments.join('、')}）` : ''
          lines.push(`### 用户（${formatTraceClock(record.at)}）`)
          lines.push('')
          lines.push(`${record.text}${attach}`)
          lines.push('')
          break
        }
        case 'llm_response': {
          lines.push(
            `### 模型调用 #${record.turn}（${formatTraceClock(record.at)} · 耗时 ${formatTraceDuration(record.durationMs)} · 入 ${record.input} / 出 ${record.output} / 缓存 ${record.cacheRead} tokens${formatCost(record.cost)}）`
          )
          lines.push('')
          if (record.thinking) {
            lines.push('**思考**')
            lines.push('')
            lines.push(fence(record.thinking, 'text'))
            lines.push('')
          }
          if (record.text) {
            lines.push('**回复**')
            lines.push('')
            lines.push(record.text)
            lines.push('')
          }
          if (record.stopReason === 'error' || record.errorMessage) {
            lines.push(`**错误**：${record.stopReason ?? ''} ${record.errorMessage ?? ''}`.trim())
            lines.push('')
          }
          break
        }
        case 'tool_call': {
          const sandboxHint = traceSandboxLabel(record.sandbox)
          lines.push(
            `### 工具调用 ${traceToolTitle(record.name)}（${formatTraceClock(record.at)}${
              sandboxHint ? ` · ${sandboxHint}` : ''
            }）`
          )
          lines.push('')
          lines.push('参数：')
          lines.push('')
          let argsText: string
          try {
            argsText = JSON.stringify(record.args, null, 2) ?? String(record.args)
          } catch {
            argsText = String(record.args)
          }
          lines.push(fence(argsText, 'json'))
          lines.push('')
          break
        }
        case 'tool_decision': {
          const label =
            record.action === 'allow'
              ? '自动放行'
              : record.action === 'deny'
                ? '拒绝'
                : record.allowed
                  ? '用户确认允许'
                  : '用户拒绝'
          lines.push(
            `- 权限决策（${traceToolTitle(record.name)}）：${label}${record.reason ? ` — ${record.reason}` : ''}`
          )
          break
        }
        case 'tool_result': {
          const sandboxHint = traceSandboxLabel(record.sandbox)
          lines.push(
            `### 工具结果 ${traceToolTitle(record.name)}（${formatTraceClock(record.at)} · ${record.isError ? '失败' : '成功'}${
              typeof record.durationMs === 'number'
                ? ` · 耗时 ${formatTraceDuration(record.durationMs)}`
                : ''
            }${sandboxHint ? ` · ${sandboxHint}` : ''}）`
          )
          lines.push('')
          lines.push(fence(record.output, 'text'))
          lines.push('')
          break
        }
        case 'question':
          lines.push(`### 提问（${formatTraceClock(record.at)}）`)
          lines.push('')
          lines.push(record.question)
          lines.push('')
          lines.push(`选项：${record.options.join(' / ')}`)
          lines.push('')
          break
        case 'question_answer':
          lines.push(`- 用户提交：${record.answer ?? '（未提交）'}`)
          lines.push('')
          break
        case 'todo':
          lines.push('### 待办')
          lines.push('')
          for (const item of record.items) {
            lines.push(`- [${item.status === 'done' ? 'x' : ' '}] ${item.text}（${item.status}）`)
          }
          lines.push('')
          break
        case 'round_end':
          lines.push(
            `### 本轮结束（${formatTraceClock(record.at)} · 状态 ${record.status} · 耗时 ${formatTraceDuration(record.durationMs)}${record.error ? ` · 错误：${record.error}` : ''}）`
          )
          lines.push('')
          break
        case 'continuation': {
          lines.push(
            `### 接续自压缩前对话（${formatTraceClock(record.at)}）`
          )
          lines.push('')
          lines.push(
            record.keptTurns
              ? `上文已压缩归档，保留最近 ${record.keptTurns} 轮原文；新一轮对话从第 1 轮重新计数。`
              : '上文已压缩归档，未保留原文；新一轮对话从第 1 轮重新计数。'
          )
          lines.push('')
          break
        }
        case 'compact': {
          const reason = record.reason === 'auto' ? '自动' : '手动'
          lines.push(
            `### 上下文压缩（${reason}${record.mode === 'brief' ? ' · 简要摘要' : ''}${
              record.nextSegment ? ' · 已开始新一轮对话' : ''
            } · ${formatTraceClock(
              record.at
            )}${
              typeof record.durationMs === 'number'
                ? ` · 耗时 ${formatTraceDuration(record.durationMs)}`
                : ''
            }）`
          )
          lines.push('')
          lines.push(
            `上下文 ${compactTokenText(record.beforeUsed)} → 约 ${compactTokenText(record.afterUsed)}` +
              (typeof record.keptRecent === 'number'
                ? ` · 保留最近 ${record.keptTurns ?? 1} 轮原文（${record.keptRecent} 条消息）`
                : '') +
              (typeof record.dropped === 'number' ? ` · 摘要替代 ${record.dropped} 条` : '') +
              (typeof record.input === 'number'
                ? ` · 摘要调用 入 ${compactTokenText(record.input)} / 出 ${compactTokenText(record.output)}`
                : '')
          )
          lines.push('')
          if (record.summary) {
            lines.push('摘要：')
            lines.push('')
            lines.push(fence(record.summary, 'text'))
            lines.push('')
          }
          break
        }
        case 'task_summary':
          break
        default:
          break
      }
    }
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}
