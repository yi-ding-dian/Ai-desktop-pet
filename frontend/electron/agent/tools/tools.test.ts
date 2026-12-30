/**
 * 任务工具离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent
 *
 * 覆盖：工具清单、读/写/改/搜/列/待办的行为与上限、bash 环境清洗、
 * 危险命令识别、确认卡内容。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { createTools, describeToolCall, runCommand } from '.'
import { classifyBashCommand } from './danger'
import { READ_MAX_OUTPUT_TOKENS, SEARCH_MAX_OUTPUT_CHARS, approxTokensOf } from './common'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-tools-')))
fs.mkdirSync(path.join(root, 'src'))
fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'line1\nline2\nline3\n')
fs.writeFileSync(path.join(root, 'notes.md'), '# 标题\n登录模块 TODO\n')

const todos: Array<{ text: string; status: string }> = []
const tools = createTools({ workspace: root, onTodo: (items) => todos.push(...items) })
const byName = new Map<string, AgentTool>(tools.map((tool) => [tool.name, tool]))

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok - ${name}`))
    .catch((err) => {
      console.error(`FAIL - ${name}`)
      throw err
    })
}

async function run(toolName: string, params: unknown): Promise<string> {
  const tool = byName.get(toolName)
  assert.ok(tool, `工具不存在：${toolName}`)
  const result = await tool.execute('test', params, undefined, undefined)
  return result.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

async function main(): Promise<void> {
  await check('工具清单齐全', () => {
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      ['ask_user', 'bash', 'cleanup_candidates', 'delete_path', 'disk_usage', 'edit_file', 'list_files', 'load_skill', 'memory', 'read_file', 'search_text', 'todo', 'web_fetch', 'web_search', 'write_file'].sort()
    )
  })

  await check('load_skill 工具：调用注入的加载器并返回正文/错误', async () => {
    const map = new Map(
      createTools({
        workspace: root,
        onTodo: () => undefined,
        loadSkill: (name: string) =>
          name === 'ui-verify'
            ? { ok: true, text: '【技能：ui-verify】\n验证正文' }
            : { ok: false, text: `没有这个技能：${name}` }
      }).map((t) => [t.name, t])
    )
    const tool = map.get('load_skill')!
    const result = await tool.execute('t', { name: 'ui-verify' }, undefined, undefined)
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    assert.match(text, /验证正文/)
    await assert.rejects(async () => tool.execute('t', { name: 'nope' }, undefined, undefined), /没有这个技能/)
  })

  await check('list_files 列目录并跳过隐藏目录', async () => {
    fs.mkdirSync(path.join(root, 'node_modules'))
    const text = await run('list_files', { path: '.' })
    assert.match(text, /src\//)
    assert.match(text, /notes\.md/)
    assert.doesNotMatch(text, /node_modules/)
  })

  await check('list_files 支持 pattern 过滤（** / 文件名）', async () => {
    const ts = await run('list_files', { path: '.', depth: 3, pattern: '**/*.ts' })
    assert.match(ts, /src\/a\.ts/)
    assert.doesNotMatch(ts, /notes\.md/)
    const md = await run('list_files', { path: '.', depth: 3, pattern: '*.md' })
    assert.match(md, /notes\.md/)
    assert.doesNotMatch(md, /src\/a\.ts/)
  })

  await check('search_text 支持 include 与区分大小写', async () => {
    const scoped = await run('search_text', { query: 'LINE', include: '*.ts' })
    assert.match(scoped, /src[\\/]a\.ts:1/)
    assert.doesNotMatch(scoped, /notes\.md/)
    const caseSensitive = await run('search_text', {
      query: 'LINE',
      include: '*.ts',
      case_sensitive: true
    })
    assert.match(caseSensitive, /没有找到/)
  })

  await check('read_file 返回带行号内容，支持 offset/limit', async () => {
    const text = await run('read_file', { path: 'src/a.ts', offset: 2, limit: 1 })
    assert.match(text, /2\| line2/)
    assert.doesNotMatch(text, /line1/)
  })

  await check('read_file 越界路径拒绝', async () => {
    await assert.rejects(() => run('read_file', { path: '../secret.txt' }))
  })

  await check('read_file 对 PDF 走后端端点并透传页范围', async () => {
    const pdfPath = path.join(root, 'doc.pdf')
    fs.writeFileSync(pdfPath, 'stub')
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    const pdfTools = new Map(
      createTools({
        workspace: root,
        onTodo: () => undefined,
        callInternal: async (endpoint, body) => {
          calls.push({ path: endpoint, body })
          return {
            ok: true,
            files: [
              { name: 'doc.pdf', text: '— 第 3 页 —\n你好', chars: 9, imageUrl: null, mime: null }
            ]
          }
        }
      }).map((tool) => [tool.name, tool])
    )
    const tool = pdfTools.get('read_file')
    assert.ok(tool)
    const result = await tool.execute('test', { path: 'doc.pdf', pages: '3' }, undefined, undefined)
    const text = result.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    assert.match(text, /文档「doc\.pdf」已提取 9 字/)
    assert.match(text, /你好/)
    assert.deepEqual(calls, [
      { path: '/internal/files/extract', body: { paths: [pdfPath], pages: '3' } }
    ])
    fs.unlinkSync(pdfPath)
  })

  await check('search_text 命中文件与行号', async () => {
    const text = await run('search_text', { query: '登录' })
    assert.match(text, /notes\.md:2:/)
  })

  await check('read_file 默认 200 行，尾注提示下一段 offset（2026-12-26）', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-read-default-')))
    try {
      fs.writeFileSync(path.join(dir, 'many.ts'), Array.from({ length: 350 }, (_, i) => `line-${i + 1}`).join('\n'))
      const map = new Map(createTools({ workspace: dir, onTodo: () => undefined }).map((t) => [t.name, t]))
      const tool = map.get('read_file')!
      const result = await tool.execute('test', { path: 'many.ts' }, undefined, undefined)
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.match(text, /1\| line-1/)
      assert.match(text, /200\| line-200/)
      assert.doesNotMatch(text, /201\| line-201/)
      assert.match(text, /共 350 行，已显示 1–200 行；请用 offset=201 继续读取/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('read_file 单次约 1500 tokens 预算：按整行截断并给出续读 offset（2026-12-26）', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-read-budget-')))
    try {
      fs.writeFileSync(
        path.join(dir, 'wide.ts'),
        Array.from({ length: 200 }, (_, i) => `line-${i + 1}-` + 'a'.repeat(100)).join('\n')
      )
      const map = new Map(createTools({ workspace: dir, onTodo: () => undefined }).map((t) => [t.name, t]))
      const tool = map.get('read_file')!
      const result = await tool.execute('test', { path: 'wide.ts' }, undefined, undefined)
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.match(text, /结果超过单次约 1500 tokens 上限，已截断/)
      assert.match(text, /共 200 行，已显示 1–\d+ 行/)
      assert.ok(approxTokensOf(text) <= READ_MAX_OUTPUT_TOKENS + 120, `返回约 ${approxTokensOf(text)} tokens，超过预算过多`)
      assert.match(text, /1\| line-1-/)
      assert.doesNotMatch(text, /200\| line-200-/)
      const next = Number(text.match(/offset=(\d+) 继续读取/)?.[1])
      assert.ok(next > 1 && next <= 200, `续读 offset 异常：${next}`)
      const rest = await tool.execute('test', { path: 'wide.ts', offset: next, limit: 20 }, undefined, undefined)
      const restText = rest.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.match(restText, new RegExp(`${next}\\| line-${next}-`))
      assert.doesNotMatch(restText, /\n *1\| line-1-/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('read_file 单行超预算：保留行号并按字节截断该行（2026-12-26）', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-read-longline-')))
    try {
      fs.writeFileSync(path.join(dir, 'one-line.txt'), 'x'.repeat(40000))
      const map = new Map(createTools({ workspace: dir, onTodo: () => undefined }).map((t) => [t.name, t]))
      const tool = map.get('read_file')!
      const result = await tool.execute('test', { path: 'one-line.txt', limit: 1 }, undefined, undefined)
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.match(text, /1\| x+/)
      assert.match(text, /本行过长已截断/)
      assert.ok(approxTokensOf(text) <= READ_MAX_OUTPUT_TOKENS + 120, `返回约 ${approxTokensOf(text)} tokens`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('search_text 的 path 支持单个文件（2026-12-28）', async () => {
    const byFile = await run('search_text', { query: '登录', path: 'notes.md' })
    assert.match(byFile, /notes\.md:2/)
    assert.doesNotMatch(byFile, /src[\\/]a\.ts/)
    const miss = await run('search_text', { query: 'LINE', path: 'notes.md' })
    assert.match(miss, /没有找到/)
  })

  await check('search_text 默认 30 条、总长 8000 字符上限（2026-12-26）', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-search-budget-')))
    try {
      const body = Array.from({ length: 45 }, (_, i) => `needle-${i + 1} ` + 'z'.repeat(260)).join('\n')
      fs.writeFileSync(path.join(dir, 'hits.txt'), body)
      const map = new Map(createTools({ workspace: dir, onTodo: () => undefined }).map((t) => [t.name, t]))
      const tool = map.get('search_text')!
      const defaultRun = await tool.execute('test', { query: 'needle-' }, undefined, undefined)
      const defaultText = defaultRun.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.equal(defaultText.split('\n').length, 30)
      const wideRun = await tool.execute('test', { query: 'needle-', max_results: 100 }, undefined, undefined)
      const wideText = wideRun.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
      assert.match(wideText, /结果过长已截断/)
      assert.match(wideText, new RegExp(`上限约 ${SEARCH_MAX_OUTPUT_CHARS} 字符`))
      assert.ok(wideText.length <= SEARCH_MAX_OUTPUT_CHARS + 200, `返回 ${wideText.length} 字符`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  await check('disk_usage 只读列出磁盘与目录占用', async () => {
    const drives = await run('disk_usage', {})
    assert.match(drives, /总 /)
    const dir = await run('disk_usage', { path: '.' })
    assert.match(dir, /合计/)
    assert.match(dir, /src\//)
  })

  await check('cleanup_candidates 只读统计且不删除', async () => {
    const text = await run('cleanup_candidates', {})
    assert.match(text, /可清理位置合计/)
    assert.match(text, /未删除/)
  })

  await check('write_file 新建与覆盖', async () => {
    await run('write_file', { path: 'src/new.ts', content: 'export const n = 1\n' })
    assert.equal(fs.readFileSync(path.join(root, 'src', 'new.ts'), 'utf8'), 'export const n = 1\n')
    await run('write_file', { path: 'src/new.ts', content: 'export const n = 2\n' })
    assert.equal(fs.readFileSync(path.join(root, 'src', 'new.ts'), 'utf8'), 'export const n = 2\n')
  })

  await check('edit_file 唯一命中替换 / 不唯一与未命中报错', async () => {
    const text = await run('edit_file', {
      path: 'src/new.ts',
      old_string: 'n = 2',
      new_string: 'n = 3'
    })
    assert.match(text, /替换 1 处/)
    assert.match(fs.readFileSync(path.join(root, 'src', 'new.ts'), 'utf8'), /n = 3/)

    fs.writeFileSync(path.join(root, 'dup.txt'), 'aaa\naaa\n')
    await assert.rejects(
      () => run('edit_file', { path: 'dup.txt', old_string: 'aaa', new_string: 'b' }),
      /不唯一/
    )
    await assert.rejects(
      () => run('edit_file', { path: 'dup.txt', old_string: 'zzz', new_string: 'b' }),
      /没有找到/
    )
  })

  await check('edit_file 兼容 CRLF：LF 的 old_string 命中 CRLF 文件，写回保持原文件 EOL', async () => {
    const crlfFile = path.join(root, 'src', 'crlf.ts')
    fs.writeFileSync(crlfFile, 'line1\r\nline2\r\nline3\r\n')
    const text = await run('edit_file', {
      path: 'src/crlf.ts',
      old_string: 'line1\nline2',
      new_string: 'line1\nchanged\nline2'
    })
    assert.match(text, /替换 1 处/)
    assert.equal(fs.readFileSync(crlfFile, 'utf8'), 'line1\r\nchanged\r\nline2\r\nline3\r\n')

    // new_string 里的 $& / $1 按字面写入，不当作替换模式
    await run('edit_file', {
      path: 'src/crlf.ts',
      old_string: 'line2\nline3',
      new_string: 'price $& $1\nline3'
    })
    assert.equal(
      fs.readFileSync(crlfFile, 'utf8'),
      'line1\r\nchanged\r\nprice $& $1\r\nline3\r\n'
    )

    // 原先混入的裸 LF 写回时统一成 CRLF
    const mixedFile = path.join(root, 'src', 'mixed.ts')
    fs.writeFileSync(mixedFile, 'a\r\nb\nc\r\n')
    await run('edit_file', { path: 'src/mixed.ts', old_string: 'b\nc', new_string: 'B\nc' })
    assert.equal(fs.readFileSync(mixedFile, 'utf8'), 'a\r\nB\r\nc\r\n')

    // 纯 LF 文件保持 LF
    const lfFile = path.join(root, 'src', 'lf.ts')
    fs.writeFileSync(lfFile, 'a\nb\n')
    await run('edit_file', { path: 'src/lf.ts', old_string: 'a\nb', new_string: 'a\nB' })
    assert.equal(fs.readFileSync(lfFile, 'utf8'), 'a\nB\n')
  })

  await check('todo 更新待办清单', async () => {
    await run('todo', { items: [{ text: '读代码', status: 'done' }, { text: '改代码', status: 'pending' }] })
    assert.deepEqual(todos, [
      { text: '读代码', status: 'done' },
      { text: '改代码', status: 'pending' }
    ])
  })

  await check('bash 正常执行并返回输出', async () => {
    const text = await run('bash', { command: 'node -e "console.log(1+1)"' })
    assert.equal(text.trim(), '2')
  })

  await check('bash 中文输出不乱码（GBK 自动识别）', async () => {
    const text = await run('bash', { command: 'echo 你好' })
    assert.equal(text.trim(), '你好')
  })

  await check('bash 非零退出码报错', async () => {
    await assert.rejects(() => run('bash', { command: 'node -e "process.exit(3)"' }), /退出码 3/)
  })

  await check('bash 不把 Key 传给子进程', async () => {
    process.env.DEEPSEEK_API_KEY = 'sk-should-not-leak'
    try {
      const text = await run('bash', {
        command: 'node -e "console.log(process.env.DEEPSEEK_API_KEY || \'none\')"'
      })
      assert.equal(text.trim(), 'none')
    } finally {
      delete process.env.DEEPSEEK_API_KEY
    }
  })

  await check('bash 超时终止', async () => {
    const result = await runCommand('node -e "setTimeout(()=>{}, 60000)"', root, 800)
    assert.equal(result.timedOut, true)
  })

  await check('bash 脚本退出但后台孙进程继承 stdio：不卡住，按退出码返回（2026-12-27）', async () => {
    const holder = path.join(root, 'bg-holder.cjs')
    fs.writeFileSync(
      holder,
      "const { spawn } = require('node:child_process'); const os = require('node:os');" +
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', cwd: os.tmpdir() }).unref();" +
        "console.log('done')\n"
    )
    const started = Date.now()
    const result = await runCommand('node bg-holder.cjs', root, 2000)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0)
    assert.equal(result.output.trim(), 'done')
    assert.ok(Date.now() - started < 4000, `耗时过长：${Date.now() - started}ms`)
  })

  await check('bash 中止：中止后快速返回 aborted（2026-12-27）', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const started = Date.now()
    const result = await runCommand(
      'node -e "setTimeout(()=>{}, 60000)"',
      root,
      30000,
      controller.signal
    )
    assert.equal(result.aborted, true)
    assert.ok(Date.now() - started < 3000, `耗时过长：${Date.now() - started}ms`)
  })

  await check('bash 超时 + 后台孙进程占着 stdio：宽限后返回 timedOut（2026-12-27）', async () => {
    const holder = path.join(root, 'bg-holder-timeout.cjs')
    fs.writeFileSync(
      holder,
      "const { spawn } = require('node:child_process'); const os = require('node:os');" +
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', detached: true, cwd: os.tmpdir() }).unref();" +
        "console.log('started');" +
        "setTimeout(() => {}, 60000)\n"
    )
    const started = Date.now()
    const result = await runCommand('node bg-holder-timeout.cjs', root, 800)
    assert.equal(result.timedOut, true)
    assert.ok(result.output.includes('started'))
    assert.ok(Date.now() - started < 4000, `耗时过长：${Date.now() - started}ms`)
  })

  await check('bash 非零退出 + 后台孙进程：仍按退出码返回而不是超时（2026-12-27）', async () => {
    const holder = path.join(root, 'bg-holder-fail.cjs')
    fs.writeFileSync(
      holder,
      "const { spawn } = require('node:child_process'); const os = require('node:os');" +
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', detached: true, cwd: os.tmpdir() }).unref();" +
        "console.log('before exit');" +
        "process.exit(3)\n"
    )
    const started = Date.now()
    const result = await runCommand('node bg-holder-fail.cjs', root, 15000)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 3)
    assert.ok(result.output.includes('before exit'))
    assert.ok(Date.now() - started < 4000, `耗时过长：${Date.now() - started}ms`)
  })

  await check('bash 大输出 + 后台孙进程：头尾截断仍正确结算（2026-12-27）', async () => {
    const holder = path.join(root, 'bg-holder-big.cjs')
    fs.writeFileSync(
      holder,
      "const { spawn } = require('node:child_process'); const os = require('node:os');" +
        "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', detached: true, cwd: os.tmpdir() }).unref();" +
        "process.stdout.write('HEAD' + 'x'.repeat(300000) + 'TAIL')\n"
    )
    const result = await runCommand('node bg-holder-big.cjs', root, 15000)
    assert.equal(result.timedOut, false)
    assert.equal(result.code, 0)
    assert.ok(result.output.startsWith('HEAD'))
    assert.ok(result.output.includes('输出过长已截断'))
    assert.ok(result.output.endsWith('TAIL'))
    assert.ok(result.output.length < 260000)
  })

  await check('bash 沙箱：默认沙箱、network/outside 提权、不可用降级（2026-12-25）', async () => {
    const calls: Array<{ command: string; cwd: string; mode: string }> = []
    const makeSandboxTools = (state: { enabled: boolean; available: boolean }): Map<string, AgentTool> =>
      new Map(
        createTools({
          workspace: root,
          onTodo: () => undefined,
          bashSandbox: {
            state: () => state,
            build: (command, cwd, mode) => {
              calls.push({ command, cwd, mode })
              // 用 node 打印标记代替真实 bwrap：验证参数被正确选用
              return {
                command: process.execPath,
                args: ['-e', `console.log(${JSON.stringify(mode)})`]
              }
            }
          }
        }).map((tool) => [tool.name, tool])
      )
    const runResult = async (
      tool: AgentTool,
      params: unknown
    ): Promise<{ text: string; sandbox: string }> => {
      const result = await tool.execute('test', params, undefined, undefined)
      return {
        text: result.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('\n'),
        sandbox: (result.details as { sandbox?: string } | undefined)?.sandbox ?? ''
      }
    }
    const sbx = makeSandboxTools({ enabled: true, available: true }).get('bash')
    assert.ok(sbx)
    const def = await runResult(sbx, { command: 'ignored-cmd' })
    assert.equal(def.text, 'sandbox')
    assert.equal(def.sandbox, 'sandbox')
    assert.deepEqual(calls[0], { command: 'ignored-cmd', cwd: root, mode: 'sandbox' })

    const net = await runResult(sbx, { command: 'ignored-cmd', network: true })
    assert.equal(net.text, 'sandbox-net')
    assert.equal(net.sandbox, 'sandbox-net')
    assert.equal(calls[1].mode, 'sandbox-net')

    // outside：不进沙箱，直接宿主执行命令
    const out = await runResult(sbx, { command: 'node -e "console.log(1)"', outside: true })
    assert.equal(out.sandbox, 'host')
    assert.equal(out.text.trim(), '1')
    assert.equal(calls.length, 2)

    // 沙箱不可用：降级宿主执行，details 标 unavailable
    const degraded = makeSandboxTools({ enabled: true, available: false }).get('bash')
    assert.ok(degraded)
    const deg = await runResult(degraded, { command: 'node -e "console.log(2)"' })
    assert.equal(deg.sandbox, 'unavailable')
    assert.equal(deg.text.trim(), '2')

    // 默认（未注入沙箱）：宿主执行，details 标 host
    const plain = byName.get('bash')
    assert.ok(plain)
    const hostResult = await runResult(plain, { command: 'node -e "console.log(3)"' })
    assert.equal(hostResult.sandbox, 'host')
    assert.equal(hostResult.text.trim(), '3')
  })

  await check('危险命令分类：安全重定向/子命令/引号（2026-12-25）', () => {
    const safe = (cmd: string): void =>
      assert.equal(classifyBashCommand(cmd).dangerous, false, `应安全：${cmd}`)
    const danger = (cmd: string): void =>
      assert.equal(classifyBashCommand(cmd).dangerous, true, `应危险：${cmd}`)
    // 误报修复：/dev/null、2>&1 句柄重定向不算写系统目录
    safe(
      'which playwright npx node 2>/dev/null; npx --no-install playwright --version 2>&1 | head -3; python3 -c "import playwright; print(\'py playwright ok\')" 2>&1 | head -2'
    )
    safe('ls /usr/bin && cat /etc/hosts 2>&1')
    // 引号内字符串不是命令
    safe('python3 -c "print(\'rm -rf /\')"')
    // 误报修复（2026-12-26）：写脚本时 shebang 里的 /bin/sh 不算写系统目录
    safe("printf '#!/bin/sh\\nexit 0\\n' > .tmp-bin/xdg-open && chmod +x .tmp-bin/xdg-open")
    safe(
      "mkdir -p .tmp-bin && printf '#!/bin/sh\\nexit 0\\n' > .tmp-bin/xdg-open && (PATH=\"$PWD/.tmp-bin:$PATH\" nohup node dist/main/index.js > .tmp-server.log 2>&1 & echo $! > .tmp-server.pid) && sleep 2 && echo started"
    )
    // 真危险仍要拦
    danger('echo hi > /etc/foo')
    danger('cp a /usr/bin/b')
    danger('chmod 777 "/etc/foo"')
    danger('rm -rf "/"')
    danger('echo a && rm -rf /')
    danger('echo a; git reset --hard')
    danger('rm -rf ~')
    // 2026-12-28：本地服务 /api/shutdown 不是系统关机；真正关机/重启仍拦截
    safe('curl -s -X POST http://127.0.0.1:46757/api/shutdown >/dev/null 2>&1; sleep 1')
    safe('curl http://127.0.0.1:4000/api/reboot?x=1')
    danger('shutdown -h now')
    danger('sudo reboot')
    danger('systemctl poweroff')

    // 版本库提交/合并类（2026-12-30）：不算危险但要标记，供策略层确认
    const publishes = (cmd: string): void => {
      const risk = classifyBashCommand(cmd)
      assert.equal(risk.publishes, true, `应识别为提交类：${cmd}`)
      assert.equal(risk.dangerous, false, `提交类不应算危险：${cmd}`)
    }
    publishes('svn commit -m "x"')
    publishes('svn ci -m x')
    publishes('svn merge ^/trunk')
    publishes('git commit -m x')
    publishes('git -C /tmp/a commit -m x')
    publishes('git push origin main')
    assert.equal(classifyBashCommand('svn status').publishes, false)
    assert.equal(classifyBashCommand('git log -1').publishes, false)
    assert.equal(classifyBashCommand('echo svn commit').publishes, false)
  })

  await check('确认卡：危险命令标红', () => {
    const desc = describeToolCall('bash', { command: 'rm -rf /' }, root)
    assert.equal(desc.dangerous, true)
    assert.match(desc.preview ?? '', /危险操作/)
    const safe = describeToolCall('bash', { command: 'npm test' }, root)
    assert.equal(safe.dangerous, false)
  })

  await check('步骤标题：联网工具展示可读摘要', () => {
    assert.match(describeToolCall('web_search', { query: '今日天气' }, root).title, /联网搜索「今日天气」/)
    assert.match(describeToolCall('web_fetch', { url: 'https://example.com' }, root).title, /example\.com/)
  })

  await check('联网工具：经注入的内部端点调用并回传资料', async () => {
    const calls: Array<{ path: string; body: Record<string, unknown> }> = []
    const webTools = new Map(
      createTools({
        workspace: root,
        onTodo: () => undefined,
        callInternal: async (path, body) => {
          calls.push({ path, body })
          return {
            ok: true,
            code: 'search_ok',
            message: '已联网搜索：1 条结果',
            modelContent: '[联网搜索结果] 示例'
          }
        }
      }).map((tool) => [tool.name, tool])
    )
    const search = webTools.get('web_search')
    assert.ok(search)
    const result = await search.execute('test', { query: '天气' }, undefined, undefined)
    const text = result.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
    assert.equal(text, '[联网搜索结果] 示例')
    assert.deepEqual(calls, [{ path: '/internal/search', body: { query: '天气' } }])

    const fetch = webTools.get('web_fetch')
    assert.ok(fetch)
    await fetch.execute('test', { url: 'https://example.com' }, undefined, undefined)
    assert.deepEqual(calls[1], { path: '/internal/fetch', body: { url: 'https://example.com' } })
  })

  await check('ask_user：经注入回调返回选择 / 未回答', async () => {
    const calls: Array<{ question: string; options: string[] }> = []
    let answer: string | null = 'B'
    const askTools = new Map(
      createTools({
        workspace: root,
        onTodo: () => undefined,
        askUser: async (question, options) => {
          calls.push({ question, options })
          return answer
        }
      }).map((tool) => [tool.name, tool])
    )
    const ask = askTools.get('ask_user')
    assert.ok(ask)
    const first = await ask.execute(
      'test',
      { question: '选哪个', options: ['A', 'B'] },
      undefined,
      undefined
    )
    assert.match(JSON.stringify(first.content), /用户的选择：B/)
    assert.deepEqual(calls, [{ question: '选哪个', options: ['A', 'B'] }])

    answer = null
    const second = await ask.execute(
      'test',
      { question: '还选吗', options: ['A', 'B'] },
      undefined,
      undefined
    )
    assert.match(JSON.stringify(second.content), /没有回答/)
  })

  await check('delete_path：经注入 trash 移到回收站，拒绝工作区根', async () => {
    const trashed: string[] = []
    const delTools = new Map(
      createTools({
        workspace: root,
        onTodo: () => undefined,
        trashPath: async (abs) => {
          trashed.push(abs)
          fs.rmSync(abs, { recursive: true, force: true })
        }
      }).map((tool) => [tool.name, tool])
    )
    const del = delTools.get('delete_path')
    assert.ok(del)
    const target = path.join(root, 'notes.md')
    const result = await del.execute('test', { path: 'notes.md' }, undefined, undefined)
    assert.match(JSON.stringify(result.content), /已移到回收站/)
    assert.deepEqual(trashed, [target])
    assert.equal(fs.existsSync(target), false)

    await assert.rejects(
      async () => del.execute('test', { path: '.' }, undefined, undefined),
      /工作区根目录|包含当前工作区/
    )
  })

  await check('确认卡：递归扫描提示可能很慢', () => {
    const desc = describeToolCall('bash', { command: 'Get-ChildItem C:/ -Recurse' }, root)
    assert.match(desc.preview ?? '', /很慢/)
  })

  await check('确认卡：写文件带 diff 预览', () => {
    const desc = describeToolCall(
      'write_file',
      { path: 'src/a.ts', content: 'line1\nline2 changed\nline3\n' },
      root
    )
    assert.match(desc.title.replace(/\\/g, '/'), /src\/a\.ts/)
    assert.match(desc.preview ?? '', /- line2/)
    assert.match(desc.preview ?? '', /\+ line2 changed/)
  })

  await check('确认卡：编辑文件展示 -/+ 行', () => {
    const desc = describeToolCall(
      'edit_file',
      { path: 'src/a.ts', old_string: 'old', new_string: 'new' },
      root
    )
    assert.match(desc.preview ?? '', /- old/)
    assert.match(desc.preview ?? '', /\+ new/)
  })

  fs.rmSync(root, { recursive: true, force: true })
  console.log('tools.test 全部通过')
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
