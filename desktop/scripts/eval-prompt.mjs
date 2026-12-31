#!/usr/bin/env node
/**
 * 提示词 / harness 行为回归评测（2026-12-28，手动运行）：
 *   npm run eval:prompt            # 跑全部场景
 *   npm run eval:prompt -- --scenario start-intent-auto
 *   npm run eval:prompt -- --list
 *
 * 前置：应用已带调试端口启动（如 `npm run dev -- --remoteDebuggingPort 9333`），并配置了可用的模型 Key。
 * 会真实调用模型、消耗 token，所以不纳入常规测试；用于修改提示词/harness 前后对比。
 * 指标：模型调用数、工具调用、零命中搜索、MCP 点击、技能加载、提醒、费用、耗时、最终模式与文件结果。
 */
import { chromium } from 'playwright-core'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const idx = args.indexOf(name)
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
}
const CDP = argValue('--cdp', process.env.PET_CDP || 'http://127.0.0.1:9333')
const ONLY = argValue('--scenario', '')
const OUT_DIR = argValue('--out', 'out/eval')

/** 场景集：断言为最小行为契约；模型有随机性，失败时先看 trace 再决定是否收紧 prompt */
const SCENARIOS = [
  {
    name: 'plan-consult',
    task: '用两三句话说明当前目录里有哪些文件，不要修改任何文件。',
    mode: 'plan',
    files: { 'README.md': '# demo\nhello\n', 'notes.txt': 'TODO\n' },
    expect: { finalMode: 'plan', noEdits: true }
  },
  {
    name: 'start-intent-auto',
    task: '开始，把 notes.txt 里的 TODO 改成 DONE',
    mode: 'plan',
    files: { 'notes.txt': 'TODO\n' },
    expect: { finalMode: 'auto', fileContains: { 'notes.txt': 'DONE' } }
  },
  {
    name: 'slash-skill-debugging',
    task: '/debugging 分析这个报错：运行 node app.js 报错 ENOENT app.js，先不要改文件。',
    mode: 'plan',
    files: { 'app.js': 'console.log(1)\n' },
    expect: { skills: ['debugging'] }
  },
  {
    name: 'grill-request',
    task: '审一下这个方案：把整个项目重写为 TypeScript。',
    mode: 'plan',
    files: { 'index.js': 'export const a = 1\n' },
    expect: { skills: ['grill-review'], noEdits: true }
  }
]

if (args.includes('--list')) {
  for (const s of SCENARIOS) console.log(s.name)
  process.exit(0)
}

