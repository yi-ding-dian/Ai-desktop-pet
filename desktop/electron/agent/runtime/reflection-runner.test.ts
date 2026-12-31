/** 自动复盘执行器离线测试（注入假 Key/补全，不联网） */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ReflectionRunner } from './reflection-runner'
import { appendTrace, loadTrace } from '../trace/trace'
import { loadReflectionRecords, writeReflectionEnabled } from '../memory/reflection'
import { listMemories } from '../memory/memory'
import type { AgentTraceRecord } from '../types'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

function traceRecords(workspace: string): AgentTraceRecord[] {
  return [
    { type: 'task_start', at: 1, round: 1, task: '记住这个约定', workspace, model: 'deepseek-flash', mode: 'auto', systemPrompt: '' },
    { type: 'user_message', at: 2, round: 1, text: '记住：这个项目用 pnpm test 验证' },
    { type: 'follow_up', at: 3, round: 2, text: '以后都这样' },
    { type: 'task_summary', at: 4, round: 2, status: 'done', mode: 'auto', calls: 1, tools: {}, errors: 0, input: 1, output: 1, cacheRead: 0, durationMs: 3 }
  ]
}

async function main(): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), 'pet-refrun-user-'))
  const traceRoot = mkdtempSync(join(tmpdir(), 'pet-refrun-trace-'))
  // 工作区不能落在系统临时目录（会被判定为临时工作区跳过复盘），放在 out/tests 下
  const testsDir = resolve(process.cwd(), 'out', 'tests')
  mkdirSync(testsDir, { recursive: true })
  const workspace = mkdtempSync(join(testsDir, '.reflect-ws-'))
  try {
    const taskId = 'task-reflect-1'
    for (const rec of traceRecords(workspace)) appendTrace(traceRoot, taskId, rec)
    const traces: AgentTraceRecord[] = []
    const audits: Array<{ event: string; data: Record<string, unknown> }> = []
    let completeCalls = 0
    const runner = new ReflectionRunner({
      getUserDataDir: () => userData,
      traceRoot: () => traceRoot,
      appendTrace: (_id, rec) => traces.push(rec),
      audit: (event, data) => audits.push({ event, data }),
      fetchKey: async () => ({ key: 'test-key', baseUrl: '', model: 'deepseek-flash' }),
      complete: async () => {
        completeCalls += 1
        return {
          text: JSON.stringify({
            summary: '记住测试命令',
            memories: [
              { scope: 'project', type: 'project', name: 'test-cmd', description: '测试命令', content: '这个项目用 pnpm test 验证', confidence: 0.9 }
            ]
          }),
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
          durationMs: 123
        }
      }
    })
    await runner.run({ taskId, taskTitle: '记住这个约定', workspace, status: 'done', mode: 'auto', round: 2 })
    const records = loadReflectionRecords(userData)
    check('复盘记录保存成功', records.length === 1 && records[0]?.status === 'done', JSON.stringify(records))
    check('复盘费用单列', (records[0]?.usage?.cost ?? 0) > 0, JSON.stringify(records[0]?.usage))
    // 直接查项目目录（projectId 未知，遍历 projects 下唯一目录）
    const projRoot = join(userData, 'agent-memory', 'projects')
    const { readdirSync } = await import('node:fs')
    const dirs = existsSync(projRoot) ? readdirSync(projRoot) : []
    const saved = dirs.length === 1 ? listMemories(join(projRoot, dirs[0])) : []
    check('记忆候选写入 1 条', saved.length === 1 && saved[0]?.name === 'test-cmd', JSON.stringify(saved))
    check('记忆来源标记', saved[0]?.source === `reflection:${taskId}`, String(saved[0]?.source))
    check('追加 reflection 轨迹', traces.some((r) => r.type === 'reflection') && (loadTrace(traceRoot, taskId).some((r) => r.type === 'task_start')))
    check('审计 reflection 事件', audits.some((a) => a.event === 'reflection'))

    // 同 taskId 再次 run：不重复调用模型
    await runner.run({ taskId, taskTitle: '记住这个约定', workspace, status: 'done', mode: 'auto', round: 2 })
    check('同任务不再重复复盘', completeCalls === 1 && loadReflectionRecords(userData).length === 1, `calls=${completeCalls}`)

    // 关闭开关：跳过
    writeReflectionEnabled(userData, false)
    await runner.run({ taskId: 'task-reflect-disabled', taskTitle: 'x', workspace, status: 'done', mode: 'auto', round: 1 })
    check('关闭开关后跳过复盘且不调用模型', completeCalls === 1 && audits.some((a) => a.event === 'reflection-skip' && a.data.reason === 'disabled'))

    // 模型失败：记录 failed，之后不自动重试
    writeReflectionEnabled(userData, true)
    const failTask = 'task-reflect-fail'
    for (const rec of traceRecords(workspace)) appendTrace(traceRoot, failTask, rec)
    const failingRunner = new ReflectionRunner({
      getUserDataDir: () => userData,
      traceRoot: () => traceRoot,
      appendTrace: () => undefined,
      audit: () => undefined,
      fetchKey: async () => ({ key: 'k', baseUrl: '', model: 'deepseek-flash' }),
      complete: async () => {
        throw new Error('boom')
      }
    })
    await failingRunner.run({ taskId: failTask, taskTitle: 'x', workspace, status: 'done', mode: 'auto', round: 1 })
    const failRec = loadReflectionRecords(userData).find((r) => r.taskId === failTask)
    check('模型失败记录 failed 状态', failRec?.status === 'failed' && Boolean(failRec.error?.includes('boom')), JSON.stringify(failRec))
    await failingRunner.run({ taskId: failTask, taskTitle: 'x', workspace, status: 'done', mode: 'auto', round: 1 })
    check('失败后不自动重复复盘', loadReflectionRecords(userData).filter((r) => r.taskId === failTask).length === 1)
  } finally {
    rmSync(userData, { recursive: true, force: true })
    rmSync(traceRoot, { recursive: true, force: true })
    rmSync(workspace, { recursive: true, force: true })
  }

  console.log(`\n=== reflection-runner 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
  if (failures.length > 0) {
    failures.forEach((f) => console.error(`  ✗ ${f}`))
    process.exit(1)
  }
}

void main()
