/**
 * 任务轨迹展示工具离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-trace
 */
import assert from 'node:assert/strict'
import type { AgentTraceRecord } from '../../../electron/ipc/channels'
import {
  computeTraceStats,
  filterTraceByRound,
  findRoundOfTurn,
  formatTraceDuration,
  hitRateOf,
  tokensPerSecondOf,
  traceStatsLines,
  traceToJsonl,
  traceToMarkdown,
  traceToolLabel
} from './trace-markdown'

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

const records: AgentTraceRecord[] = [
  {
    type: 'task_start',
    at: 1000,
    round: 1,
    task: '写冒泡排序',
    workspace: '/tmp/ws',
    model: 'deepseek-flash',
    mode: 'standard',
    systemPrompt: 'sys prompt'
  },
  { type: 'user_message', at: 1001, round: 1, text: '写冒泡排序' },
  { type: 'turn_start', at: 1100, round: 1, turn: 1 },
  {
    type: 'llm_response',
    at: 1500,
    round: 1,
    turn: 1,
    durationMs: 400,
    input: 100,
    output: 50,
    cacheRead: 20,
    cost: 0.01,
    thinking: '先写代码',
    text: '好的'
  },
  {
    type: 'tool_call',
    at: 1600,
    round: 1,
    turn: 1,
    toolCallId: 'c1',
    name: 'write_file',
    args: { path: 'a.py', content: 'print(1)' }
  },
  {
    type: 'tool_decision',
    at: 1601,
    round: 1,
    turn: 1,
    toolCallId: 'c1',
    name: 'write_file',
    action: 'confirm',
    allowed: true
  },
  {
    type: 'tool_result',
    at: 1700,
    round: 1,
    turn: 1,
    toolCallId: 'c1',
    name: 'write_file',
    isError: false,
    durationMs: 100,
    output: '已写入 a.py'
  },
  { type: 'round_end', at: 1800, round: 1, turn: 1, status: 'done', durationMs: 700 },
  { type: 'follow_up', at: 2000, round: 2, text: '改成降序' },
  { type: 'turn_start', at: 2100, round: 2, turn: 2 },
  {
    type: 'llm_response',
    at: 2500,
    round: 2,
    turn: 2,
    durationMs: 200,
    input: 120,
    output: 30,
    cacheRead: 10,
    text: '已改成降序'
  },
  { type: 'round_end', at: 2600, round: 2, turn: 2, status: 'done', durationMs: 500 }
]

check('findRoundOfTurn 定位 turn 所属轮次', findRoundOfTurn(records, 2) === 2 && findRoundOfTurn(records, 1) === 1)
check('findRoundOfTurn 找不到时退到第一轮', findRoundOfTurn(records, 99) === 1 && findRoundOfTurn([], 1) === null)
check('filterTraceByRound 过滤指定轮', filterTraceByRound(records, 2).length === 4)

const jsonl = traceToJsonl(records)
check('traceToJsonl 每行一条 JSON', jsonl.trim().split('\n').length === records.length && jsonl.endsWith('\n'))
check('traceToJsonl 空数组返回空串', traceToJsonl([]) === '')

const md = traceToMarkdown(records)
check('Markdown 含任务头与模型/模式', md.includes('# 任务轨迹') && md.includes('写冒泡排序') && md.includes('deepseek-flash'))
check('Markdown 含两轮分节', md.includes('## 第 1 轮') && md.includes('## 第 2 轮'))
check('Markdown 含思考/回复/工具参数/结果', md.includes('先写代码') && md.includes('**回复**') && md.includes('"path": "a.py"') && md.includes('已写入 a.py'))
check('Markdown 含权限决策与轮次结束', md.includes('用户确认允许') && md.includes('本轮结束'))
check('Markdown 含追问文本', md.includes('改成降序'))
check('traceToolLabel 映射与未知回退', traceToolLabel('read_file') === '读取文件' && traceToolLabel('custom_tool') === 'custom_tool')

