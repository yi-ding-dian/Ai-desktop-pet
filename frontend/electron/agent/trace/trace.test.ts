/**
 * 任务轨迹落盘离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-trace
 *
 * 覆盖：追加/读取/删除、保留最近 N 个（prune）、maxRoundOf、buildTraceSummary。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendTrace,
  buildTraceSummary,
  deleteTrace,
  hasTrace,
  loadTrace,
  maxRoundOf,
  pruneTraces,
  traceDir
} from './trace'
import type { AgentTraceRecord } from '../types'

const userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-trace-')))
const dir = traceDir(userData)

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

check('追加、读取、删除轨迹', () => {
  appendTrace(dir, 'task-1', {
    type: 'task_start',
    at: 1000,
    round: 1,
    task: '写冒泡排序',
    workspace: '/tmp/ws',
    model: 'deepseek-flash',
    mode: 'standard',
    systemPrompt: '你是小兔 agent'
  })
  appendTrace(dir, 'task-1', {
    type: 'user_message',
    at: 1001,
    round: 1,
    text: '写冒泡排序'
  })
  assert.equal(hasTrace(dir, 'task-1'), true)
  const records = loadTrace(dir, 'task-1')
  assert.equal(records.length, 2)
  assert.equal(records[0].type, 'task_start')
  assert.equal(records[1].at, 1001)
  deleteTrace(dir, 'task-1')
  assert.equal(hasTrace(dir, 'task-1'), false)
  assert.deepEqual(loadTrace(dir, 'task-1'), [])
})

check('损坏行跳过、空文件安全', () => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'task-bad.jsonl'),
    '{"type":"user_message","at":1,"round":1,"text":"ok"}\nnot-json\n{"broken":true}\n',
    'utf8'
  )
  const records = loadTrace(dir, 'task-bad')
  assert.equal(records.length, 1)
  assert.equal(records[0].type, 'user_message')
  deleteTrace(dir, 'task-bad')
})

check('maxRoundOf 取最大用户轮次', () => {
  const records: AgentTraceRecord[] = [
    { type: 'turn_start', at: 1, round: 1, turn: 1 },
    { type: 'turn_start', at: 2, round: 3, turn: 4 },
    { type: 'task_start', at: 3, round: 2, task: 't', workspace: '', model: 'm', mode: 'standard', systemPrompt: '' }
  ]
  assert.equal(maxRoundOf(records), 3)
  assert.equal(maxRoundOf([]), 0)
})

check('buildTraceSummary 汇总调用/工具/错误/用量/耗时/状态', () => {
  const records: AgentTraceRecord[] = [
    {
      type: 'task_start',
      at: 1000,
      round: 1,
      task: 't',
      workspace: '/w',
      model: 'deepseek-flash',
      mode: 'auto',
      systemPrompt: 'sys'
    },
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
      text: '好的'
    },
    { type: 'tool_call', at: 1600, round: 1, turn: 1, toolCallId: 'c1', name: 'read_file', args: { path: 'a' } },
    {
      type: 'tool_result',
      at: 1700,
      round: 1,
      turn: 1,
      toolCallId: 'c1',
      name: 'read_file',
      isError: false,
      durationMs: 100,
      output: 'content'
    },
    { type: 'tool_call', at: 1800, round: 1, turn: 1, toolCallId: 'c2', name: 'bash', args: { command: 'x' } },
    {
      type: 'tool_result',
      at: 1900,
      round: 1,
      turn: 1,
      toolCallId: 'c2',
      name: 'bash',
      isError: true,
      durationMs: 50,
      output: 'boom'
    },
    {
      type: 'llm_response',
      at: 2500,
      round: 1,
      turn: 2,
      durationMs: 300,
      input: 200,
      output: 80,
      cacheRead: 30,
      cost: 0.02
    },
    { type: 'round_end', at: 2600, round: 1, turn: 2, status: 'done', durationMs: 1600 }
  ]
  const summary = buildTraceSummary(records, 2600)
  assert.ok(summary)
  assert.equal(summary.type, 'task_summary')
  assert.equal(summary.mode, 'auto')
  assert.equal(summary.model, 'deepseek-flash')
  assert.equal(summary.status, 'done')
  assert.equal(summary.calls, 2)
  assert.equal(summary.tools.read_file, 1)
  assert.equal(summary.tools.bash, 1)
  assert.equal(summary.errors, 1)
  assert.equal(summary.input, 300)
  assert.equal(summary.output, 130)
  assert.equal(summary.cacheRead, 50)
  assert.ok(Math.abs((summary.cost ?? 0) - 0.03) < 1e-9)
  assert.equal(summary.durationMs, 1600)
  assert.equal(summary.genMs, 700)
  assert.equal(summary.contextUsed, undefined)
  assert.equal(buildTraceSummary(records, 2600, 'cancelled')?.status, 'cancelled')
  assert.equal(buildTraceSummary([]), null)
})

check('pruneTraces 只保留最近 N 个（按 mtime）', () => {
  const pruneDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-prune-')))
  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(path.join(pruneDir, `t-${i}.jsonl`), '{}\n', 'utf8')
    const time = new Date(2026, 0, 1, 0, i)
    fs.utimesSync(path.join(pruneDir, `t-${i}.jsonl`), time, time)
  }
  const removed = pruneTraces(pruneDir, 2)
  assert.equal(removed.length, 3)
  const left = fs.readdirSync(pruneDir).sort()
  assert.deepEqual(left, ['t-3.jsonl', 't-4.jsonl'])
  assert.deepEqual(pruneTraces(pruneDir, 2), [])
})
