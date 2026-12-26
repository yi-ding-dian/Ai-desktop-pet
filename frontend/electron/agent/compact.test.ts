/**
 * 任务模式上下文压缩离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-compact
 *
 * 覆盖：轻清理（保留最近工具结果/幂等/不动原数组）、整段压缩重组（摘要 + 最近一轮）、
 * 阈值判断、字符估算与展示。
 */
import assert from 'node:assert/strict'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
  buildCompactedMessages,
  CLEARED_TOOL_RESULT_TEXT,
  COMPACT_SUMMARY_PREFIX,
  COMPACT_SUMMARY_SUFFIX,
  estimateMessagesTokens,
  formatCompactTokens,
  microcompactMessages,
  shouldAutoCompact,
  stripLeadingSystem
} from './compact'

const system = (text: string): AgentMessage =>
  ({ role: 'system', content: text, timestamp: 0 }) as unknown as AgentMessage
const user = (text: string): AgentMessage =>
  ({ role: 'user', content: text, timestamp: 1 }) as unknown as AgentMessage
const assistant = (text: string): AgentMessage =>
  ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    timestamp: 2
  }) as unknown as AgentMessage
const toolResult = (id: string, text: string): AgentMessage =>
  ({
    role: 'toolResult',
    toolCallId: id,
    toolName: 'bash',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 3
  }) as unknown as AgentMessage

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

