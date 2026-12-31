/**
 * MCP 离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:mcp
 *
 * 覆盖：配置默认值/归一化/落盘、工具名清洗与截断、结果渲染、权限策略（plan/standard/auto/full + trust）、
 * 真实子进程 + stdio JSON-RPC 的 initialize/tools/list/tools/call/错误路径、manager 的注入与重连。
 * 不依赖网络/浏览器：启动的是测试内生成的假 MCP server（node 脚本）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultMcpConfig,
  loadMcpConfig,
  normalizeMcpConfig,
  playwrightArgsFor,
  saveMcpConfig
} from './config'
import { McpManager } from './manager'
import { mcpAgentToolName, renderMcpResult } from './tools'
import { decideToolCall } from '../agent/core/policy'

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok - ${name}`))
    .catch((err) => {
      console.error(`FAIL - ${name}`)
      throw err
    })
}

const FAKE_SERVER = `
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id === undefined) continue
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n')
    const fail = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }) + '\\n')
    if (msg.method === 'initialize') {
      reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0.0.1' } })
    } else if (msg.method === 'tools/list') {
      reply({ tools: [
        { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
        { name: 'fail', description: 'Always fail', inputSchema: { type: 'object', properties: {} } }
      ] })
    } else if (msg.method === 'tools/call') {
      const params = msg.params || {}
      const args = params.arguments || {}
      if (params.name === 'echo') {
        reply({ content: [
          { type: 'text', text: 'echo:' + args.message },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' }
        ] })
      } else if (params.name === 'fail') {
        reply({ isError: true, content: [{ type: 'text', text: 'boom' }] })
      } else {
        fail(-32602, 'unknown tool')
      }
    } else {
      fail(-32601, 'method not found')
    }
  }
})
`

async function main(): Promise<void> {
  await check('配置：默认带 Playwright 预设（8 个核心工具、auto 允许）', () => {
    const cfg = defaultMcpConfig()
    assert.equal(cfg.enabled, true)
    const pw = cfg.servers[0]
    assert.equal(pw.id, 'playwright')
    assert.equal(pw.preset, 'playwright')
    assert.equal(pw.trust, 'allow')
    assert.equal(pw.tools?.length, 8)
    assert.ok(pw.tools?.includes('browser_navigate'))
  })

  await check('配置：归一化清洗非法 id / 去重 / 保留自定义 server 字段', () => {
    const cfg = normalizeMcpConfig({
      enabled: true,
      servers: [
        { id: ' my server! ', name: '我的服务', command: 'node', args: ['a.js', ''], env: { A: 1, B: true }, trust: 'allow', tools: ['x'] },
        { id: 'my_server_', name: 'dup' },
        { name: 'no-id-中文' },
        { id: 'bad trust', trust: 'weird' }
      ]
    })
    assert.equal(cfg.servers.length, 3)
    assert.equal(cfg.servers[0].id, 'my_server')
    assert.equal(cfg.servers[0].trust, 'allow')
    assert.deepEqual(cfg.servers[0].args, ['a.js'])
    assert.deepEqual(cfg.servers[0].env, { A: '1', B: 'true' })
    assert.equal(cfg.servers[2].trust, 'confirm')
  })

  await check('配置：缺文件生成默认、保存后可读回', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-mcp-cfg-'))
    const file = path.join(dir, 'mcp.json')
    const loaded = loadMcpConfig(file)
    assert.equal(loaded.created, true)
    assert.ok(fs.existsSync(file))
    const custom = defaultMcpConfig()
    custom.servers[0].trust = 'confirm'
    saveMcpConfig(file, custom)
    const again = loadMcpConfig(file)
    assert.equal(again.config.servers[0].trust, 'confirm')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await check('配置：playwrightArgsFor 显式参数优先、探测结果追加', () => {
    const explicit = playwrightArgsFor({ id: 'playwright', name: 'p', preset: 'playwright', enabled: true, trust: 'allow', args: ['--headless', '--browser', 'chrome'] }, 'linux')
    assert.deepEqual(explicit, ['--headless', '--browser', 'chrome'])
    const withExe = playwrightArgsFor({ id: 'playwright', name: 'p', preset: 'playwright', enabled: true, trust: 'allow', args: ['--headless'], executablePath: '/x/chrome' }, 'linux')
    assert.deepEqual(withExe, ['--headless', '--executable-path', '/x/chrome'])
  })

  await check('工具名：清洗并限制 64 字符且唯一', () => {
    assert.equal(mcpAgentToolName('playwright', 'browser_navigate'), 'mcp__playwright__browser_navigate')
    assert.equal(mcpAgentToolName('my server', 'a.b/c'), 'mcp__my_server__a_b_c')
    const longA = mcpAgentToolName('server_with_a_really_long_identifier_name', 'tool_' + 'x'.repeat(60))
    const longB = mcpAgentToolName('server_with_a_really_long_identifier_name', 'tool_' + 'y'.repeat(60))
    assert.ok(longA.length <= 64)
    assert.ok(longB.length <= 64)
    assert.notEqual(longA, longB)
  })

  await check('结果渲染：文本 + 图片占位 + resource 文本', () => {
    const text = renderMcpResult({
      content: [
        { type: 'text', text: 'line1' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource', resource: { text: 'res-text' } }
      ]
    })
    assert.ok(text.includes('line1'))
    assert.ok(text.includes('[图片 image/png'))
    assert.ok(text.includes('res-text'))
  })

  await check('权限策略：MCP 工具按模式与 trust 判定', () => {
    const trust = (value: 'allow' | 'confirm' | undefined) => (name: string) =>
      name.startsWith('mcp__') && value ? { trust: value, label: `S · ${name}` } : undefined
    const base = { toolName: 'mcp__srv__tool', args: {}, workspace: '/tmp' }
    assert.equal(decideToolCall({ ...base, mode: 'plan', mcpTrust: trust('allow') }).action, 'deny')
    assert.equal(decideToolCall({ ...base, mode: 'standard', mcpTrust: trust('allow') }).action, 'confirm')
    assert.equal(decideToolCall({ ...base, mode: 'auto', mcpTrust: trust('allow') }).action, 'allow')
    assert.equal(decideToolCall({ ...base, mode: 'auto', mcpTrust: trust('confirm') }).action, 'confirm')
    assert.equal(decideToolCall({ ...base, mode: 'full', mcpTrust: trust('confirm') }).action, 'allow')
    assert.equal(decideToolCall({ ...base, mode: 'auto', mcpTrust: trust(undefined) }).action, 'deny')
  })

  // ---- 真实子进程 + stdio JSON-RPC（假 server）----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-mcp-test-'))
  const fakePath = path.join(dir, 'fake-mcp.cjs')
  fs.writeFileSync(fakePath, FAKE_SERVER)
  const configPath = path.join(dir, 'mcp.json')
  saveMcpConfig(configPath, {
    enabled: true,
    servers: [
      {
        id: 'fake',
        name: 'Fake',
        enabled: true,
        trust: 'confirm',
        command: process.execPath,
        args: [fakePath],
        tools: ['echo', 'fail']
      }
    ]
  })
  const manager = new McpManager()
  manager.init({
    configPath,
    playwrightCliPath: '',
    nodeCommand: process.execPath,
    nodeEnv: {}
  })

  await check('manager：发现工具并生成 mcp__ 前缀 AgentTool', async () => {
    const tools = await manager.getAgentTools()
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ['mcp__fake__echo', 'mcp__fake__fail']
    )
    const echo = tools.find((t) => t.name === 'mcp__fake__echo')
    assert.ok(echo?.description.includes('Echo text'))
    assert.equal((echo?.parameters as unknown as { type: string }).type, 'object')
  })

  await check('manager：执行 echo / fail 工具（错误转异常、图片占位）', async () => {
    const tools = await manager.getAgentTools()
    const echo = tools.find((t) => t.name === 'mcp__fake__echo')!
    const result = (await echo.execute('call-1', { message: 'hi' }, undefined as never, () => undefined)) as {
      content: Array<{ type: string; text: string }>
      details: { mcp: { serverId: string; tool: string } }
    }
    assert.ok(result.content[0].text.includes('echo:hi'))
    assert.ok(result.content[0].text.includes('[图片 image/png'))
    assert.equal(result.details.mcp.serverId, 'fake')
    const failing = tools.find((t) => t.name === 'mcp__fake__fail')!
    await assert.rejects(
      async () => failing.execute('call-2', {}, undefined as never, () => undefined),
      /boom/
    )
  })

  await check('manager：trustForTool 与权限策略联动；setConfig 后重连生效', async () => {
    await manager.getAgentTools()
    const before = decideToolCall({
      mode: 'auto',
      toolName: 'mcp__fake__echo',
      args: {},
      workspace: '/tmp',
      mcpTrust: (name) => manager.trustForTool(name)
    })
    assert.equal(before.action, 'confirm')
    const cfg = manager.getConfig()
    cfg.servers[0].trust = 'allow'
    const saved = manager.setConfig(cfg)
    assert.equal(saved.ok, true)
    await manager.getAgentTools()
    const after = decideToolCall({
      mode: 'auto',
      toolName: 'mcp__fake__echo',
      args: {},
      workspace: '/tmp',
      mcpTrust: (name) => manager.trustForTool(name)
    })
    assert.equal(after.action, 'allow')
  })

  await check('manager：getStatus(true) 连接并列出工具；shutdown 清理', async () => {
    const status = await manager.getStatus(true)
    assert.equal(status.length, 1)
    assert.equal(status[0].running, true)
    assert.deepEqual(status[0].tools.sort(), ['echo', 'fail'])
    assert.equal(status[0].error, undefined)
    manager.shutdown()
    assert.equal((await manager.getStatus(false))[0].running, false)
  })

  await check('manager：tools 语义（缺省=全部 / 显式 [] = 全不放开 / 白名单过滤）与 availableTools', async () => {
    const base = manager.getConfig()
    const fake = base.servers[0]
    // 显式空数组 → 一个都不放开
    manager.setConfig({ ...base, servers: [{ ...fake, tools: [] }] })
    assert.equal((await manager.getAgentTools()).length, 0)
    // 缺省 → 全部
    const withoutTools = { ...fake } as unknown as Record<string, unknown>
    delete withoutTools.tools
    manager.setConfig({ ...base, servers: [withoutTools as unknown as typeof fake] })
    const all = await manager.getAgentTools()
    assert.deepEqual(
      all.map((t) => t.name).sort(),
      ['mcp__fake__echo', 'mcp__fake__fail']
    )
    // 单工具白名单 + status 返回全部工具（含描述）
    manager.setConfig({ ...base, servers: [{ ...fake, tools: ['echo'] }] })
    const only = await manager.getAgentTools()
    assert.deepEqual(only.map((t) => t.name), ['mcp__fake__echo'])
    const st = await manager.getStatus(true)
    assert.equal(st[0].tools.join(','), 'echo')
    assert.deepEqual(
      st[0].availableTools.map((t) => t.name).sort(),
      ['echo', 'fail']
    )
    assert.equal(st[0].availableTools.find((t) => t.name === 'echo')?.description, 'Echo text')
    // 服务器禁用时按 serverId 仍可预览工具列表（设置页展开配置用）
    manager.setConfig({ ...base, servers: [{ ...fake, tools: ['echo'], enabled: false }] })
    const preview = await manager.getStatus(true, 'fake')
    assert.deepEqual(
      preview[0].availableTools.map((t) => t.name).sort(),
      ['echo', 'fail']
    )
    manager.shutdown()
  })

  fs.rmSync(dir, { recursive: true, force: true })
  console.log('mcp.test 全部通过')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
