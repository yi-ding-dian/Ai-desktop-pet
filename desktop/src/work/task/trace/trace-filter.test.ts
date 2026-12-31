/**
 * 任务轨迹过滤 / 搜索 / 工具命名离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-trace
 */
import assert from 'node:assert/strict'
import type { AgentTraceRecord } from '../../../../electron/ipc/channels'
import {
  filterTraceRecords,
  traceArgsSummary,
  traceQueryTokens,
  traceToolCategory,
  traceToolCategoryLabel,
  traceToolCounts,
  traceToolLabel,
  traceToolTitle,
  traceTypeCounts
} from './trace-filter'

let pass = 0
const failures: string[] = []
function check(name: string, cond: boolean): void {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    failures.push(name)
    console.error(`  ✗ ${name}`)
  }
}

check('traceToolLabel 映射与未知回退', traceToolLabel('read_file') === '读取文件' && traceToolLabel('custom_tool') === 'custom_tool')

const filterRecords: AgentTraceRecord[] = [
  { type: 'user_message', at: 1, round: 1, text: '跑一下 npm test' },
  {
    type: 'llm_response',
    at: 2,
    round: 1,
    turn: 1,
    durationMs: 10,
    input: 1,
    output: 1,
    cacheRead: 0,
    thinking: '需要先看测试',
    text: '开始执行'
  },
  {
    type: 'tool_call',
    at: 3,
    round: 1,
    turn: 1,
    toolCallId: 'b1',
    name: 'bash',
    args: { command: 'npm test' }
  },
  {
    type: 'tool_decision',
    at: 4,
    round: 1,
    turn: 1,
    toolCallId: 'b1',
    name: 'bash',
    action: 'allow',
    allowed: true
  },
  {
    type: 'tool_result',
    at: 5,
    round: 1,
    turn: 1,
    toolCallId: 'b1',
    name: 'bash',
    isError: true,
    durationMs: 20,
    output: 'FAIL test/foo.test.ts'
  },
  {
    type: 'tool_call',
    at: 6,
    round: 1,
    turn: 1,
    toolCallId: 'm1',
    name: 'mcp__playwright__browser_navigate',
    args: { url: 'http://127.0.0.1' }
  },
  {
    type: 'tool_result',
    at: 7,
    round: 1,
    turn: 1,
    toolCallId: 'm1',
    name: 'mcp__playwright__browser_navigate',
    isError: false,
    durationMs: 30,
    output: 'ok'
  }
]

check(
  '工具归类：bash / MCP 合并 / 联网 / 其他',
  traceToolCategory('bash') === 'bash' &&
    traceToolCategory('mcp__playwright__browser_click') === 'mcp' &&
    traceToolCategory('web_search') === 'web' &&
    traceToolCategory('custom_tool') === 'other' &&
    traceToolCategoryLabel('mcp') === 'MCP'
)
check(
  '按工具过滤：bash 含调用/结果两条（自动放行折叠不占行），MCP 两条',
  filterTraceRecords(filterRecords, { tools: ['bash'] }).length === 2 &&
    filterTraceRecords(filterRecords, { tools: ['bash'] }).every(
      (record) => record.type !== 'tool_decision'
    ) &&
    filterTraceRecords(filterRecords, { tools: ['mcp'] }).length === 2
)
check(
  'traceToolTitle：原名+中文说明、MCP 拆分、未知工具回退',
  traceToolTitle('read_file') === 'read_file · 读取文件' &&
    traceToolTitle('bash') === 'bash · 执行命令' &&
    traceToolTitle('mcp__playwright__browser_navigate') ===
      'MCP · playwright · browser_navigate' &&
    traceToolTitle('custom_tool') === 'custom_tool'
)
check(
  'traceArgsSummary：bash 首行 / 文件路径 / 搜索词 / MCP 字段 / 截断',
  traceArgsSummary('bash', { command: 'git status\n  --short' }) === 'git status' &&
    traceArgsSummary('read_file', { path: 'src/a.ts', offset: 20 }) === 'src/a.ts @20' &&
    traceArgsSummary('search_text', { query: '追溯', path: 'src' }) === '追溯 @ src' &&
    traceArgsSummary('mcp__playwright__browser_click', { element: '追溯', target: 'e1' }) ===
      'element: 追溯' &&
    traceArgsSummary('bash', { command: 'x'.repeat(120) }).length === 90
)
check(
  '按类型过滤：失败/拒绝只命中出错的 bash 结果',
  filterTraceRecords(filterRecords, { types: ['error'] })[0]?.type === 'tool_result'
)
check(
  '搜索：空格分词 AND、不区分大小写、覆盖参数/输出/正文',
  filterTraceRecords(filterRecords, { query: 'npm TEST' }).length === 2 &&
    filterTraceRecords(filterRecords, { query: 'test FAIL' }).length === 1 &&
    filterTraceRecords(filterRecords, { query: '开始执行' }).length === 1
)
check(
  '组合过滤：类型 ∩ 工具 ∩ 搜索词',
  filterTraceRecords(filterRecords, {
    types: ['tool_result'],
    tools: ['mcp'],
    query: 'ok'
  }).length === 1 &&
    filterTraceRecords(filterRecords, { types: ['tool_call'], tools: ['mcp'], query: 'npm' })
      .length === 0
)
const typeCounts = traceTypeCounts(filterRecords)
const toolCounts = traceToolCounts(filterRecords)
check(
  'chip 计数：类型与工具调用次数',
  typeCounts.tool_call === 2 &&
    typeCounts.error === 1 &&
    typeCounts.decision === 0 &&
    typeCounts.user === 1 &&
    toolCounts.length === 2 &&
    toolCounts[0].key === 'bash' &&
    toolCounts[0].count === 1 &&
    toolCounts[1].key === 'mcp'
)
check(
  'traceQueryTokens 去重且长词优先',
  JSON.stringify(traceQueryTokens('ab  AB c')) === JSON.stringify(['ab', 'c'])
)

console.log(`\n=== work trace filter 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) process.exit(1)
