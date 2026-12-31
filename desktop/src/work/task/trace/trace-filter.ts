/**
 * 任务轨迹过滤 / 搜索 / 工具命名与参数摘要（2026-12-27 从 trace-markdown.ts 拆出）。
 * 纯函数，不依赖 DOM 与 Electron；离线单测见 trace-filter.test.ts。
 */
import type { AgentTraceRecord } from '../../../../electron/ipc/channels'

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
        record.type === 'continuation' ||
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
    case 'continuation':
      push('接续自压缩前对话')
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
