/** 任务步骤流分段/折叠摘要离线自测：npm run test:work-task-flow */
import assert from 'node:assert/strict'
import type { AgentStep } from '../../../../electron/ipc/channels'
import {
  buildFlowSegments,
  isFoldableStep,
  lastTurnOf,
  summarizeFlowGroup
} from './flow-segments'

function step(partial: Partial<AgentStep> & { id: string; kind: AgentStep['kind'] }): AgentStep {
  return {
    title: '',
    status: 'done',
    startedAt: 1,
    ...partial
  } as AgentStep
}

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

const flow: AgentStep[] = [
  step({ id: 'thinking-1', kind: 'thinking', turn: 1 }),
  step({ id: 'tool-1', kind: 'tool', turn: 1, command: 'ls', title: '执行命令' }),
  step({ id: 'text-1', kind: 'text', turn: 1, detail: '阶段回复' }),
  step({ id: 'thinking-2', kind: 'thinking', turn: 2 }),
  step({ id: 'tool-2', kind: 'tool', turn: 2, title: '修改文件 a.ts' }),
  step({ id: 'stats-2', kind: 'stats', turn: 2 })
]

check('lastTurnOf：取最后一个带 turn 的步骤', () => {
  assert.equal(lastTurnOf(flow), 2)
  assert.equal(lastTurnOf([step({ id: 'x', kind: 'notice' })]), null)
})

check('常显步骤（pinned）：精简模式下也不折叠', () => {
  const notice = step({ id: 'notice-pinned', kind: 'notice', pinned: true })
  assert.equal(isFoldableStep(notice, false, null), false)
  const segments = buildFlowSegments([notice, ...flow], { detail: false, active: false, activeTurn: null })
  const first = segments[0]
  assert.equal(first.type, 'step')
  assert.equal(first.type === 'step' && first.step.id, 'notice-pinned')
  // 兼容旧数据：旧压缩提示无 pinned，按标题「上下文已压缩 / 上文已压缩」也常显
  assert.equal(
    isFoldableStep(step({ id: 'notice-legacy', kind: 'notice', title: '上文已压缩，进入第 2 段' }), false, null),
    false
  )
  assert.equal(
    isFoldableStep(
      step({ id: 'notice-new', kind: 'notice', title: '上下文已压缩，已开始新一轮对话' }),
      false,
      null
    ),
    false
  )
  // 未标 pinned 的普通 notice 仍可折叠
  assert.equal(isFoldableStep(step({ id: 'notice-old', kind: 'notice' }), false, null), true)
})

check('isFoldableStep：关键步骤与运行中步骤不折叠', () => {
  assert.equal(isFoldableStep(flow[2], false, null), false) // text 永不折叠
  assert.equal(isFoldableStep(step({ id: 'r', kind: 'round' }), false, null), false)
  assert.equal(
    isFoldableStep(step({ id: 't', kind: 'tool', status: 'running', turn: 9 }), true, 9),
    false
  )
})

check('精简+运行中：只展开当前轮（turn=2），之前的过程折叠', () => {
  const segments = buildFlowSegments(flow, { detail: false, active: true, activeTurn: 2 })
  assert.deepEqual(
    segments.map((seg) => (seg.type === 'group' ? `group(${seg.steps.length})` : seg.step.id)),
    ['group(2)', 'text-1', 'thinking-2', 'tool-2', 'stats-2']
  )
})

check('精简+完成态：所有过程步骤折叠（text 保留单独显示）', () => {
  const segments = buildFlowSegments(flow, { detail: false, active: false, activeTurn: null })
  assert.deepEqual(
    segments.map((seg) => (seg.type === 'group' ? `group(${seg.steps.length})` : seg.step.id)),
    ['group(2)', 'text-1', 'group(2)', 'stats-2']
  )
})

check('带 diff 的编辑/写入步骤始终单独显示（不折叠，2026-12-26）', () => {
  const editStep = step({
    id: 'edit-1',
    kind: 'tool',
    turn: 2,
    title: '修改文件 src/a.ts',
    diff: { path: 'src/a.ts', lines: [{ kind: 'add', text: 'const a = 1' }], added: 1, deleted: 0 }
  })
  assert.equal(isFoldableStep(editStep, false, null), false)
  assert.equal(isFoldableStep(editStep, true, 9), false)
  const withEdit = [...flow.slice(0, 5), editStep, flow[5]]
  const segments = buildFlowSegments(withEdit, { detail: false, active: false, activeTurn: null })
  assert.deepEqual(
    segments.map((seg) => (seg.type === 'group' ? `group(${seg.steps.length})` : seg.step.id)),
    ['group(2)', 'text-1', 'group(2)', 'edit-1', 'stats-2']
  )
})

check('完整模式（detail=true）：不产生折叠组', () => {
  const segments = buildFlowSegments(flow, { detail: true, active: false, activeTurn: null })
  assert.equal(segments.length, flow.length)
  assert.ok(segments.every((seg) => seg.type === 'step'))
})

check('分组 key 取组内第一个步骤 id（追加步骤时稳定）', () => {
  const segments = buildFlowSegments(flow, { detail: false, active: false, activeTurn: null })
  assert.equal(segments[0].type === 'group' && segments[0].key, 'group-thinking-1')
})

check('摘要文案：按工具类型 + 思考/统计计数', () => {
  const summary = summarizeFlowGroup([
    step({ id: 'a', kind: 'thinking' }),
    step({ id: 'b', kind: 'tool', command: 'npm test', title: '执行命令' }),
    step({ id: 'c', kind: 'tool', title: '修改文件 src/a.ts' }),
    step({ id: 'd', kind: 'tool', title: '读取文件 a.ts' }),
    step({ id: 'e', kind: 'tool', title: '联网搜索「x」' }),
    step({ id: 'f', kind: 'notice' })
  ])
  assert.match(summary, /已折叠 6 步/)
  assert.match(summary, /命令 1 · 编辑 1 · 读取 1 · 其他工具 1 · 思考 1 · 提示 1/)
})

console.log('flow-segments.test 全部通过')