const round1 = filterTraceByRound(records, 1)
const stats1 = computeTraceStats(round1)
check(
  'computeTraceStats 本轮：调用/生成/输入输出/费用/耗时',
  stats1.calls === 1 &&
    stats1.genMs === 400 &&
    stats1.input === 100 &&
    stats1.output === 50 &&
    stats1.cacheRead === 20 &&
    Math.abs((stats1.cost ?? 0) - 0.01) < 1e-9 &&
    stats1.durationMs === 700
)
check('hitRateOf / tokensPerSecondOf', hitRateOf(stats1) === 17 && tokensPerSecondOf(stats1) === 125)
const statLines = traceStatsLines(stats1)
check(
  'traceStatsLines 两行统计完整',
  statLines.length === 2 &&
    statLines[0].includes('本轮耗时') &&
    statLines[0].includes('调用 1 次') &&
    statLines[0].includes('生成') &&
    statLines[0].includes('125token/s') &&
    statLines[1].includes('未命中 100') &&
    statLines[1].includes('（17%）') &&
    statLines[1].includes('输出 50 tokens') &&
    statLines[1].includes('费用 ≈¥0.0100')
)
check('Markdown 每轮含统计行', md.includes('> 本轮耗时') && md.includes('> 未命中 100'))

// 带上下文字段的新记录：round_end 字段 authoritative + 上下文展示
const withStats: AgentTraceRecord[] = [
  ...round1,
  {
    type: 'round_end',
    at: 1800,
    round: 1,
    turn: 1,
    status: 'done',
    durationMs: 700,
    calls: 1,
    genMs: 400,
    input: 100,
    output: 50,
    cacheRead: 20,
    cost: 0.01,
    contextUsed: 62800,
    contextWindow: 1000000
  }
]
const stats2 = computeTraceStats(withStats)
check(
  'round_end 统计字段与上下文占用',
  stats2.contextUsed === 62800 && stats2.contextWindow === 1000000
)
const statLines2 = traceStatsLines(stats2)
check('上下文信息展示', statLines2[1].includes('上下文 62800 / 1000000（6%）'))
check('formatTraceDuration', formatTraceDuration(500) === '500ms' && formatTraceDuration(2400) === '2.4s')

const compactRecords: AgentTraceRecord[] = [
  {
    type: 'task_start',
    at: 1000,
    round: 1,
    task: 'x',
    workspace: '/tmp/ws',
    model: 'deepseek-flash',
    mode: 'auto',
    systemPrompt: 's'
  },
  { type: 'user_message', at: 1001, round: 1, text: 'x' },
  {
    type: 'compact',
    at: 2000,
    round: 1,
    reason: 'auto',
    beforeUsed: 820000,
    beforeWindow: 1000000,
    afterUsed: 12000,
    keptRecent: 3,
    keptTurns: 1,
    dropped: 20,
    summary: '1. 用户请求：x',
    durationMs: 2300,
    input: 30000,
    output: 800,
    cacheRead: 1000,
    cost: 0.02
  }
]
const compactMd = traceToMarkdown(compactRecords)
check(
  'compact 记录写入 Markdown（标题/上下文变化/摘要）',
  compactMd.includes('上下文压缩（自动') &&
    compactMd.includes('上下文 820.0k → 约 12.0k') &&
    compactMd.includes('保留最近 1 轮原文（3 条消息）') &&
    compactMd.includes('摘要替代 20 条') &&
    compactMd.includes('摘要调用 入 30.0k / 出 800') &&
    compactMd.includes('1. 用户请求：x')
)
const compactStats = computeTraceStats(compactRecords)
check(
  'compact 用量计入轨迹统计',
  compactStats.calls === 1 &&
    compactStats.input === 30000 &&
    compactStats.output === 800 &&
    compactStats.contextUsed === 12000
)

console.log(`\n=== work trace markdown 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) process.exit(1)
