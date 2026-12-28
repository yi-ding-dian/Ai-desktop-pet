/** 自动复盘离线测试：npm run test:reflection */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  applyReflectionMemories,
  buildReflectionDigest,
  checkReflectionTrigger,
  clearReflectionRecords,
  hasReflectedTask,
  isImplementationDetailMemory,
  REFLECTION_SYSTEM_PROMPT,
  loadReflectionRecords,
  parseReflectionOutput,
  readReflectionEnabled,
  reflectionTotals,
  saveReflectionRecord,
  writeReflectionEnabled
} from './reflection'
import { listMemories } from './memory'
import type { AgentReflectionRecord, AgentTraceRecord } from '../types'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

// 构造最小轨迹
function recs(overrides: Partial<{ followUp: boolean; error: boolean; reminder: boolean; tools: number; text: string }> = {}): AgentTraceRecord[] {
  const out: AgentTraceRecord[] = [
    { type: 'task_start', at: 1, round: 1, task: '修复长路径显示', workspace: '/home/u/proj', model: 'deepseek-flash', mode: 'auto', systemPrompt: '' },
    { type: 'user_message', at: 2, round: 1, text: overrides.text ?? '希望路径优先显示文件名' }
  ]
  if (overrides.followUp) out.push({ type: 'follow_up', at: 3, round: 2, text: '以后长路径都按这个规则显示' })
  const tools = overrides.tools ?? 1
  for (let i = 0; i < tools; i += 1) {
    out.push({ type: 'tool_call', at: 10 + i, round: 1, turn: i + 1, toolCallId: `c${i}`, name: i === 0 ? 'edit_file' : 'list_files', args: i === 0 ? { path: 'src/a.ts' } : { path: '.' } })
    out.push({
      type: 'tool_result',
      at: 11 + i,
      round: 1,
      turn: i + 1,
      toolCallId: `c${i}`,
      name: i === 0 ? 'edit_file' : 'list_files',
      isError: Boolean(overrides.error && i === 0),
      output: i === 0 ? '已修改' : 'A'.repeat(5000)
    })
  }
  if (overrides.reminder) out.push({ type: 'reminder', at: 20, round: 1, kind: 'verify-reminder', text: '记得验证' })
  out.push({
    type: 'task_summary',
    at: 30,
    round: 1,
    status: 'done',
    mode: 'auto',
    calls: 1,
    tools: {},
    errors: 0,
    input: 1,
    output: 1,
    cacheRead: 0,
    durationMs: 20
  })
  return out
}

// 1. 触发判断
check('临时工作区不复盘', checkReflectionTrigger(recs(), '/tmp/pet-test-ws').reflect === false)
check('简单任务不复盘', checkReflectionTrigger(recs({ text: '看一下这个目录' }), '/home/u/proj').reflect === false)
const triggerFollow = checkReflectionTrigger(recs({ followUp: true }), '/home/u/proj')
check('用户追问触发复盘', triggerFollow.reflect && /用户追问|纠正/.test(triggerFollow.trigger ?? ''), JSON.stringify(triggerFollow))
const triggerTools = checkReflectionTrigger(recs({ tools: 5 }), '/home/u/proj')
check('多步任务触发复盘', triggerTools.reflect && /多步任务/.test(triggerTools.trigger ?? ''), JSON.stringify(triggerTools))
const triggerError = checkReflectionTrigger(recs({ error: true }), '/home/u/proj')
check('失败调用触发复盘', triggerError.reflect && /失败/.test(triggerError.trigger ?? ''), JSON.stringify(triggerError))
const triggerRemind = checkReflectionTrigger(recs({ reminder: true }), '/home/u/proj')
check('绕路提醒触发复盘', triggerRemind.reflect && /提醒/.test(triggerRemind.trigger ?? ''), JSON.stringify(triggerRemind))

