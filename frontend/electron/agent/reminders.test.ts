/** 防绕路提醒状态机离线自测：npm run test:reminders */
import { PathReminderTracker } from './reminders'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

function result(
  tr: PathReminderTracker,
  id: string,
  name: string,
  args: unknown,
  output: string
): string[] {
  tr.onRecord({ type: 'tool_call', toolCallId: id, name, args })
  return tr.onRecord({ type: 'tool_result', toolCallId: id, name, output }).map((e) => e.kind)
}

// 1. 连续两次零命中搜索
{
  const tr = new PathReminderTracker()
  const a = result(tr, 'c1', 'search_text', { query: 'foo' }, '没有找到「foo」（扫描 20 个文件）')
  const b = result(tr, 'c2', 'search_text', { query: 'bar' }, '没有找到「bar」（扫描 20 个文件）')
  const c = result(tr, 'c3', 'search_text', { query: 'baz' }, 'x.ts:1: 命中')
  check('首次零命中不提醒', a.length === 0)
  check('连续两次零命中提醒 search-empty', b.includes('search-empty'), JSON.stringify(b))
  check('命中后不重复提醒', c.length === 0)
  // 再来一轮也不重复（每类一次）
  result(tr, 'c4', 'search_text', { query: 'x' }, '没有找到')
  const d = result(tr, 'c5', 'search_text', { query: 'y' }, '没有找到')
  check('同任务 search-empty 只提醒一次', d.length === 0)
}

// 2. MCP 浏览器点击 8 次
{
  const tr = new PathReminderTracker()
  let hits: string[] = []
  for (let i = 0; i < 10; i += 1) {
    const evs = tr.onRecord({ type: 'tool_call', toolCallId: `m${i}`, name: 'mcp__playwright__browser_click', args: { element: 'x' } })
    tr.onRecord({ type: 'tool_result', toolCallId: `m${i}`, name: 'mcp__playwright__browser_click', output: 'ok' })
    hits = hits.concat(evs.map((e) => e.kind))
  }
  check('MCP 点击第 8 次左右触发 mcp-clicks', hits.includes('mcp-clicks'), JSON.stringify(hits))
}

// 3. 同命令重复 3 次 + 验证命令重置编辑计数
{
  const tr = new PathReminderTracker()
  const cmd = 'npm run build'
  const r1 = result(tr, 'b1', 'bash', { command: cmd }, 'ok')
  const r2 = result(tr, 'b2', 'bash', { command: cmd }, 'ok')
  const r3 = result(tr, 'b3', 'bash', { command: cmd }, 'ok')
  const r4 = result(tr, 'b4', 'bash', { command: cmd }, 'ok')
  check('同命令第 3 次提醒', r1.length === 0 && r2.length === 0 && r3.includes(`repeat-command:${cmd}`) && r4.length === 0, JSON.stringify([r1, r2, r3, r4]))
  const other = result(tr, 'b5', 'bash', { command: 'git status' }, 'ok')
  check('不同命令不误报', other.length === 0)
}

// 4. read_file 同范围重复
{
  const tr = new PathReminderTracker()
  const r1 = result(tr, 'r1', 'read_file', { path: 'a.ts', offset: 1, limit: 100 }, '内容')
  const r2 = result(tr, 'r2', 'read_file', { path: 'a.ts', offset: 1, limit: 100 }, '内容')
  const r3 = result(tr, 'r3', 'read_file', { path: 'a.ts', offset: 101, limit: 100 }, '内容')
  check('同范围读第二次提醒', r1.length === 0 && r2.some((k) => k.startsWith('repeat-read:a.ts')), JSON.stringify([r1, r2]))
  check('不同范围不提醒', r3.length === 0)
}

// 5. 编辑后验证提醒（每任务一次）
{
  const tr = new PathReminderTracker()
  const e1 = result(tr, 'e1', 'edit_file', { path: 'a.ts' }, '已修改')
  const e2 = result(tr, 'e2', 'edit_file', { path: 'a.ts' }, '已修改')
  check('首次编辑提醒验证', e1.includes('verify-reminder') && !e2.includes('verify-reminder'), JSON.stringify([e1, e2]))
}

// 6. 工具调用总量 60 次预算提醒
{
  const tr = new PathReminderTracker()
  let hit: string[] = []
  for (let i = 0; i < 62; i += 1) {
    hit = tr.onRecord({ type: 'tool_call', toolCallId: `t${i}`, name: 'list_files', args: {} }).map((e) => e.kind)
    if (hit.includes('budget')) break
  }
  check('工具调用达到 60 次提醒 budget', hit.includes('budget'))
}

// 7. 提醒总量上限
{
  const tr = new PathReminderTracker()
  let total = 0
  for (let i = 0; i < 10; i += 1) total += result(tr, `b${i}`, 'bash', { command: `echo ${i}` }, 'ok').length // reset zeroSearch but different cmds
  for (let i = 0; i < 10; i += 1) {
    for (let j = 0; j < 3; j += 1) total += result(tr, `c${i}-${j}`, 'bash', { command: 'same' }, 'ok').length
  }
  // 制造多个触发源
  for (let i = 0; i < 5; i += 1) {
    result(tr, `s${i}a`, 'search_text', { query: 'x' }, '没有找到')
    total += result(tr, `s${i}b`, 'search_text', { query: 'y' }, '没有找到').length
    result(tr, `rd${i}a`, 'read_file', { path: `f${i}.ts`, offset: 1 }, 'x')
    total += result(tr, `rd${i}b`, 'read_file', { path: `f${i}.ts`, offset: 1 }, 'x').length
  }
  check('提醒总量不超过 6 条', total <= PathReminderTracker.MAX_REMINDERS, `total=${total}`)
}

console.log(`\n=== reminders 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
