/**
 * 任务模式上下文压缩离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-compact
 *
 * 覆盖：轻清理（保留最近工具结果/幂等/不动原数组）、整段压缩重组（摘要 + 最近若干轮 /
 * 0 轮 / 切轮跳过提醒与旧摘要）、阈值判断（自动 95% / 手动下限）、保留轮数规范化、
 * 摘要提示词选择、字符估算与展示。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
  buildCompactedMessages,
  CLEARED_TOOL_RESULT_TEXT,
  COMPACT_BRIEF_SYSTEM_PROMPT,
  COMPACT_KEEP_TURN_OPTIONS,
  COMPACT_MIN_CONTEXT_TOKENS,
  COMPACT_SUMMARY_PREFIX,
  COMPACT_SUMMARY_SUFFIX,
  COMPACT_SYSTEM_PROMPT,
  compactSystemPrompt,
  compactTooShortReason,
  estimateMessagesTokens,
  formatCompactTokens,
  INJECTED_NOTICE_PREFIX,
  isCompactSummaryMessage,
  isInjectedUserMessage,
  microcompactMessages,
  minCompactContextTokens,
  normalizeCompactKeepTurns,
  shouldAutoCompact,
  stripLeadingSystem
} from './compact'
import { roundBaseOf, uiRoundOf } from './session'
import {
  deleteSegments,
  loadSegments,
  pruneSegments,
  saveSegments
} from '../conversation/segments'
import {
  archiveTranscript,
  pruneTranscripts,
  saveTranscript
} from '../conversation/transcript'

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

  check('阈值判断：默认 95%', () => {
    assert.equal(shouldAutoCompact(950, 1000), true)
    assert.equal(shouldAutoCompact(949, 1000), false)
    assert.equal(shouldAutoCompact(0, 1000), false)
    assert.equal(shouldAutoCompact(500, 0), false)
    assert.equal(shouldAutoCompact(undefined, 1000), false)
    assert.equal(shouldAutoCompact(500, 1000, 0.5), true)
  })

  check('整段压缩：保留 0 轮 = 全部进摘要，不保留原文', () => {
    const messages = [
      system('sys'),
      user('第一问'),
      assistant('答1'),
      user('第二问'),
      assistant('答2')
    ]
    const built = buildCompactedMessages(messages, '摘要', { maxRecentTurns: 0 })
    assert.equal(built.keptTurns, 0)
    assert.equal(built.keptRecent, 0)
    assert.equal(built.dropped, 4)
    assert.equal(built.messages.length, 2)
    assert.equal((built.messages[0] as unknown as { role: string }).role, 'system')
    const summaryMsg = built.messages[1] as unknown as { role: string; content: string }
    assert.equal(summaryMsg.role, 'user')
    assert.equal(summaryMsg.content, `${COMPACT_SUMMARY_PREFIX}摘要${COMPACT_SUMMARY_SUFFIX}`)
  })

  check('整段压缩：切轮跳过系统提醒消息（与界面轮次一致）', () => {
    const messages = [
      user('第一问'),
      assistant('答1'),
      user(`${INJECTED_NOTICE_PREFIX}提醒A`),
      assistant('答1b'),
      user('第二问'),
      assistant('答2'),
      user(`${INJECTED_NOTICE_PREFIX}提醒B`)
    ]
    const built = buildCompactedMessages(messages, '摘要', { maxRecentTurns: 1 })
    // 最后一轮 = 「第二问」起（含后面的提醒）；前 4 条进摘要
    assert.equal(built.keptTurns, 1)
    assert.equal(built.keptRecent, 3)
    assert.equal(built.dropped, 4)
    assert.equal(
      (built.messages[1] as unknown as { content: string }).content,
      '第二问'
    )
    assert.equal(
      (built.messages[3] as unknown as { role: string; content: string }).content,
      `${INJECTED_NOTICE_PREFIX}提醒B`
    )
  })

  check('整段压缩：上一次压缩摘要消息不算用户轮次', () => {
    const oldSummary = {
      role: 'user',
      content: `${COMPACT_SUMMARY_PREFIX}旧摘要${COMPACT_SUMMARY_SUFFIX}`,
      timestamp: 0
    } as unknown as AgentMessage
    const messages = [
      system('sys'),
      oldSummary,
      user('问1'),
      assistant('答1'),
      user('问2'),
      assistant('答2')
    ]
    const built = buildCompactedMessages(messages, '新摘要', { maxRecentTurns: 5 })
    assert.equal(built.keptTurns, 2)
    assert.equal(built.keptRecent, 4)
    assert.equal(built.dropped, 1)
    assert.equal((built.messages[2] as unknown as { content: string }).content, '问1')
  })

  check('整段压缩：再次压缩只保留上次压缩之后的新轮次原文', () => {
    const summaryMsg = {
      role: 'user',
      content: `${COMPACT_SUMMARY_PREFIX}旧摘要${COMPACT_SUMMARY_SUFFIX}`,
      timestamp: 0
    } as unknown as AgentMessage
    const messages = [
      system('sys'),
      summaryMsg,
      // 上次压缩保留的旧段原文（2 轮，skip 掉、进新摘要）
      user('旧段第9轮'),
      assistant('旧答9'),
      user('旧段第10轮'),
      assistant('旧答10'),
      // 上次压缩后新增的新段（2 轮，可保留）
      user('新段第1轮'),
      assistant('新答1'),
      user('新段第2轮'),
      assistant('新答2')
    ]
    const built = buildCompactedMessages(messages, '新摘要', {
      maxRecentTurns: 5,
      skipAfterSummaryTurns: 2
    })
    assert.equal(built.keptTurns, 2)
    assert.equal(built.keptRecent, 4)
    assert.equal(built.dropped, 5)
    assert.equal((built.messages[0] as unknown as { role: string }).role, 'system')
    assert.equal(
      (built.messages[1] as unknown as { content: string }).content,
      `${COMPACT_SUMMARY_PREFIX}新摘要${COMPACT_SUMMARY_SUFFIX}`
    )
    assert.equal((built.messages[2] as unknown as { content: string }).content, '新段第1轮')
    assert.equal((built.messages[4] as unknown as { content: string }).content, '新段第2轮')
  })

  check('整段压缩：上次压缩后没有新轮次时全部进摘要（不保留原文）', () => {
    const summaryMsg = {
      role: 'user',
      content: `${COMPACT_SUMMARY_PREFIX}旧摘要${COMPACT_SUMMARY_SUFFIX}`,
      timestamp: 0
    } as unknown as AgentMessage
    const messages = [
      summaryMsg,
      user('旧段保留1'),
      assistant('a1'),
      user('旧段保留2'),
      assistant('a2')
    ]
    const built = buildCompactedMessages(messages, '新摘要', {
      maxRecentTurns: 2,
      skipAfterSummaryTurns: 2
    })
    assert.equal(built.keptTurns, 0)
    assert.equal(built.keptRecent, 0)
    assert.equal(built.dropped, 5)
    assert.equal(built.messages.length, 1)
    assert.equal(isCompactSummaryMessage(summaryMsg), true)
    assert.equal(isCompactSummaryMessage(user('普通')), false)

    // 摘要后真实 user 数不足 skip：同样不保留任何原文
    const short = buildCompactedMessages(
      [summaryMsg, user('只有一轮旧保留')],
      '新摘要',
      { maxRecentTurns: 5, skipAfterSummaryTurns: 2 }
    )
    assert.equal(short.keptTurns, 0)
    assert.equal(short.keptRecent, 0)
  })

  check('注入 user 消息识别', () => {
    assert.equal(isInjectedUserMessage(user('普通用户消息')), false)
    assert.equal(isInjectedUserMessage(user(`${INJECTED_NOTICE_PREFIX}提醒`)), true)
    assert.equal(isInjectedUserMessage(user(`${COMPACT_SUMMARY_PREFIX}旧摘要`)), true)
    assert.equal(
      isInjectedUserMessage({
        role: 'user',
        content: [{ type: 'text', text: `${INJECTED_NOTICE_PREFIX}数组提醒` }],
        timestamp: 0
      } as unknown as AgentMessage),
      true
    )
    assert.equal(isInjectedUserMessage(assistant('（系统提醒）不是 user')), false)
  })

  check('保留轮数规范化：默认 2、夹在 0~5', () => {
    assert.equal(normalizeCompactKeepTurns(undefined), 2)
    assert.equal(normalizeCompactKeepTurns('3'), 2)
    assert.equal(normalizeCompactKeepTurns(0), 0)
    assert.equal(normalizeCompactKeepTurns(3), 3)
    assert.equal(normalizeCompactKeepTurns(5), 5)
    assert.equal(normalizeCompactKeepTurns(99), 5)
    assert.equal(normalizeCompactKeepTurns(-1), 0)
    assert.equal(normalizeCompactKeepTurns(2.7), 2)
    assert.deepEqual([...COMPACT_KEEP_TURN_OPTIONS], [0, 1, 2, 3, 5])
  })

  check('手动压缩阈值：max(20k, 窗口×5%)', () => {
    assert.equal(COMPACT_MIN_CONTEXT_TOKENS, 20_000)
    assert.equal(minCompactContextTokens(1_000_000), 50_000)
    assert.equal(minCompactContextTokens(500_000), 25_000)
    assert.equal(minCompactContextTokens(200_000), 20_000)
    assert.equal(minCompactContextTokens(undefined), 20_000)
    assert.equal(minCompactContextTokens(0), 20_000)

    assert.notEqual(compactTooShortReason(49_999, 1_000_000), null)
    assert.equal(compactTooShortReason(50_000, 1_000_000), null)
    assert.notEqual(compactTooShortReason(19_999, 200_000), null)
    assert.equal(compactTooShortReason(20_000, 200_000), null)
    assert.notEqual(compactTooShortReason(undefined, 1_000_000), null)
    assert.notEqual(compactTooShortReason(0, 1_000_000), null)
  })

  check('摘要提示词：结构化 / 简要', () => {
    assert.equal(compactSystemPrompt('structured'), COMPACT_SYSTEM_PROMPT)
    assert.equal(compactSystemPrompt('brief'), COMPACT_BRIEF_SYSTEM_PROMPT)
    assert.notEqual(COMPACT_BRIEF_SYSTEM_PROMPT, COMPACT_SYSTEM_PROMPT)
    for (const key of ['目标', '进展', '文件', '待办下一步']) {
      assert.ok(COMPACT_BRIEF_SYSTEM_PROMPT.includes(key), `缺少 ${key}`)
    }
    assert.ok(!COMPACT_BRIEF_SYSTEM_PROMPT.includes('关键技术概念'))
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

  check('压缩分段轮次：段 1 有首轮任务（起点 1），段≥2 第 1 个追问=第 1 轮（起点 0）', () => {
    assert.equal(roundBaseOf({ segmentIndex: 1 }), 1)
    assert.equal(roundBaseOf({}), 1)
    assert.equal(roundBaseOf({ segmentIndex: 2 }), 0)
    const seg1 = { round: 2, state: { segmentIndex: 1 } } as unknown as Parameters<typeof uiRoundOf>[0]
    const seg2 = { round: 2, state: { segmentIndex: 2 } } as unknown as Parameters<typeof uiRoundOf>[0]
    assert.equal(uiRoundOf(seg1), 3)
    assert.equal(uiRoundOf(seg2), 2)
  })

  check('压缩段存储：保存/读取/清理与旧段 transcript 归档', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pet-seg-test-'))
    try {
      const seg = {
        index: 1,
        startedAt: 1,
        endedAt: 2,
        usage: { calls: 1, input: 10, output: 5, cacheRead: 0, cost: 0.01 },
        roundCount: 3,
        keptTurns: 2,
        steps: [],
        todos: []
      }
      saveSegments('t1', dir, [seg])
      assert.equal(loadSegments('t1', dir).length, 1)
      assert.equal(loadSegments('t1', dir)[0].roundCount, 3)
      saveSegments('t2', dir, [])
      pruneSegments(['t1'], dir)
      assert.equal(existsSync(join(dir, 't1.json')), true)
      assert.equal(existsSync(join(dir, 't2.json')), false)
      deleteSegments('t1', dir)
      assert.equal(loadSegments('t1', dir).length, 0)

      // transcript 归档（压缩前上下文另存旧段文件；清理按所属任务保留/删除）
      const tdir = join(dir, 'transcripts')
      saveTranscript(
        'task1',
        [{ role: 'user', content: '旧上下文', timestamp: 1 } as unknown as AgentMessage],
        '',
        tdir
      )
      assert.equal(archiveTranscript('task1', 1, tdir), true)
      assert.ok(existsSync(join(tdir, 'task1.seg1.json')))
      saveTranscript(
        'task1',
        [{ role: 'user', content: '新段上下文', timestamp: 2 } as unknown as AgentMessage],
        '',
        tdir
      )
      pruneTranscripts(['task1'], tdir)
      assert.ok(existsSync(join(tdir, 'task1.seg1.json')))
      pruneTranscripts([], tdir)
      assert.equal(readdirSync(tdir).some((name) => name.includes('task1')), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  console.log('compact.test 全部通过')
}

main()