// 2. Digest：包含用户话/结论/行为摘要，不包含原始大输出
const digest = buildReflectionDigest(
  [
    ...recs({ followUp: true, error: true, reminder: true }),
    { type: 'llm_response', at: 25, round: 1, turn: 1, durationMs: 10, input: 1, output: 1, cacheRead: 0, text: '已完成：新增 tailPath 并验证通过' },
    { type: 'tool_call', at: 26, round: 1, turn: 2, toolCallId: 's1', name: 'search_text', args: { query: '没命中关键词' } },
    { type: 'tool_result', at: 27, round: 1, turn: 2, toolCallId: 's1', name: 'search_text', isError: false, output: '没有找到「没命中关键词」（扫描 20 个文件）' }
  ],
  { mode: 'auto', status: 'done' }
)
check('digest 含用户原话', digest.includes('希望路径优先显示文件名') && digest.includes('以后长路径都按这个规则显示'))
check('digest 含模型结论', digest.includes('已完成：新增 tailPath'))
check('digest 含修改文件/零命中/提醒', digest.includes('src/a.ts') && digest.includes('零命中 1 次') && digest.includes('verify-reminder'))
check('digest 不含原始大段工具输出', !digest.includes('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))
check('digest 长度受限', digest.length <= 6500, `${digest.length}`)

// 3. 解析模型输出
const parsed = parseReflectionOutput(
  '```json\n{"summary":"长路径显示偏好","memories":[{"scope":"user","type":"user","name":"path-pref","description":"长路径优先保留文件名","content":"长路径显示时优先保留文件名，完整路径放 title","confidence":0.9},{"scope":"project","type":"reference","name":"","content":"x","confidence":0.9}]}\n```'
)
check('解析 JSON 围栏与候选', parsed.summary === '长路径显示偏好' && parsed.memories.length === 1 && parsed.memories[0].name === 'path-pref')
let badThrown = false
try {
  parseReflectionOutput('不是 JSON')
} catch {
  badThrown = true
}
check('非法输出抛错', badThrown)

// 4. 写入记忆（去重/低置信度/不合法/来源标记）
const userData = mkdtempSync(join(tmpdir(), 'pet-reflect-user-'))
const workspace = mkdtempSync(join(tmpdir(), 'pet-reflect-ws-'))
try {
  const applied = applyReflectionMemories(userData, workspace, 'task-1', [
    { scope: 'user', type: 'user', name: 'path-pref', description: '偏好', content: '优先文件名', confidence: 0.9 },
    { scope: 'project', type: 'feedback', name: 'low-conf', description: 'x', content: 'x', confidence: 0.3 },
    { scope: 'project', type: 'reference', name: '../bad', description: 'x', content: 'x', confidence: 0.9 }
  ])
  check(
    '写入 1 条 / 跳过 2 条',
    applied.appliedCount === 1 && applied.skippedCount === 2 && applied.candidates[0].applied === true,
    JSON.stringify(applied)
  )
  const globalDir = join(userData, 'agent-memory', 'global')
  const entries = listMemories(globalDir)
  check('记忆写入带 source', entries.length === 1 && entries[0].source === 'reflection:task-1', JSON.stringify(entries))
  const fileText = readFileSync(join(globalDir, 'path-pref.md'), 'utf8')
  check('记忆文件 frontmatter 有 source', fileText.includes('source: reflection:task-1'))
  const second = applyReflectionMemories(userData, workspace, 'task-2', [
    { scope: 'user', type: 'user', name: 'path-pref', description: '偏好', content: '优先文件名', confidence: 0.9 }
  ])
  check('同名记忆跳过', second.appliedCount === 0 && Boolean(second.candidates[0]?.skipReason?.includes('已存在')))

  // 4.1 实现/修复细节过滤（2026-12-28）
  check(
    '实现细节识别：文件名/函数调用/修改修复措辞',
    isImplementationDetailMemory(
      '修复了 ignore 预填，修改 src/client/filesystem/use-ignore-flow.ts 的 ignoreFile()'
    ) &&
      isImplementationDetailMemory('新增调用方须给 IgnoreAsk 补 isDir 字段') &&
      isImplementationDetailMemory('把 menus/row.tsx 里的写法改为锚定')
  )
  check(
    '偏好/约定不误伤',
    !isImplementationDetailMemory('用户偏好：回复先说结论，再给依据') &&
      !isImplementationDetailMemory('提交信息按 新增：/修复：/优化：/重构：/清理：/构建： 前缀') &&
      !isImplementationDetailMemory('干活前先征得用户明确许可')
  )
  const detailApplied = applyReflectionMemories(userData, workspace, 'task-detail', [
    {
      scope: 'project',
      type: 'reference',
      name: 'ignore-anchoring',
      description: 'Git 忽略规则按 /rel 锚定',
      content: 'src/client/filesystem/use-ignore-flow.ts 的 ignoreFile() 改为按仓库根锚定',
      confidence: 0.9
    }
  ])
  check(
    '复盘跳过实现细节候选并给出原因',
    detailApplied.appliedCount === 0 &&
      detailApplied.skippedCount === 1 &&
      Boolean(detailApplied.candidates[0]?.skipReason?.includes('实现'))
  )
  check(
    '复盘提示词禁止记录实现/修复细节',
    REFLECTION_SYSTEM_PROMPT.includes('不要保存 bug 修复或功能实现的细节') &&
      REFLECTION_SYSTEM_PROMPT.includes('≤2~3 句')
  )

  // 5. 记录存储 / 开关 / 去重 / 汇总
  check('默认开启复盘', readReflectionEnabled(userData) === true)
  writeReflectionEnabled(userData, false)
  check('可关闭复盘', readReflectionEnabled(userData) === false)
  const record: AgentReflectionRecord = {
    taskId: 'task-1',
    taskTitle: '任务1',
    workspace,
    at: 100,
    trigger: '用户追问',
    status: 'done',
    usage: { input: 100, output: 20, cacheRead: 50, cost: 0.01 }
  }
  saveReflectionRecord(userData, record)
  check('记录保存并可按 taskId 去重', loadReflectionRecords(userData).length === 1 && hasReflectedTask(userData, 'task-1') && !hasReflectedTask(userData, 'task-2'))
  saveReflectionRecord(userData, { ...record, summary: '更新' })
  const loaded = loadReflectionRecords(userData)
  check('同 taskId 覆盖不重复', loaded.length === 1 && loaded[0]?.summary === '更新')
  const totals = reflectionTotals(loaded)
  check('费用汇总', totals.count === 1 && totals.input === 100 && totals.output === 20 && totals.cacheRead === 50 && totals.cost === 0.01)
  clearReflectionRecords(userData)
  check('清空复盘历史后不再视为已复盘', loadReflectionRecords(userData).length === 0 && !hasReflectedTask(userData, 'task-1'))
  writeFileSync(join(userData, '.dummy'), 'x')
  mkdirSync(join(userData, 'agent-learning'), { recursive: true })
} finally {
  rmSync(userData, { recursive: true, force: true })
  rmSync(workspace, { recursive: true, force: true })
}

console.log(`\n=== reflection 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
