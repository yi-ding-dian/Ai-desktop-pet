/**
 * 任务轨迹的纯函数工具（2026-12-25）：轮次定位 / 过滤 / JSONL / Markdown 导出。
 * 不依赖 DOM 与 Electron，离线单测直接跑（trace-markdown.test.ts）。
 */
import type { AgentTraceRecord } from '../../../electron/ipc/channels'

/** 找到某次模型调用（turn）所属的用户轮（round）；找不到时退到第一轮 */
export function findRoundOfTurn(records: AgentTraceRecord[], turn: number): number | null {
  for (const record of records) {
    const item = record as { round?: unknown; turn?: unknown }
    if (item.turn === turn && typeof item.round === 'number') return item.round
  }
  for (const record of records) {
    if (typeof record.round === 'number') return record.round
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

  const rounds: number[] = []
  for (const record of records) {
    if (typeof record.round === 'number' && !rounds.includes(record.round)) rounds.push(record.round)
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
          lines.push(`- 用户回答：${record.answer ?? '（未回答）'}`)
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
        case 'compact': {
          const reason = record.reason === 'auto' ? '自动' : '手动'
          lines.push(
            `### 上下文压缩（${reason} · ${formatTraceClock(record.at)}${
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
          lines.push('摘要：')
          lines.push('')
          lines.push(fence(record.summary, 'text'))
          lines.push('')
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

/** 工具名 → 中文可读标签（轨迹抽屉展示用；未知名原样显示） */
export function traceToolLabel(name: string): string {
  const map: Record<string, string> = {
    list_files: '列目录',
    read_file: '读取文件',
    search_text: '搜索文本',
    write_file: '写入文件',
    edit_file: '修改文件',
    delete_path: '删除',
    bash: '执行命令',
    web_search: '联网搜索',
    web_fetch: '抓取网页',
    disk_usage: '磁盘占用',
    cleanup_candidates: '可清理统计',
    todo: '待办',
    ask_user: '提问',
    memory: '长期记忆'
  }
  return map[name] ?? name
}

/**
 * 工具展示名（2026-12-27）：带原始工具名 + 中文说明，MCP 拆成 MCP · server · tool。
 * 例：read_file → "read_file · 读取文件"；mcp__playwright__browser_click → "MCP · playwright · browser_click"
 */
export function traceToolTitle(name: string): string {
  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length)
    const sep = rest.indexOf('__')
    const server = sep >= 0 ? rest.slice(0, sep) : rest
    const tool = sep >= 0 ? rest.slice(sep + 2) : ''
    return `MCP · ${server}${tool ? ` · ${tool}` : ''}`
  }
  const label = traceToolLabel(name)
  return label === name ? name : `${name} · ${label}`
}

/** 工具参数一行摘要（折叠时可见）：优先取命令行/路径/关键词等关键字段 */
export function traceArgsSummary(name: string, args: unknown, maxLen = 90): string {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>
  const str = (key: string): string => {
    const value = a[key]
    return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
  }
  let summary = ''
  if (name === 'bash') {
    summary = str('command').split(/\r?\n/).find((line) => line.trim()) ?? ''
  } else if (
    name === 'read_file' ||
    name === 'edit_file' ||
    name === 'write_file' ||
    name === 'delete_path'
  ) {
    summary = [str('path'), str('offset') ? `@${str('offset')}` : ''].filter(Boolean).join(' ')
  } else if (name === 'search_text') {
    const scope = str('path') || str('include')
    summary = [str('query'), scope ? `@ ${scope}` : ''].filter(Boolean).join(' ')
  } else if (name === 'list_files') {
    summary = [str('path') || '.', str('pattern') ? `· ${str('pattern')}` : '']
      .filter(Boolean)
      .join(' ')
  } else if (name === 'web_search') {
    summary = str('query')
  } else if (name === 'web_fetch') {
    summary = str('url')
  } else {
    // MCP / 其他工具：挑最常见的定位字段，没有就退到紧凑 JSON
    for (const key of ['url', 'element', 'text', 'command', 'query', 'path', 'filePath', 'key', 'name']) {
      if (str(key)) {
        summary = `${key}: ${str(key)}`
        break
      }
    }
    if (!summary) {
      try {
        summary = JSON.stringify(args ?? {})
      } catch {
        summary = ''
      }
    }
  }
  summary = summary.replace(/\s+/g, ' ').trim()
  return summary.length > maxLen ? `${summary.slice(0, maxLen - 1)}…` : summary
}

// ---------------------------------------------------------------- 轨迹过滤与搜索（2026-12-27）

/** 类型筛选项（组内多选 OR；空选 = 不限） */
export type TraceTypeKey =
  | 'llm'
  | 'thinking'
  | 'reply'
  | 'tool_call'
  | 'tool_result'
  | 'decision'
  | 'user'
  | 'other'
  | 'error'

export const TRACE_TYPE_FILTERS: ReadonlyArray<{ key: TraceTypeKey; label: string }> = [
  { key: 'llm', label: '模型调用' },
  { key: 'thinking', label: '思考' },
  { key: 'reply', label: '回复' },
  { key: 'tool_call', label: '工具调用' },
  { key: 'tool_result', label: '工具结果' },
  { key: 'decision', label: '权限' },
  { key: 'user', label: '用户' },
  { key: 'other', label: '其他' },
  { key: 'error', label: '失败/拒绝' }
]

export function traceRecordMatchesType(record: AgentTraceRecord, key: TraceTypeKey): boolean {
  switch (key) {
    case 'llm':
      return record.type === 'llm_response'
    case 'thinking':
      return record.type === 'llm_response' && Boolean(record.thinking)
    case 'reply':
      return record.type === 'llm_response' && Boolean(record.text)
    case 'tool_call':
      return record.type === 'tool_call'
    case 'tool_result':
      return record.type === 'tool_result'
    case 'decision':
      // 自动放行折叠进工具调用条目，不再作为独立权限记录参与筛选/计数
      return record.type === 'tool_decision' && record.action !== 'allow'
    case 'user':
      return record.type === 'user_message' || record.type === 'follow_up'
    case 'other':
      return (
        record.type === 'question' ||
        record.type === 'question_answer' ||
        record.type === 'todo' ||
        record.type === 'compact' ||
        record.type === 'round_end'
      )
    case 'error':
      return (
        (record.type === 'tool_result' && record.isError) ||
        (record.type === 'llm_response' &&
          (record.stopReason === 'error' || Boolean(record.errorMessage))) ||
        (record.type === 'tool_decision' &&
          (record.action === 'deny' || record.allowed === false))
      )
  }
}

/** 工具归类：bash / MCP 合并 / 各文件与联网工具 / 其他 */
const TRACE_TOOL_CATEGORY_LABELS: Record<string, string> = {
  bash: 'bash',
  mcp: 'MCP',
  read_file: '读取文件',
  edit_file: '编辑文件',
  write_file: '写入文件',
  delete_path: '删除',
  search_text: '搜索文本',
  list_files: '列目录',
  web: '联网',
  disk: '磁盘',
  memory: '记忆',
  todo: '待办',
  ask_user: '提问',
  other: '其他工具'
}

const TRACE_TOOL_CATEGORY_ORDER = Object.keys(TRACE_TOOL_CATEGORY_LABELS)

export function traceToolCategory(name: string): string {
  if (name === 'bash') return 'bash'
  if (name.startsWith('mcp__')) return 'mcp'
  if (name === 'web_search' || name === 'web_fetch') return 'web'
  if (name === 'disk_usage' || name === 'cleanup_candidates') return 'disk'
  if (Object.prototype.hasOwnProperty.call(TRACE_TOOL_CATEGORY_LABELS, name)) return name
  return 'other'
}

export function traceToolCategoryLabel(key: string): string {
  return TRACE_TOOL_CATEGORY_LABELS[key] ?? key
}

/** 单条记录的可搜索文本（参数 / 输出 / 思考 / 回复 / 提问 / 待办 / 摘要等；不含 type 名与系统提示词） */
export function traceRecordSearchText(record: AgentTraceRecord): string {
  const parts: string[] = []
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value) parts.push(value)
  }
  const pushName = (name: string): void => {
    parts.push(name, traceToolLabel(name))
  }
  switch (record.type) {
    case 'task_start':
      push(record.task)
      push(record.workspace)
      push(record.model)
      break
    case 'user_message':
    case 'follow_up':
      push(record.text)
      record.attachments?.forEach(push)
      break
    case 'llm_response':
      push(record.thinking)
      push(record.text)
      push(record.errorMessage)
      break
    case 'tool_call':
      pushName(record.name)
      try {
        push(JSON.stringify(record.args))
      } catch {
        /* 忽略不可序列化参数 */
      }
      break
    case 'tool_decision':
      pushName(record.name)
      push(record.reason)
      break
    case 'tool_result':
      pushName(record.name)
      push(record.output)
      break
    case 'question':
      push(record.question)
      record.options?.forEach(push)
      break
    case 'question_answer':
      push(record.answer)
      break
    case 'todo':
      record.items?.forEach((item) => push(item.text))
      break
    case 'compact':
      push(record.summary)
      break
    case 'round_end':
      push(record.error)
      break
    default:
      break
  }
  return parts.join('\n').toLowerCase()
}

/** 搜索词 → 小写 token（空格分词、去重、长词优先便于高亮） */
export function traceQueryTokens(query: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of query.toLowerCase().split(/\s+/)) {
    if (!part || seen.has(part)) continue
    seen.add(part)
    tokens.push(part)
  }
  return tokens.sort((a, b) => b.length - a.length)
}

export interface TraceFilterOptions {
  /** 选中的类型（空 = 不限） */
  types?: TraceTypeKey[]
  /** 选中的工具分类 key（空 = 不限；仅作用于工具调用/结果/权限三类记录） */
  tools?: string[]
  /** 搜索词（空格分词 AND，不区分大小写） */
  query?: string
}

/** 轨迹过滤：类型 ∩ 工具 ∩ 搜索词（组内多选为 OR） */
export function filterTraceRecords(
  records: AgentTraceRecord[],
  options: TraceFilterOptions
): AgentTraceRecord[] {
  const types = options.types ?? []
  const tools = options.tools ?? []
  const tokens = traceQueryTokens(options.query ?? '')
  const toolSet = new Set(tools)
  return records.filter((record) => {
    // 自动放行不占列表行（在工具调用条目上以小标签展示）；确认允许/拒绝仍保留
    if (record.type === 'tool_decision' && record.action === 'allow') return false
    if (types.length > 0 && !types.some((key) => traceRecordMatchesType(record, key))) {
      return false
    }
    if (toolSet.size > 0) {
      if (
        record.type !== 'tool_call' &&
        record.type !== 'tool_result' &&
        record.type !== 'tool_decision'
      ) {
        return false
      }
      if (!toolSet.has(traceToolCategory(record.name))) return false
    }
    if (tokens.length > 0) {
      const haystack = traceRecordSearchText(record)
      if (!tokens.every((token) => haystack.includes(token))) return false
    }
    return true
  })
}

/** 各类型在记录集中的命中数（用于 chip 角标） */
export function traceTypeCounts(records: AgentTraceRecord[]): Record<TraceTypeKey, number> {
  const counts: Record<TraceTypeKey, number> = {
    llm: 0,
    thinking: 0,
    reply: 0,
    tool_call: 0,
    tool_result: 0,
    decision: 0,
    user: 0,
    other: 0,
    error: 0
  }
  for (const record of records) {
    for (const { key } of TRACE_TYPE_FILTERS) {
      if (traceRecordMatchesType(record, key)) counts[key] += 1
    }
  }
  return counts
}

/** 各工具分类的调用次数（按 tool_call 计；只返回出现过的，固定顺序） */
export function traceToolCounts(
  records: AgentTraceRecord[]
): Array<{ key: string; label: string; count: number }> {
  const counts = new Map<string, number>()
  for (const record of records) {
    if (record.type !== 'tool_call') continue
    const key = traceToolCategory(record.name)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return TRACE_TOOL_CATEGORY_ORDER.filter((key) => counts.has(key)).map((key) => ({
    key,
    label: traceToolCategoryLabel(key),
    count: counts.get(key) ?? 0
  }))
}
