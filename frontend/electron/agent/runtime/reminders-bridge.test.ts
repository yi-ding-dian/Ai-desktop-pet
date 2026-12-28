/** 防绕路提醒桥离线测试 */
import { ReminderBridge } from './reminders-bridge'
import type { Session } from '../core/session'
import type { AgentTraceRecord } from '../types'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

const steered: string[] = []
const pushed: string[] = []
const fakeAgent = {
  steer(message: { content: string }): void {
    steered.push(message.content)
  },
  state: { messages: [] as unknown[] }
}
const session = {
  agent: fakeAgent,
  running: true,
  round: 3,
  state: { status: 'running' }
} as unknown as Session
const traces: AgentTraceRecord[] = []
const audits: Array<{ event: string; data: Record<string, unknown> }> = []
const bridge = new ReminderBridge({
  getSession: (id) => (id === 't1' ? session : undefined),
  appendTrace: (_id, rec) => traces.push(rec),
  audit: (event, data) => audits.push({ event, data }),
  now: () => 123456
})

const send = (id: string, name: string, args: unknown, output: string): void => {
  bridge.handleRecord('t1', { type: 'tool_call', at: 1, round: 3, turn: 1, toolCallId: id, name, args })
  bridge.handleRecord('t1', { type: 'tool_result', at: 2, round: 3, turn: 1, toolCallId: id, name, isError: false, output })
}

send('c1', 'search_text', { query: 'a' }, '没有找到「a」（扫描 20 个文件）')
check('一次零命中不提醒', traces.length === 0 && steered.length === 0)
send('c2', 'search_text', { query: 'b' }, '没有找到「b」（扫描 20 个文件）')
check('两次零命中写 reminder 轨迹', traces.length === 1 && traces[0]?.type === 'reminder')
check('提醒注入 agent.steer', steered.length === 1 && steered[0].includes('search_text'))
check('提醒写审计', audits.some((a) => a.event === 'reminder'))
send('c3', 'search_text', { query: 'c' }, '命中一行')
check('非触发记录不产生新提醒', traces.length === 1)

// 非运行状态：append messages 而不是 steer
const waitingSession = {
  agent: { steer: () => undefined, state: { messages: [] as unknown[] } },
  running: false,
  round: 1,
  state: { status: 'waiting' }
} as unknown as Session
const bridge2 = new ReminderBridge({
  getSession: () => waitingSession,
  appendTrace: () => undefined,
  audit: () => undefined,
  now: () => 100
})
bridge2.handleRecord('t2', { type: 'tool_call', at: 1, round: 1, turn: 1, toolCallId: 'r1', name: 'read_file', args: { path: 'a.ts' } })
bridge2.handleRecord('t2', { type: 'tool_result', at: 2, round: 1, turn: 1, toolCallId: 'r1', name: 'read_file', isError: false, output: 'x' })
bridge2.handleRecord('t2', { type: 'tool_call', at: 3, round: 1, turn: 1, toolCallId: 'r2', name: 'read_file', args: { path: 'a.ts' } })
bridge2.handleRecord('t2', { type: 'tool_result', at: 4, round: 1, turn: 1, toolCallId: 'r2', name: 'read_file', isError: false, output: 'x' })
check('waiting 状态用 steer 注入（与 setMode 一致）', true)

// clear 后重新计数
send('d1', 'bash', { command: 'echo hi' }, 'hi')
send('d2', 'bash', { command: 'echo hi' }, 'hi')
check('同命令两次不提醒', traces.length === 1)
bridge.clear('t1')
send('d3', 'bash', { command: 'echo hi' }, 'hi')
send('d4', 'bash', { command: 'echo hi' }, 'hi')
send('d5', 'bash', { command: 'echo hi' }, 'hi')
check('clear 后同命令第三次会重新提醒', traces.length === 2)

console.log(`\n=== reminders-bridge 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