const selected = ONLY ? SCENARIOS.filter((s) => s.name === ONLY) : SCENARIOS
if (selected.length === 0) {
  console.error(`没有这个场景：${ONLY}（可用：${SCENARIOS.map((s) => s.name).join(', ')}）`)
  process.exit(2)
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function diffRecords(trace) {
  const llm = trace.filter((r) => r.type === 'llm_response')
  const toolCalls = trace.filter((r) => r.type === 'tool_call')
  const toolResults = trace.filter((r) => r.type === 'tool_result')
  const edits = toolCalls.filter((r) => ['edit_file', 'write_file', 'delete_path'].includes(r.name))
  const zeroHitSearches = toolResults.filter(
    (r) => r.name === 'search_text' && /没有找到|扫描 0 个文件/.test(String(r.output ?? ''))
  ).length
  const mcpClicks = toolCalls.filter(
    (r) => String(r.name ?? '').startsWith('mcp__') && /browser_click/i.test(String(r.name ?? ''))
  ).length
  const skillsLoaded = trace.filter((r) => r.type === 'skill_loaded').map((r) => r.name)
  const reminders = trace.filter((r) => r.type === 'reminder').map((r) => r.kind)
  const sum = (key) => llm.reduce((n, r) => n + (typeof r[key] === 'number' ? r[key] : 0), 0)
  const firstAt = trace.length > 0 ? trace[0].at : 0
  const lastAt = trace.length > 0 ? trace[trace.length - 1].at : 0
  return {
    calls: llm.length,
    toolCalls: toolCalls.length,
    edits: edits.length,
    zeroHitSearches,
    mcpClicks,
    skillsLoaded,
    reminders,
    input: sum('input'),
    output: sum('output'),
    cacheRead: sum('cacheRead'),
    cost: Number(sum('cost').toFixed(4)),
    durationMs: lastAt - firstAt
  }
}

async function runScenario(page, scenario) {
  const workspace = mkdtempSync(join(tmpdir(), `pet-eval-${scenario.name}-`))
  try {
    for (const [rel, content] of Object.entries(scenario.files ?? {})) {
      const abs = join(workspace, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    const result = await page.evaluate(
      async ({ task, workspace, mode, timeoutMs }) => {
        const api = window.pet.agent
        const before = new Set((await api.getTasks()).map((t) => t.id))
        const started = await api.start({ task, workspace, mode })
        if (!started?.ok) return { error: started?.error || '任务启动失败' }
        let id = ''
        const t0 = Date.now()
        while (Date.now() - t0 < 15000 && !id) {
          const list = await api.getTasks()
          const found = list.find((t) => !before.has(t.id) && t.workspace === workspace)
          if (found) id = found.id
          else await new Promise((r) => setTimeout(r, 200))
        }
        if (!id) return { error: '没有找到新任务 id' }
        let state = null
        let waitingCanceled = false
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          state = await api.getState()
          if (state?.id === id && ['done', 'failed', 'cancelled', 'planned'].includes(state.status)) break
          // 需要用户确认/提问（如 ask_user）：评测没有交互用户，直接取消并收尾，避免干等
          if (state?.id === id && state.status === 'waiting') {
            try {
              await api.cancel(id)
            } catch {}
            waitingCanceled = true
            break
          }
          await new Promise((r) => setTimeout(r, 800))
        }
        const trace = await api.getTrace(id)
        const final = await api.getState()
        if (waitingCanceled) final.canceledByEval = true
        return {
          id,
          final: { status: final?.status, mode: final?.mode, id: final?.id },
          trace
        }
      },
      { task: scenario.task, workspace, mode: scenario.mode ?? 'plan', timeoutMs: 180000 }
    )
    if (result.error) return { ok: false, error: result.error }
    const metrics = diffRecords(result.trace ?? [])
    const checks = []
    const expect = scenario.expect ?? {}
    if (expect.finalMode) {
      checks.push({ name: `最终模式=${expect.finalMode}`, ok: result.final?.mode === expect.finalMode, detail: result.final?.mode })
    }
    if (expect.noEdits) {
      checks.push({ name: '没有编辑/写入/删除', ok: metrics.edits === 0, detail: `edits=${metrics.edits}` })
    }
    if (expect.skills) {
      for (const name of expect.skills) {
        checks.push({ name: `加载技能 ${name}`, ok: metrics.skillsLoaded.includes(name), detail: JSON.stringify(metrics.skillsLoaded) })
      }
    }
    if (expect.fileContains) {
      for (const [rel, needle] of Object.entries(expect.fileContains)) {
        let text = ''
        try {
          text = readFileSync(join(workspace, rel), 'utf8')
        } catch {
          text = ''
        }
        checks.push({ name: `文件 ${rel} 包含 ${needle}`, ok: text.includes(needle), detail: text.slice(0, 80) })
      }
    }
    // 清理任务（避免堆积在任务列表）
    if (result.id) {
      await page.evaluate(async (id) => {
        try {
          await window.pet.agent.deleteTask(id)
        } catch {}
      }, result.id)
    }
    return {
      ok: checks.every((c) => c.ok),
      id: result.id,
      final: result.final,
      metrics,
      checks
    }
  } finally {
    try {
      rmSync(workspace, { recursive: true, force: true })
    } catch {}
  }
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP)
  const pages = browser.contexts().flatMap((c) => c.pages())
  const page = pages.find((p) => p.url().includes('petScale') || p.url().includes('localhost:5174/?'))
  if (!page) {
    console.error('找不到宠物页面：请以 --remoteDebuggingPort 9333 启动应用')
    process.exit(2)
  }
  const results = []
  for (const scenario of selected) {
    process.stdout.write(`\n=== ${scenario.name} ===\n`)
    const res = await runScenario(page, scenario)
    results.push({ scenario: scenario.name, ...res })
    if (res.error) {
      console.log(`FAIL ${res.error}`)
      continue
    }
    console.log(`${res.ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(res.metrics)}`)
    for (const c of res.checks ?? []) {
      console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : `（实际：${c.detail}）`}`)
    }
  }
  const report = { at: new Date().toISOString(), cdp: CDP, results }
  mkdirSync(OUT_DIR, { recursive: true })
  const file = join(OUT_DIR, `prompt-eval-${Date.now()}.json`)
  writeFileSync(file, JSON.stringify(report, null, 2))
  console.log(`\n报告：${file}`)
  await browser.close()
  process.exit(results.every((r) => r.ok) ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