function main(): void {
  check('轻清理：保留最近 N 个工具结果，其余换占位，且不改原消息', () => {
    const messages: AgentMessage[] = [user('q')]
    for (let i = 1; i <= 5; i += 1) messages.push(toolResult(`t${i}`, `output-${i}`), assistant(`a${i}`))
    const result = microcompactMessages(messages, { keepRecentToolResults: 2 })
    assert.equal(result.cleared, 3)
    assert.equal(result.messages.length, messages.length)
    // 前 3 个被清、后 2 个保留
    const cases: Array<[number, boolean]> = [
      [1, false],
      [3, false],
      [5, false],
      [7, true],
      [9, true]
    ]
    for (const [index, keep] of cases) {
      const msg = result.messages[index] as unknown as { content: Array<{ text: string }> }
      const text = msg.content[0].text
      assert.equal(text === CLEARED_TOOL_RESULT_TEXT, !keep, `index=${index}`)
    }
    // 原数组/原消息不受影响
    const original = messages[1] as unknown as { content: Array<{ text: string }> }
    assert.equal(original.content[0].text, 'output-1')
    // 非工具消息原样保留
    assert.equal((result.messages[0] as unknown as { content: string }).content, 'q')
  })

  check('轻清理：已清理的结果幂等（cleared=0）', () => {
    const first = microcompactMessages(
      [user('q'), toolResult('t1', 'output-1'), toolResult('t2', 'output-2')],
      { keepRecentToolResults: 1 }
    )
    assert.equal(first.cleared, 1)
    const second = microcompactMessages(first.messages, { keepRecentToolResults: 1 })
    assert.equal(second.cleared, 0)
  })

  check('轻清理：没有工具结果时不变', () => {
    const messages = [user('q'), assistant('a')]
    const result = microcompactMessages(messages)
    assert.equal(result.cleared, 0)
    assert.deepEqual(result.messages, messages)
  })

  check('轻清理阈值：未超过 triggerChars 时不清理（保持历史前缀稳定）', () => {
    const messages: AgentMessage[] = [user('q')]
    for (let i = 1; i <= 12; i += 1) messages.push(toolResult(`t${i}`, `out-${i}`), assistant(`a${i}`))
    const result = microcompactMessages(messages, {
      keepRecentToolResults: 8,
      triggerChars: 60_000
    })
    assert.equal(result.cleared, 0)
    assert.equal(result.messages[1], messages[1])
  })

  check('轻清理阈值：超过 triggerChars 时批量清理保留区外的全部旧结果', () => {
    const big = 'x'.repeat(5_000)
    const messages: AgentMessage[] = [user('q')]
    for (let i = 1; i <= 12; i += 1) messages.push(toolResult(`t${i}`, big), assistant(`a${i}`))
    // 保留最近 8 个，前面 4 个合计 20k > triggerChars=10k → 清 4 个
    const result = microcompactMessages(messages, {
      keepRecentToolResults: 8,
      triggerChars: 10_000
    })
    assert.equal(result.cleared, 4)
    const texts = result.messages
      .filter((m) => (m as unknown as { role: string }).role === 'toolResult')
      .map((m) => (m as unknown as { content: Array<{ text: string }> }).content[0].text)
    assert.equal(texts.filter((t) => t === CLEARED_TOOL_RESULT_TEXT).length, 4)
    assert.equal(texts.filter((t) => t === big).length, 8)
    // 再次调用：已经清理过的不重复计数
    const second = microcompactMessages(result.messages, {
      keepRecentToolResults: 8,
      triggerChars: 10_000
    })
    assert.equal(second.cleared, 0)
  })

  check('整段压缩：保留头部 system + 摘要 + 最后一轮原文', () => {
    const messages = [
      system('sys'),
      user('第一问'),
      assistant('答1'),
      toolResult('t1', '旧结果'),
      user('第二问'),
      assistant('答2'),
      toolResult('t2', '最近结果')
    ]
    const built = buildCompactedMessages(messages, '  摘要正文  ', { maxRecentTurns: 1 })
    assert.equal(built.dropped, 3)
    assert.equal(built.keptTurns, 1)
    assert.equal(built.keptRecent, 3)
    assert.equal(built.messages.length, 5)
    const [head, summary, secondUser, secondAssistant, secondTool] = built.messages
    assert.equal((head as unknown as { role: string }).role, 'system')
    const summaryMsg = summary as unknown as { role: string; content: string }
    assert.equal(summaryMsg.role, 'user')
    assert.equal(
      summaryMsg.content,
      `${COMPACT_SUMMARY_PREFIX}摘要正文${COMPACT_SUMMARY_SUFFIX}`
    )
    assert.equal((secondUser as unknown as { role: string }).role, 'user')
    assert.equal((secondAssistant as unknown as { role: string }).role, 'assistant')
    assert.equal((secondTool as unknown as { role: string }).role, 'toolResult')
  })

  check('整段压缩：没有 user 消息时只保留摘要', () => {
    const built = buildCompactedMessages([assistant('a')], '摘要')
    assert.equal(built.keptRecent, 0)
    assert.equal(built.keptTurns, 0)
    assert.equal(built.dropped, 1)
    assert.equal(built.messages.length, 1)
  })

  check('整段压缩：默认保留最近 2 轮原文', () => {
    const messages = [
      user('第一问'),
      assistant('答1'),
      user('第二问'),
      assistant('答2'),
      user('第三问'),
      assistant('答3')
    ]
    const built = buildCompactedMessages(messages, '摘要')
    assert.equal(built.keptTurns, 2)
    assert.equal(built.keptRecent, 4)
    assert.equal(built.dropped, 2)
    const firstKept = built.messages[1] as unknown as { content: string }
    assert.equal(firstKept.content, '第二问')
  })

  check('整段压缩：超过字符上限时从旧轮次整轮舍去（当前一轮必留）', () => {
    const messages = [
      user('第一问'),
      assistant('答1'),
      user('第二问'),
      assistant('a'.repeat(50_000)),
      user('第三问'),
      assistant('答3')
    ]
    const built = buildCompactedMessages(messages, '摘要')
    assert.equal(built.keptTurns, 1)
    assert.equal(built.keptRecent, 2)
    assert.equal(built.dropped, 4)
    const firstKept = built.messages[1] as unknown as { content: string }
    assert.equal(firstKept.content, '第三问')

    // 当前最近一轮本身超过上限也保留
    const huge = [user('x'.repeat(50_000)), assistant('答')]
    const builtHuge = buildCompactedMessages(huge, '摘要')
    assert.equal(builtHuge.keptTurns, 1)
    assert.equal(builtHuge.keptRecent, 2)
  })

  check('整段压缩：最近一轮里旧工具结果也做轻清理', () => {
    const messages = [
      user('q'),
      toolResult('t1', 'old-1'),
      toolResult('t2', 'old-2'),
      toolResult('t3', 'recent-3')
    ]
    const built = buildCompactedMessages(messages, '摘要', { keepRecentToolResults: 1 })
    const firstTool = built.messages[2] as unknown as { content: Array<{ text: string }> }
    assert.equal(firstTool.content[0].text, CLEARED_TOOL_RESULT_TEXT)
    const lastTool = built.messages[4] as unknown as { content: Array<{ text: string }> }
    assert.equal(lastTool.content[0].text, 'recent-3')
  })

  check('阈值判断：默认 80%', () => {
    assert.equal(shouldAutoCompact(800, 1000), true)
    assert.equal(shouldAutoCompact(799, 1000), false)
    assert.equal(shouldAutoCompact(0, 1000), false)
    assert.equal(shouldAutoCompact(500, 0), false)
    assert.equal(shouldAutoCompact(undefined, 1000), false)
    assert.equal(shouldAutoCompact(500, 1000, 0.5), true)
  })

  check('stripLeadingSystem：只去开头 system', () => {
    const messages = [system('s1'), system('s2'), user('q'), system('mid'), assistant('a')]
    const stripped = stripLeadingSystem(messages)
    assert.equal(stripped.length, 3)
    assert.equal((stripped[0] as unknown as { role: string }).role, 'user')
    assert.equal((stripped[1] as unknown as { role: string }).role, 'system')
    assert.equal((stripped[2] as unknown as { role: string }).role, 'assistant')
  })

  check('token 估算与展示', () => {
    const small = estimateMessagesTokens([user('hello')])
    const big = estimateMessagesTokens([user('hello'), assistant('x'.repeat(3000))])
    assert.ok(big > small)
    assert.equal(formatCompactTokens(1200), '1.2k')
    assert.equal(formatCompactTokens(980), '980')
    assert.equal(formatCompactTokens(0), '0')
  })

  console.log('compact.test 全部通过')
}

main()
