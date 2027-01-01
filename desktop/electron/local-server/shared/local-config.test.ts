/**
 * local-server 阶段 1 离线自测（npm run test:internal 一并运行）：
 * config.toml 读取/行级写回、密钥读取链（env/keyring gdbus/文件）、llm-key/status/switch、agent-config。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyTomlEdits, DEFAULT_CONFIG_TEMPLATE, loadConfig } from './config'
import {
  clearKeyringCache,
  deleteLlmKeyForProfile,
  getLlmKeyForProfile,
  maskSecret,
  setLlmKeyForProfile,
  writeSecretFile,
  type WinCredRun
} from './secrets'
import { readLlmKeyConfig } from '../modules/llm/key'
import { balanceOrigin, getLlmStatusPayload } from '../modules/llm/status'
import { switchLlm } from '../modules/llm/switch'
import { getAgentConfig, setAgentConfig } from '../modules/config'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-local-server-'))
let caseIndex = 0
function freshDir(): string {
  caseIndex += 1
  const dir = path.join(tmpRoot, `case-${caseIndex}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function writeConfig(dir: string, text: string): string {
  const p = path.join(dir, 'config.toml')
  fs.writeFileSync(p, text, 'utf-8')
  return p
}

const THREE_PROFILES = `# 自定义文件头注释
[llm]
base_url    = "http://192.168.0.8:3000/v1"
model       = "deepseek-flash"
active_profile = "p2"
temperature = 0.8
max_tokens  = 768
context_tokens = 100000

[[llm.profiles]]
id = "default"
name = "默认配置"
base_url = "https://api.deepseek.com/v1"
model = "deepseek-flash"

[[llm.profiles]]
id = "p2"
name = "公司配置"
base_url = "http://192.168.0.8:3000/v1"
model = "deepseek-flash"

[agent]
# 任务模式思考强度：low / high / max
thinking_level = "high"
default_workspace = ""
show_balance = false
show_model   = false
show_cost    = false
sandbox = true
auto_compact = true

[custom]
keep_me = "yes"
`

async function main(): Promise<void> {
  process.env.PET_DATA_DIR = path.join(tmpRoot, 'data')
  clearKeyringCache()

  await check('loadConfig：模板默认值 + 无 profiles 补 default + 主字段覆盖当前档案', () => {
    const dir = freshDir()
    const p1 = writeConfig(dir, DEFAULT_CONFIG_TEMPLATE)
    const c1 = loadConfig(p1)
    assert.equal(c1.llm.active_profile, 'default')
    assert.equal(c1.llm.profiles.length, 1)
    assert.equal(c1.llm.profiles[0].id, 'default')
    assert.equal(c1.agent.thinking_level, 'high')
    assert.equal(c1.agent.auto_compact, true)
    assert.equal(c1.search.base_url, 'https://api.deepseek.com')
    assert.equal(c1.files.max_chars, 20_000)

    const dir2 = freshDir()
    const p2 = writeConfig(dir2, '[llm]\nbase_url = "https://x.example/v1"\nmodel = "m1"\n')
    const c2 = loadConfig(p2)
    assert.equal(c2.llm.active_profile, 'default')
    assert.deepEqual(c2.llm.profiles, [
      { id: 'default', name: '默认配置', base_url: 'https://x.example/v1', model: 'm1' }
    ])

    // 主字段显式存在时覆盖 active 档案（与 Python explicit_main 语义一致）
    const dir3 = freshDir()
    const p3 = writeConfig(dir3, THREE_PROFILES)
    const c3 = loadConfig(p3)
    assert.equal(c3.llm.active_profile, 'p2')
    assert.equal(c3.llm.base_url, 'http://192.168.0.8:3000/v1')
    assert.equal(c3.llm.model, 'deepseek-flash')
    assert.equal(c3.llm.profiles.length, 2)
  })

  await check('loadConfig：缺失文件生成默认模板；损坏配置抛错', () => {
    const dir = freshDir()
    const missing = path.join(dir, 'nested', 'config.toml')
    const c = loadConfig(missing)
    assert.equal(c.llm.model, 'deepseek-flash')
    assert.ok(fs.existsSync(missing))

    const dir2 = freshDir()
    const broken = writeConfig(dir2, 'llm = [bad')
    assert.throws(() => loadConfig(broken), /config\.toml/)
  })

  await check('applyTomlEdits：保留注释/未知段，原位更新表字段与数组表字段', () => {
    const next = applyTomlEdits(THREE_PROFILES, [
      { kind: 'table', table: 'llm', key: 'active_profile', value: 'default' },
      { kind: 'table', table: 'llm', key: 'base_url', value: 'https://api.deepseek.com/v1' },
      { kind: 'table', table: 'llm', key: 'model', value: 'deepseek-v4' },
      {
        kind: 'array-table',
        table: 'llm.profiles',
        matchKey: 'id',
        matchValue: 'default',
        key: 'model',
        value: 'deepseek-v4'
      },
      { kind: 'table', table: 'agent', key: 'thinking_level', value: 'max' }
    ])
    assert.match(next, /# 自定义文件头注释/)
    assert.match(next, /# 任务模式思考强度：low \/ high \/ max/)
    assert.match(next, /\[custom\]\nkeep_me = "yes"/)
    assert.match(next, /active_profile = "default"/)
    assert.match(next, /model       = "deepseek-v4"/)
    assert.match(next, /thinking_level = "max"/)
    assert.equal((next.match(/\[\[llm\.profiles\]\]/g) ?? []).length, 2)

    const dir = freshDir()
    const p = writeConfig(dir, next)
    const cfg = loadConfig(p)
    assert.equal(cfg.llm.active_profile, 'default')
    assert.equal(cfg.llm.model, 'deepseek-v4')
    assert.equal(cfg.llm.profiles.find((x) => x.id === 'default')?.model, 'deepseek-v4')
    assert.equal(cfg.llm.profiles.find((x) => x.id === 'p2')?.model, 'deepseek-flash')
    assert.equal(cfg.agent.thinking_level, 'max')
  })

  await check('switchLlm：切档案同步 base_url/model；改模型写回档案；参数校验', async () => {
    const dir = freshDir()
    const configPath = writeConfig(dir, THREE_PROFILES)

    const r1 = await switchLlm({ profileId: 'default' }, { configPath })
    assert.deepEqual(r1, { ok: true, activeProfile: 'default', model: 'deepseek-flash' })
    let cfg = loadConfig(configPath)
    assert.equal(cfg.llm.active_profile, 'default')
    assert.equal(cfg.llm.base_url, 'https://api.deepseek.com/v1')
    assert.equal(cfg.llm.model, 'deepseek-flash')
    assert.match(fs.readFileSync(configPath, 'utf-8'), /# 自定义文件头注释/)

    const r2 = await switchLlm({ model: 'deepseek-v4-pro' }, { configPath })
    assert.deepEqual(r2, { ok: true, activeProfile: 'default', model: 'deepseek-v4-pro' })
    cfg = loadConfig(configPath)
    assert.equal(cfg.llm.model, 'deepseek-v4-pro')
    assert.equal(cfg.llm.profiles.find((x) => x.id === 'default')?.model, 'deepseek-v4-pro')
    assert.equal(cfg.llm.profiles.find((x) => x.id === 'p2')?.model, 'deepseek-flash')
    assert.match(fs.readFileSync(configPath, 'utf-8'), /keep_me = "yes"/)

    const r3 = await switchLlm({ profileId: 'p2', model: 'qwen-max' }, { configPath })
    assert.equal(r3.ok, true)
    assert.equal(r3.model, 'qwen-max')
    cfg = loadConfig(configPath)
    const p2 = cfg.llm.profiles.find((x) => x.id === 'p2')
    assert.equal(p2?.model, 'qwen-max')
    assert.equal(p2?.base_url, 'http://192.168.0.8:3000/v1')

    assert.equal((await switchLlm({}, { configPath })).ok, false)
    assert.equal((await switchLlm({ model: '   ' }, { configPath })).ok, false)
    assert.equal((await switchLlm({ profileId: ' ' }, { configPath })).ok, false)
    const missing = await switchLlm({ profileId: 'nope' }, { configPath })
    assert.equal(missing.ok, false)
    assert.equal(missing.error, '配置不存在')
  })

  await check('agent-config：读取/写回/校验/损坏标记', () => {
    const dir = freshDir()
    const configPath = writeConfig(dir, THREE_PROFILES)
    const got = getAgentConfig(configPath)
    assert.deepEqual(got, {
      defaultWorkspace: '',
      thinkingLevel: 'high',
      autoCompact: true
    })

    const workspace = path.join(dir, 'workspace')
    fs.mkdirSync(workspace)
    const saved = setAgentConfig({ defaultWorkspace: workspace }, configPath)
    assert.deepEqual(saved, { ok: true, defaultWorkspace: workspace, thinkingLevel: 'high' })
    let cfg = loadConfig(configPath)
    assert.equal(cfg.agent.default_workspace, workspace)

    const saved2 = setAgentConfig({ thinkingLevel: 'max' }, configPath)
    assert.deepEqual(saved2, { ok: true, defaultWorkspace: workspace, thinkingLevel: 'max' })
    cfg = loadConfig(configPath)
    assert.equal(cfg.agent.thinking_level, 'max')
    assert.match(fs.readFileSync(configPath, 'utf-8'), /# 任务模式思考强度/)

    assert.equal(setAgentConfig({}, configPath).code, 'INVALID_PATCH')
    assert.equal(setAgentConfig({ thinkingLevel: 'medium' }, configPath).code, 'INVALID_THINKING')
    assert.equal(setAgentConfig({ defaultWorkspace: 'relative/dir' }, configPath).code, 'INVALID_PATH')
    assert.equal(setAgentConfig({ defaultWorkspace: '/' }, configPath).code, 'INVALID_PATH')
    const missing = setAgentConfig({ defaultWorkspace: path.join(dir, 'nope') }, configPath)
    assert.equal(missing.code, 'INVALID_PATH')
    assert.match(missing.message ?? '', /不存在/)

    // 清空工作区
    const cleared = setAgentConfig({ defaultWorkspace: '' }, configPath)
    assert.equal(cleared.ok, true)
    assert.equal(loadConfig(configPath).agent.default_workspace, '')

    const brokenPath = writeConfig(freshDir(), 'not = [valid toml')
    const broken = getAgentConfig(brokenPath)
    assert.equal(broken.configError, true)
    assert.equal(broken.defaultWorkspace, '')
  })

  await check('secrets：maskSecret / 环境变量优先 / gdbus keyring 读取 / 文件兜底', async () => {
    assert.equal(maskSecret(null), '(未配置)')
    assert.equal(maskSecret('short'), '****')
    assert.equal(maskSecret('sk-1234567890'), 'sk-****7890')

    // 环境变量最高优先级
    const viaEnv = await getLlmKeyForProfile('p2', {
      env: { PET_LLM_KEY: 'sk-env-key-123456' },
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    assert.equal(viaEnv, 'sk-env-key-123456')

    // keyring 读取：验证 username 映射（default → llm_api_key；其它档案 → llm_api_key:<id>）
    const calls: string[] = []
    const keyringReadImpl = async (username: string): Promise<string | null> => {
      calls.push(username)
      return 'sk-ring'
    }
    const viaRing = await getLlmKeyForProfile('p2', { env: {}, platform: 'linux', keyringReadImpl })
    assert.equal(viaRing, 'sk-ring')
    assert.deepEqual(calls, ['llm_api_key:p2'])
    calls.length = 0
    const viaRingDefault = await getLlmKeyForProfile('default', { env: {}, platform: 'linux', keyringReadImpl })
    assert.equal(viaRingDefault, 'sk-ring')
    assert.deepEqual(calls, ['llm_api_key'])

    // 文件兜底（600 权限）
    const filePath = writeSecretFile('sk-file-default-123456')
    assert.equal(filePath, path.join(process.env.PET_DATA_DIR!, 'llm_secret.json'))
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600)
    writeSecretFile('sk-file-p2-123456', 'p2')
    const viaFileDefault = await getLlmKeyForProfile('default', {
      env: {},
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    assert.equal(viaFileDefault, 'sk-file-default-123456')
    const viaFileP2 = await getLlmKeyForProfile('p2', {
      env: {},
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    assert.equal(viaFileP2, 'sk-file-p2-123456')
    const viaFileMissing = await getLlmKeyForProfile('other', {
      env: {},
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    assert.equal(viaFileMissing, null)
  })

  await check('readLlmKeyConfig：当前档案 key/端点/模型；未配置与坏配置', async () => {
    const dir = freshDir()
    const configPath = writeConfig(dir, THREE_PROFILES)
    const secretsNoRing = {
      env: { PET_LLM_KEY: 'sk-abc-key-123456' },
      platform: 'linux' as const,
      keyringReadImpl: async () => null
    }
    const data = await readLlmKeyConfig({ configPath, secrets: secretsNoRing })
    assert.deepEqual(data, {
      configured: true,
      key: 'sk-abc-key-123456',
      baseUrl: 'http://192.168.0.8:3000/v1',
      model: 'deepseek-flash'
    })

    // 清空文件兜底，模拟未配置
    try {
      fs.unlinkSync(path.join(process.env.PET_DATA_DIR!, 'llm_secret.json'))
    } catch {
      /* 可能已被删 */
    }
    const unconfigured = await readLlmKeyConfig({
      configPath,
      secrets: { env: {}, platform: 'linux', keyringReadImpl: async () => null }
    })
    assert.equal(unconfigured.configured, false)
    assert.equal(unconfigured.key, '')
    assert.equal(unconfigured.model, 'deepseek-flash')

    const brokenPath = writeConfig(freshDir(), 'llm = [bad')
    const broken = await readLlmKeyConfig({
      configPath: brokenPath,
      secrets: { env: { PET_LLM_KEY: 'sk-env-key-123456' }, platform: 'linux', keyringReadImpl: async () => null }
    })
    assert.equal(broken.configured, true)
    assert.equal(broken.baseUrl, '')
    assert.equal(broken.model, '')
  })

  await check('llm-status：官方余额（CNY 优先）/自定义端点/关闭余额/无 key/错误码', async () => {
    assert.equal(balanceOrigin(''), 'https://api.deepseek.com')
    assert.equal(balanceOrigin('https://api.deepseek.com/v1'), 'https://api.deepseek.com')
    assert.equal(balanceOrigin('https://my-proxy.example.com/v1'), null)

    const officialConfig = `[llm]
base_url = "https://api.deepseek.com/v1"
model = "deepseek-flash"
active_profile = "default"

[[llm.profiles]]
id = "default"
name = "默认"
base_url = "https://api.deepseek.com/v1"
model = "deepseek-flash"

[[llm.profiles]]
id = "p2"
name = "公司"
base_url = "http://192.168.0.8:3000/v1"
model = "qwen-plus"

[agent]
show_balance = true
show_model = true
show_cost = true
thinking_level = "high"
`
    const dir = freshDir()
    const configPath = writeConfig(dir, officialConfig)
    const secrets = {
      env: { PET_LLM_KEY: 'sk-test' },
      platform: 'linux' as const,
      keyringReadImpl: async () => null
    }
    const seen: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({ url, auth: headers.Authorization ?? null })
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [
            { currency: 'USD', total_balance: '10.00' },
            {
              currency: 'CNY',
              total_balance: '98.21',
              granted_balance: '8.21',
              topped_up_balance: '90.00'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch
    const payload = await getLlmStatusPayload({ configPath, secrets, fetchImpl })
    assert.equal(payload.configured, true)
    assert.equal(payload.model, 'deepseek-flash')
    assert.equal(payload.baseUrl, 'https://api.deepseek.com/v1')
    assert.equal(payload.showBalance, true)
    assert.equal(payload.activeProfile, 'default')
    assert.deepEqual(
      payload.profiles?.map((p) => [p.id, p.configured]),
      [
        ['default', true],
        ['p2', true]
      ]
    )
    assert.equal(payload.balanceSupported, true)
    assert.equal(payload.currency, 'CNY')
    assert.equal(payload.total, 98.21)
    assert.equal(payload.granted, 8.21)
    assert.equal(payload.toppedUp, 90)
    assert.equal(payload.code, '')
    assert.deepEqual(seen, [{ url: 'https://api.deepseek.com/user/balance', auth: 'Bearer sk-test' }])

    // 关闭余额：不请求
    const noBalanceConfig = officialConfig.replace('show_balance = true', 'show_balance = false') + '\n'
    const noBalancePath = writeConfig(freshDir(), officialConfig.replace('show_balance = true', 'show_balance = false'))
    let called = 0
    const p2 = await getLlmStatusPayload({
      configPath: noBalancePath,
      secrets,
      fetchImpl: (async () => {
        called += 1
        return new Response('{}')
      }) as unknown as typeof fetch
    })
    assert.equal(p2.showBalance, false)
    assert.equal(p2.balanceSupported, false)
    assert.equal(called, 0)
    void noBalanceConfig

    // 自定义端点：跳过余额
    const customPath = writeConfig(
      freshDir(),
      officialConfig.replace('https://api.deepseek.com/v1', 'https://my-proxy.example.com/v1')
    )
    const p3 = await getLlmStatusPayload({
      configPath: customPath,
      secrets,
      fetchImpl: (async () => {
        called += 1
        return new Response('{}')
      }) as unknown as typeof fetch
    })
    assert.equal(p3.balanceSupported, false)
    assert.equal(p3.code, 'custom_endpoint')
    assert.equal(p3.message, '自定义端点不支持查询余额')
    assert.equal(called, 0)

    // 无 key
    const p4 = await getLlmStatusPayload({
      configPath,
      secrets: { env: {}, platform: 'linux', keyringReadImpl: async () => null },
      fetchImpl
    })
    assert.equal(p4.configured, false)
    assert.equal(p4.balanceSupported, false)
    assert.equal(p4.code, 'no_key')
    assert.equal(p4.message, '还没有配置聊天模型')

    // HTTP 错误 / 空余额 / 网络错误 / 超时
    const cases: Array<[() => Promise<Response>, string, string]> = [
      [async () => new Response('{}', { status: 500 }), 'http_error', '余额查询失败（HTTP 500）'],
      [
        async () => new Response(JSON.stringify({ balance_infos: [] }), { status: 200 }),
        'bad_response',
        '余额响应为空'
      ],
      [
        async () => {
          throw new TypeError('fetch failed')
        },
        'network',
        '连不上 DeepSeek 余额接口'
      ],
      [
        async () => {
          const err = new Error('slow')
          err.name = 'TimeoutError'
          throw err
        },
        'timeout',
        '余额查询超时'
      ]
    ]
    for (const [impl, code, message] of cases) {
      const result = await getLlmStatusPayload({
        configPath,
        secrets: { env: { PET_LLM_KEY: 'sk-test' }, platform: 'linux', keyringReadImpl: async () => null },
        fetchImpl: impl as unknown as typeof fetch
      })
      assert.equal(result.code, code)
      assert.equal(result.message, message)
      assert.equal(result.balanceSupported, true)
    }

    // 每档案 configured：仅 default 有文件 key
    try {
      fs.rmSync(path.join(process.env.PET_DATA_DIR!, 'llm_secret.json'), { force: true })
    } catch {
      /* ignore */
    }
    writeSecretFile('sk-default-only-123456')
    const p5 = await getLlmStatusPayload({
      configPath: noBalancePath,
      secrets: { env: {}, platform: 'linux', keyringReadImpl: async () => null }
    })
    assert.deepEqual(
      p5.profiles?.map((p) => [p.id, p.configured]),
      [
        ['default', true],
        ['p2', false]
      ]
    )
    assert.equal(p5.configured, true)
  })

  await check('secrets：短 key 或空 key 视为未配置（不泄漏明文）', async () => {
    const data = await getLlmKeyForProfile('default', {
      env: { PET_LLM_KEY: '   ' },
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    // 文件里仍是上一步写入的 default key
    assert.equal(data, 'sk-default-only-123456')
    fs.rmSync(path.join(process.env.PET_DATA_DIR!, 'llm_secret.json'), { force: true })
    const none = await getLlmKeyForProfile('default', {
      env: { PET_LLM_KEY: '' },
      platform: 'linux',
      keyringReadImpl: async () => null
    })
    assert.equal(none, null)
  })

  await check('secrets：Windows Credential Manager 读取/写入/删除（对齐 Python keyring 约定）', async () => {
    const store = new Map<string, { username: string; blob: Buffer }>()
    const winCredRun: WinCredRun = async (req) => {
      if (req.op === 'read') {
        const entry = store.get(req.target)
        if (!entry) return null
        return `R|${Buffer.from(entry.username, 'utf-8').toString('base64')}|${entry.blob.toString('base64')}`
      }
      if (req.op === 'write') {
        store.set(req.target, { username: req.username, blob: Buffer.from(req.blob, 'base64') })
        return 'W1'
      }
      store.delete(req.target)
      return 'D1'
    }
    const utf16 = (text: string): Buffer => Buffer.from(text, 'utf16le')
    // 默认档案：TargetName=service，blob 为 UTF-16LE
    store.set('ai-desktop-pet', { username: 'llm_api_key', blob: utf16('sk-win-default-123') })
    const winDefault = await getLlmKeyForProfile('default', { env: {}, platform: 'win32', winCredRun })
    assert.equal(winDefault, 'sk-win-default-123')
    // 其它档案：TargetName=service，UserName=llm_api_key:<id>
    store.set('ai-desktop-pet', { username: 'llm_api_key:p2', blob: utf16('sk-win-p2-123') })
    const winP2 = await getLlmKeyForProfile('p2', { env: {}, platform: 'win32', winCredRun })
    assert.equal(winP2, 'sk-win-p2-123')
    // 同名 target 被别的用户名占用时读复合名 <username>@service
    store.set('ai-desktop-pet', { username: 'llm_api_key', blob: utf16('sk-win-default-123') })
    store.set('llm_api_key:p2@ai-desktop-pet', { username: 'llm_api_key:p2', blob: utf16('sk-win-compound-123') })
    const winCompound = await getLlmKeyForProfile('p2', { env: {}, platform: 'win32', winCredRun })
    assert.equal(winCompound, 'sk-win-compound-123')

    // 写入：service 被别的用户名占用时把旧条目搬到复合名，再写新条目
    store.clear()
    store.set('ai-desktop-pet', { username: 'llm_api_key', blob: utf16('sk-old-default') })
    const saved = await setLlmKeyForProfile('p2', 'sk-new-p2-456', { platform: 'win32', winCredRun })
    assert.equal(saved, 'keyring')
    assert.deepEqual(store.get('llm_api_key@ai-desktop-pet'), {
      username: 'llm_api_key',
      blob: utf16('sk-old-default')
    })
    assert.equal(store.get('ai-desktop-pet')?.username, 'llm_api_key:p2')
    assert.equal(store.get('ai-desktop-pet')?.blob.toString('utf16le'), 'sk-new-p2-456')

    // 删除：按用户名匹配删除，复合名条目一并清理
    await deleteLlmKeyForProfile('p2', { platform: 'win32', winCredRun })
    assert.equal(store.has('ai-desktop-pet'), false)
    // 写入失败回退 600 文件
    const failingRun: WinCredRun = async (req) => (req.op === 'read' ? null : 'W0')
    const viaFile = await setLlmKeyForProfile('p2', 'sk-fallback-789', { platform: 'win32', winCredRun: failingRun })
    assert.equal(viaFile.startsWith('file:'), true)
    clearKeyringCache()
    fs.rmSync(path.join(process.env.PET_DATA_DIR!, 'llm_secret.json'), { force: true })
  })

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.config 全部通过（${passed} 项）`)
}

void main()
