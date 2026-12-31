/**
 * local-server 阶段 2a 离线自测（npm run test:ws）：
 * 完整配置快照/patch/test_llm、会话历史与画像存储、WS 协议 v1 握手/历史/会话/配置/画像处理器。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { LocalServer } from '../../server'
import { LocalDatabase } from '../../shared/db'
import { HistoryStore, PET_SESSION_ID, PET_SESSION_TITLE, titleFromText } from '../../modules/chat/history'
import { SessionManager } from '../../modules/chat/session'
import { ProfileStore } from '../../modules/memory/profile'
import { ConfigInvalidError, SettingsService } from '../../modules/config/settings'
import { loadConfig } from '../../shared/config'
import { clearKeyringCache, writeSecretFile } from '../../shared/secrets'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-local-ws-'))
let caseIndex = 0
function freshDir(): string {
  caseIndex += 1
  const dir = path.join(tmpRoot, `case-${caseIndex}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

const TEST_CONFIG = `# 自定义文件头注释
[llm]
base_url    = "https://mock.example/v1"
model       = "mock-model"
active_profile = "default"
temperature = 0.8
max_tokens  = 768
context_tokens = 100000

[[llm.profiles]]
id = "default"
name = "默认配置"
base_url = "https://mock.example/v1"
model = "mock-model"

[[llm.profiles]]
id = "p2"
name = "公司配置"
base_url = "http://192.168.0.8:3000/v1"
model = "qwen-plus"

[pet]
name     = "小兔"
scale    = 1.0
idle_fps = 10
bubble_idle_seconds = 30
follow_window = true

[behavior]
enabled = true
proactive_enabled = true
greeting = true
# 免打扰时段
quiet_hours        = []
idle_min_seconds   = 10.0
idle_max_seconds   = 40.0

[agent]
# 任务模式思考强度
thinking_level = "high"
default_workspace = ""

[memory]
enabled = true
idle_seconds = 300
check_interval_seconds = 15

[custom]
keep_me = "yes"
`

function writeTestConfig(dir: string): string {
  const p = path.join(dir, 'config.toml')
  fs.writeFileSync(p, TEST_CONFIG, 'utf-8')
  return p
}

const noKeyringRead = {
  env: {},
  platform: 'linux' as const,
  keyringReadImpl: async (): Promise<string | null> => null
}

interface AnyEnvelope {
  v: number
  id: string
  reply_to: string | null
  type: string
  ts: number
  data: Record<string, unknown>
}

let idCounter = 0
class TestClient {
  events: AnyEnvelope[] = []
  closed: Promise<{ code: number; reason: string }>
  private closeResolve!: (value: { code: number; reason: string }) => void

  private constructor(readonly ws: WebSocket) {
    this.closed = new Promise((resolve) => {
      this.closeResolve = resolve
    })
    ws.on('message', (raw) => {
      try {
        this.events.push(JSON.parse(raw.toString('utf-8')) as AnyEnvelope)
      } catch {
        /* ignore */
      }
    })
    ws.on('close', (code, reason) => {
      this.closeResolve({ code, reason: reason.toString() })
    })
  }

  static connect(port: number): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      const client = new TestClient(ws)
      ws.once('open', () => resolve(client))
      ws.once('error', reject)
    })
  }

  sendRaw(text: string): void {
    this.ws.send(text)
  }

  send(type: string, data: Record<string, unknown> = {}, id?: string): string {
    idCounter += 1
    const msgId = id ?? `c_${idCounter}`
    this.ws.send(
      JSON.stringify({ v: 1, id: msgId, reply_to: null, type, ts: Date.now(), data })
    )
    return msgId
  }

  sendBinary(): void {
    this.ws.send(Buffer.from([1, 2, 3]))
  }

  async waitFor(
    predicate: (event: AnyEnvelope) => boolean,
    timeoutMs = 3000
  ): Promise<AnyEnvelope> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const index = this.events.findIndex(predicate)
      if (index >= 0) return this.events.splice(index, 1)[0]
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(
      `等待事件超时；已收到：${JSON.stringify(this.events.map((item) => item.type))}`
    )
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  process.env.PET_DATA_DIR = path.join(tmpRoot, 'data')

  // ------------------------------------------------------------ 配置快照 / patch / test_llm

  await check('SettingsService：快照包含完整配置段且 key 只回掩码', async () => {
    const dir = freshDir()
    const configPath = writeTestConfig(dir)
    process.env.PET_DATA_DIR = path.join(dir, 'data')
    clearKeyringCache()
    writeSecretFile('sk-default-key-12345678')
    writeSecretFile('sk-p2-key-87654321', 'p2')
    const service = new SettingsService({ configPath, secrets: noKeyringRead })
    const snapshot = (await service.snapshot()) as Record<string, any>
    for (const section of [
      'llm',
      'embedding',
      'pet',
      'voice',
      'behavior',
      'memory',
      'files',
      'reminders',
      'search',
      'agent'
    ]) {
      assert.ok(section in snapshot, `缺少配置段 ${section}`)
    }
    assert.equal(snapshot.llm.api_key, 'sk-****5678')
    assert.equal(snapshot.llm.key, 'sk-****5678')
    assert.equal(snapshot.llm.profiles[0].api_key, 'sk-****5678')
    assert.equal(snapshot.llm.profiles[1].api_key, 'sk-****4321')
    assert.equal(snapshot.pet.name, '小兔')
    assert.equal(snapshot.behavior.quiet_hours.length, 0)
  })

  await check('SettingsService：patch 校验/写回保留注释/非法字段拒绝', async () => {
    const dir = freshDir()
    const configPath = writeTestConfig(dir)
    process.env.PET_DATA_DIR = path.join(dir, 'data')
    const service = new SettingsService({ configPath, secrets: noKeyringRead })
    const workspace = path.join(dir, 'ws')
    fs.mkdirSync(workspace)
    const snapshot = (await service.applyPatch({
      pet: { name: '小新' },
      behavior: { quiet_hours: ['23:00-07:00'], idle_min_seconds: 5.5 },
      agent: { thinking_level: 'max', default_workspace: workspace },
      files: { max_chars: 30_000 }
    })) as Record<string, any>
    assert.equal(snapshot.pet.name, '小新')
    assert.deepEqual(snapshot.behavior.quiet_hours, ['23:00-07:00'])
    assert.equal(snapshot.behavior.idle_min_seconds, 5.5)
    assert.equal(snapshot.agent.thinking_level, 'max')
    assert.equal(snapshot.agent.default_workspace, workspace)
    assert.equal(snapshot.files.max_chars, 30_000)
    const cfg = loadConfig(configPath)
    assert.equal(cfg.pet.name, '小新')
    assert.equal(cfg.agent.thinking_level, 'max')
    assert.equal(cfg.files.max_chars, 30_000)
    const text = fs.readFileSync(configPath, 'utf-8')
    assert.match(text, /# 自定义文件头注释/)
    assert.match(text, /# 免打扰时段/)
    assert.match(text, /\[custom\]\nkeep_me = "yes"/)

    await assert.rejects(
      service.applyPatch({ embedding: { mode: 'custom' } }),
      (err: unknown) =>
        err instanceof ConfigInvalidError && err.message.includes('不支持的配置项')
    )
    await assert.rejects(
      service.applyPatch({ pet: { nope: 1 } }),
      (err: unknown) =>
        err instanceof ConfigInvalidError && err.message.includes('不支持的字段')
    )
    await assert.rejects(
      service.applyPatch({ files: { max_chars: 500 } }),
      (err: unknown) => err instanceof ConfigInvalidError
    )
    await assert.rejects(
      service.applyPatch({ behavior: { quiet_hours: ['25:00-07:00'] } }),
      (err: unknown) => err instanceof ConfigInvalidError
    )
    await assert.rejects(
      service.applyPatch({ agent: { default_workspace: path.join(dir, 'missing') } }),
      (err: unknown) =>
        err instanceof ConfigInvalidError && err.message.includes('不存在')
    )
  })

  await check('SettingsService：key 写入 keyring / 掩码回显不写 / 删档案清 key / 切档案', async () => {
    const dir = freshDir()
    const configPath = writeTestConfig(dir)
    process.env.PET_DATA_DIR = path.join(dir, 'data')
    const writes: Array<{ username: string; key: string | null }> = []
    const keyringStore = new Map<string, string>()
    const service = new SettingsService({
      configPath,
      secrets: {
        env: {},
        platform: 'linux',
        keyringReadImpl: async (username) => keyringStore.get(username) ?? null
      },
      secretWrites: {
        platform: 'linux',
        keyringWriteImpl: async (username, key) => {
          writes.push({ username, key })
          if (key === null) keyringStore.delete(username)
          else keyringStore.set(username, key)
          return true
        }
      }
    })
    const snapshot = (await service.applyPatch({
      llm: { api_key: 'sk-new-key-99999999' }
    })) as Record<string, any>
    assert.deepEqual(writes, [{ username: 'llm_api_key', key: 'sk-new-key-99999999' }])
    assert.equal(snapshot.llm.api_key, 'sk-****9999')

    await service.applyPatch({ key: 'sk-****9999' })
    assert.equal(writes.length, 1) // 掩码回显不修改

    const switched = (await service.applyPatch({
      llm: { active_profile: 'p2' }
    })) as Record<string, any>
    assert.equal(switched.llm.active_profile, 'p2')
    assert.equal(switched.llm.model, 'qwen-plus')
    assert.equal(switched.llm.base_url, 'http://192.168.0.8:3000/v1')

    // 删除 p2 档案 → 清理其 key
    await service.applyPatch({
      llm: {
        active_profile: 'default',
        profiles: [
          {
            id: 'default',
            name: '默认配置',
            base_url: 'https://mock.example/v1',
            model: 'mock-model'
          }
        ]
      }
    })
    assert.ok(
      writes.some((item) => item.username === 'llm_api_key:p2' && item.key === null),
      '应删除被移除档案的 key'
    )
    const cfg = loadConfig(configPath)
    assert.equal(cfg.llm.profiles.length, 1)
    assert.equal(cfg.llm.active_profile, 'default')
  })

  await check('SettingsService：test_llm 探针（成功/模型列表/401/网络/超时/无 key）', async () => {
    const dir = freshDir()
    const configPath = writeTestConfig(dir)
    process.env.PET_DATA_DIR = path.join(dir, 'data')
    clearKeyringCache()
    writeSecretFile('sk-default-key-12345678')
    const calls: Array<{ url: string; auth?: string }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      calls.push({ url, auth: headers.Authorization })
      if (url.endsWith('/chat/completions')) {
        return new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    const service = new SettingsService({ configPath, secrets: noKeyringRead, fetchImpl })
    const result = await service.testLlm({ base_url: '', model: '', key: null })
    assert.equal(result.ok, true)
    assert.equal(result.message, '连接成功（model=mock-model）')
    assert.deepEqual(result.models, ['m1', 'm2'])
    assert.equal(calls[0].url, 'https://mock.example/v1/chat/completions')
    assert.equal(calls[0].auth, 'Bearer sk-default-key-12345678')

    const svc401 = new SettingsService({
      configPath,
      secrets: noKeyringRead,
      fetchImpl: (async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })) as unknown as typeof fetch
    })
    const r401 = await svc401.testLlm({ key: 'sk-bad-key-999999' })
    assert.equal(r401.ok, false)
    assert.match(r401.message, /API key 无效或无权限（401）/)
    assert.equal(r401.models, undefined)

    const svcNet = new SettingsService({
      configPath,
      secrets: noKeyringRead,
      fetchImpl: (async () => {
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch
    })
    const rNet = await svcNet.testLlm({ key: 'sk-key-123456789' })
    assert.equal(rNet.ok, false)
    assert.equal(rNet.message, '无法连接 LLM 服务，请检查网络与服务地址')

    const svcTimeout = new SettingsService({
      configPath,
      secrets: noKeyringRead,
      fetchImpl: (async () => {
        const err = new Error('slow')
        err.name = 'TimeoutError'
        throw err
      }) as unknown as typeof fetch
    })
    const rTimeout = await svcTimeout.testLlm({ key: 'sk-key-123456789' })
    assert.equal(rTimeout.ok, false)
    assert.equal(rTimeout.message, '请求超时（10s），请检查网络或稍后重试')

    // 没 key（清掉文件且 env/keyring 都无）
    const dir2 = freshDir()
    process.env.PET_DATA_DIR = path.join(dir2, 'data')
    const configPath2 = writeTestConfig(dir2)
    const svcNoKey = new SettingsService({
      configPath: configPath2,
      secrets: noKeyringRead,
      fetchImpl
    })
    const rNoKey = await svcNoKey.testLlm({})
    assert.equal(rNoKey.ok, false)
    assert.equal(rNoKey.message, '未配置 LLM API key，请在设置中填写后再试')
  })

  // ------------------------------------------------------------ 历史 / 会话 / 画像存储

  await check('HistoryStore/SessionManager：落库、标题生成、恢复、删除与宠物会话', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const history = new HistoryStore(db)
    const sessions = new SessionManager(history)

    const session = await sessions.start()
    assert.ok(session.id.length > 0)
    const m1 = await session.appendMessage('user', '📎 附件行\n第一行用户消息内容非常非常非常非常非常非常非常非常长超过三十个字应该被截断')
    assert.ok(m1 !== null)
    await session.appendMessage('assistant', '回复一', { emotion: 'happy' })
    await session.appendMessage('user', '第二句用户消息')
    const meta = await history.getSession(session.id)
    assert.equal(meta?.title, titleFromText('📎 附件行\n第一行用户消息内容非常非常非常非常非常非常非常非常长超过三十个字应该被截断'))
    assert.ok((meta?.title ?? '').endsWith('…'))
    assert.equal((meta?.title ?? '').length, 31)

    // 新 SessionManager 从库恢复
    const restored = await new SessionManager(history).start(session.id)
    assert.deepEqual(
      restored.recentMessages().map((m) => m.role),
      ['user', 'assistant', 'user']
    )
    assert.deepEqual(
      restored.recentMessages().map((m) => m.content),
      [
        '📎 附件行\n第一行用户消息内容非常非常非常非常非常非常非常非常长超过三十个字应该被截断',
        '回复一',
        '第二句用户消息'
      ]
    )

    // 删除单条消息并重载上下文
    const msgs = await history.recentMessages(session.id, 20)
    const assistantMsg = msgs.find((m) => m.role === 'assistant')!
    assert.equal(await history.deleteMessage(session.id, assistantMsg.id), true)
    assert.equal(await history.deleteMessage('other-session', assistantMsg.id), false)
    await restored.reloadHistory()
    assert.deepEqual(
      restored.recentMessages().map((m) => m.role),
      ['user', 'user']
    )

    // 对话列表：宠物会话置顶；空会话不出现
    const empty = await sessions.start('empty-session')
    void empty
    const list = await history.listConversations()
    assert.equal(list[0].id, PET_SESSION_ID)
    assert.equal(list[0].kind, 'pet')
    assert.equal(list[0].title, PET_SESSION_TITLE)
    assert.ok(list.some((item) => item.id === session.id))
    assert.ok(!list.some((item) => item.id === 'empty-session'))

    // 改名：宠物会话拒绝；普通会话成功；删除
    assert.equal(await history.renameSession(PET_SESSION_ID, '随便改'), false)
    assert.equal(await history.renameSession(session.id, '新标题'), true)
    assert.equal((await history.getSession(session.id))?.title, '新标题')
    assert.equal(await history.deleteSession(PET_SESSION_ID), false)
    assert.equal(await history.deleteSession(session.id), true)
    assert.equal(await history.deleteSession(session.id), false)
    assert.equal(await history.sessionExists(session.id), false)
    assert.equal(await history.messageCount(session.id), 0)

    // 宠物会话 title 固定 + 补录去重
    const petSession = await sessions.start(PET_SESSION_ID)
    await petSession.appendMessage('assistant', '本地提问')
    assert.equal(await petSession.hasMessage('assistant', '本地提问'), true)
    await db.close()
  })

  await check('ProfileStore：读写、排序与删除', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new ProfileStore(db)
    await store.set('称呼', '小明', 1000)
    await store.set('城市', '杭州', 2000)
    assert.equal(await store.get('称呼'), '小明')
    const all = await store.all()
    assert.deepEqual(
      all.map((item) => item.key),
      ['城市', '称呼']
    )
    await store.set('称呼', '小红', 3000)
    assert.equal(await store.get('称呼'), '小红')
    assert.equal(await store.count(), 2)
    assert.equal(await store.delete('城市'), true)
    assert.equal(await store.delete('城市'), false)
    assert.equal(await store.count(), 1)
    await db.close()
  })

  // ------------------------------------------------------------ WS 服务集成

  const wsDir = freshDir()
  const wsConfigPath = writeTestConfig(wsDir)
  const wsDbPath = path.join(wsDir, 'pet.db')
  process.env.PET_DATA_DIR = path.join(wsDir, 'data')
  clearKeyringCache()
  writeSecretFile('sk-ws-secret-12345678')
  {
    const seedDb = await LocalDatabase.open(wsDbPath)
    const seedHistory = new HistoryStore(seedDb)
    await seedHistory.ensurePetSession()
    await seedHistory.appendMessage(PET_SESSION_ID, 'assistant', '欢迎回来')
    await seedHistory.createSession('conv1')
    await seedHistory.appendMessage('conv1', 'user', '第一句用户话')
    await seedHistory.appendMessage('conv1', 'assistant', '回复1')
    const seedProfile = new ProfileStore(seedDb)
    await seedProfile.set('称呼', '小明')
    await seedDb.close()
  }

  const llmCalls: Array<{ url: string; auth: string | null }> = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    llmCalls.push({ url, auth: headers.Authorization ?? null })
    if (url.endsWith('/chat/completions')) {
      return new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'mock-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch

  const server = new LocalServer({
    token: 'test-token',
    appVersion: '9.9.9',
    dbPath: wsDbPath,
    configPath: wsConfigPath,
    fetchImpl: mockFetch,
    secretDeps: noKeyringRead,
    secretWriteDeps: {
      platform: 'linux',
      keyringWriteImpl: async () => true
    }
  })
  const ready = await server.start()
  assert.ok(ready.port > 0)
  assert.equal(ready.token, 'test-token')

  await check('WS：hello 前必须鉴权（HELLO_REQUIRED）', async () => {
    const client = await TestClient.connect(ready.port)
    const id = client.send('ping', {})
    const err = await client.waitFor((ev) => ev.type === 'error' && ev.reply_to === id)
    assert.equal(err.data.code, 'HELLO_REQUIRED')
    assert.equal(err.data.message, '请先发送 hello 完成鉴权')
    client.close()
  })

  await check('WS：错误 token / 协议版本不匹配均 fatal 关闭 1008', async () => {
    const c1 = await TestClient.connect(ready.port)
    const h1 = c1.send('hello', {
      token: 'wrong',
      protocol_version: 1,
      app_version: '1.0.0',
      client_role: 'pet'
    })
    const ack1 = await c1.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === h1)
    assert.equal(ack1.data.ok, false)
    assert.equal(ack1.data.server_version, '9.9.9')
    const err1 = await c1.waitFor((ev) => ev.type === 'error' && ev.reply_to === h1)
    assert.equal(err1.data.code, 'AUTH_FAILED')
    assert.equal(err1.data.fatal, true)
    assert.equal((await c1.closed).code, 1008)

    const c2 = await TestClient.connect(ready.port)
    const h2 = c2.send('hello', { token: 'test-token', protocol_version: 2, app_version: '1.0.0' })
    const ack2 = await c2.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === h2)
    assert.equal(ack2.data.ok, false)
    const err2 = await c2.waitFor((ev) => ev.type === 'error' && ev.reply_to === h2)
    assert.equal(err2.data.code, 'VERSION_MISMATCH')
    assert.equal(err2.data.fatal, true)
    assert.equal((await c2.closed).code, 1008)
  })

  await check('WS：非法 JSON / 未知类型 / 未实现事件 / 二进制帧 / 缺字段校验', async () => {
    const client = await TestClient.connect(ready.port)
    client.sendRaw('{bad json')
    const bad = await client.waitFor((ev) => ev.type === 'error' && ev.data.code === 'BAD_MESSAGE')
    assert.match(String(bad.data.message), /JSON 解析失败/)

    const helloId = client.send('hello', {
      token: 'test-token',
      protocol_version: 1,
      app_version: '1.0.0',
      client_role: 'pet'
    })
    const ack = await client.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === helloId)
    assert.equal(ack.data.ok, true)
    assert.equal(ack.data.session_id, PET_SESSION_ID)

    client.send('not_a_real_type', {})
    const unknownErr = await client.waitFor(
      (ev) => ev.type === 'error' && ev.data.code === 'UNKNOWN_TYPE'
    )
    assert.equal(unknownErr.reply_to, null)

    const notImplId = client.send('memory_book_list', {})
    const notImpl = await client.waitFor((ev) => ev.type === 'error' && ev.reply_to === notImplId)
    assert.equal(notImpl.data.code, 'NOT_IMPLEMENTED')
    assert.equal(notImpl.data.message, '事件类型 memory_book_list 尚未实现')

    // 阶段 2a 占位：env_update 静默忽略、get_reminders 回空快照（不报 NOT_IMPLEMENTED）
    client.send('env_update', { pet_state: 'idle' })
    const remindersId = client.send('get_reminders', {})
    const reminders = await client.waitFor(
      (ev) => ev.type === 'reminders' && ev.reply_to === remindersId
    )
    assert.deepEqual(reminders.data, {
      items: [],
      unread_count: 0,
      pending: [],
      pending_count: 0
    })

    client.send('rename_conversation', { id: 'conv1' })
    const badData = await client.waitFor(
      (ev) => ev.type === 'error' && ev.data.code === 'BAD_MESSAGE'
    )
    assert.equal(badData.reply_to, null)

    client.sendBinary()
    const binaryErr = await client.waitFor(
      (ev) => ev.type === 'error' && ev.data.message === '二进制帧（音频）尚未实现'
    )
    assert.equal(binaryErr.data.code, 'NOT_IMPLEMENTED')
    client.close()
  })

  await check('WS：信封版本错误 fatal 关闭 1002', async () => {
    const client = await TestClient.connect(ready.port)
    client.sendRaw(
      JSON.stringify({ v: 2, id: 'c_badver', reply_to: null, type: 'hello', ts: Date.now(), data: {} })
    )
    const err = await client.waitFor((ev) => ev.type === 'error' && ev.data.code === 'VERSION_MISMATCH')
    assert.equal(err.data.fatal, true)
    assert.equal((await client.closed).code, 1002)
  })

  await check('WS：hello→ping→历史/对话列表/改名/删除消息/补录/删除对话', async () => {
    const client = await TestClient.connect(ready.port)
    const helloId = client.send('hello', {
      token: 'test-token',
      protocol_version: 1,
      app_version: '1.0.0',
      client_role: 'pet'
    })
    const ack = await client.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === helloId)
    assert.equal(ack.data.ok, true)

    const pingId = client.send('ping', {})
    const pong = await client.waitFor((ev) => ev.type === 'pong' && ev.reply_to === pingId)
    assert.deepEqual(pong.data, {})

    // 历史回填
    const histId = client.send('load_history', {})
    const hist = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === histId)
    assert.equal(hist.data.session_id, PET_SESSION_ID)
    assert.ok(
      (hist.data.messages as Array<{ content: string }>).some((m) => m.content === '欢迎回来')
    )

    const hist2Id = client.send('load_history', { session_id: 'conv1', limit: 1 })
    const hist2 = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === hist2Id)
    assert.equal(hist2.data.session_id, 'conv1')
    assert.equal((hist2.data.messages as unknown[]).length, 1)
    assert.equal((hist2.data.messages as Array<{ content: string }>)[0].content, '回复1')

    // 对话列表
    const listId = client.send('list_conversations', {})
    const list = await client.waitFor((ev) => ev.type === 'conversations' && ev.reply_to === listId)
    const items = list.data.items as Array<Record<string, unknown>>
    assert.equal(items[0].id, PET_SESSION_ID)
    assert.equal(items[0].kind, 'pet')
    assert.equal(items[0].title, PET_SESSION_TITLE)
    const conv1 = items.find((item) => item.id === 'conv1')
    assert.ok(conv1)
    assert.equal(conv1!.title, '第一句用户话')
    assert.equal(conv1!.message_count, 2)
    assert.equal(conv1!.kind, 'chat')

    // 改名
    const renameId = client.send('rename_conversation', { id: 'conv1', title: ' 新名字 ' })
    const renamed = await client.waitFor(
      (ev) => ev.type === 'conversation_renamed' && ev.reply_to === renameId
    )
    assert.deepEqual(renamed.data, { id: 'conv1', title: '新名字', ok: true })
    const renamePetId = client.send('rename_conversation', { id: PET_SESSION_ID, title: '宠物改名' })
    const renamedPet = await client.waitFor(
      (ev) => ev.type === 'conversation_renamed' && ev.reply_to === renamePetId
    )
    assert.equal(renamedPet.data.ok, false)

    // 删除单条消息
    const hist3Id = client.send('load_history', { session_id: 'conv1' })
    const hist3 = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === hist3Id)
    const msgs = hist3.data.messages as Array<{ id: number }>
    const delMsgId = client.send('delete_message', { id: msgs[0].id, session_id: 'conv1' })
    const deletedMsg = await client.waitFor(
      (ev) => ev.type === 'message_deleted' && ev.reply_to === delMsgId
    )
    assert.equal(deletedMsg.data.ok, true)
    assert.equal(deletedMsg.data.id, msgs[0].id)
    const hist4Id = client.send('load_history', { session_id: 'conv1' })
    const hist4 = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === hist4Id)
    assert.equal((hist4.data.messages as unknown[]).length, 1)
    const delBadId = client.send('delete_message', { id: 999999, session_id: 'conv1' })
    const deletedBad = await client.waitFor(
      (ev) => ev.type === 'message_deleted' && ev.reply_to === delBadId
    )
    assert.equal(deletedBad.data.ok, false)

    // 补录本地气泡台词（重复只记一条）
    client.send('note_assistant_message', { text: '本地气泡台词' })
    client.send('note_assistant_message', { text: '本地气泡台词' })
    await new Promise((resolve) => setTimeout(resolve, 250))
    const hist5Id = client.send('load_history', { session_id: PET_SESSION_ID })
    const hist5 = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === hist5Id)
    const petMsgs = hist5.data.messages as Array<{ role: string; content: string }>
    assert.equal(
      petMsgs.filter((m) => m.role === 'assistant' && m.content === '本地气泡台词').length,
      1
    )

    // 删除对话
    const delConvId = client.send('delete_conversation', { id: 'conv1' })
    const delConv = await client.waitFor(
      (ev) => ev.type === 'conversation_deleted' && ev.reply_to === delConvId
    )
    assert.deepEqual(delConv.data, { id: 'conv1', ok: true })
    const delPetId = client.send('delete_conversation', { id: PET_SESSION_ID })
    const delPet = await client.waitFor(
      (ev) => ev.type === 'conversation_deleted' && ev.reply_to === delPetId
    )
    assert.equal(delPet.data.ok, false)
    client.close()
  })

  await check('WS：get_profile / get_config / set_config / test_llm', async () => {
    const client = await TestClient.connect(ready.port)
    const helloId = client.send('hello', {
      token: 'test-token',
      protocol_version: 1,
      app_version: '1.0.0',
      client_role: 'settings'
    })
    await client.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === helloId)

    const profileId = client.send('get_profile', {})
    const profile = await client.waitFor((ev) => ev.type === 'profile' && ev.reply_to === profileId)
    assert.deepEqual(profile.data, { has_name: true, name: '小明', memory_enabled: true })

    const configId = client.send('get_config', {})
    const config = await client.waitFor((ev) => ev.type === 'config' && ev.reply_to === configId)
    const cfgData = config.data as Record<string, any>
    assert.equal(cfgData.llm.api_key, 'sk-****5678')
    assert.equal(cfgData.pet.name, '小兔')
    assert.ok('behavior' in cfgData)
    assert.ok(!JSON.stringify(config).includes('sk-ws-secret-12345678'))

    const setOkId = client.send('set_config', {
      patch: { pet: { name: '小新' }, agent: { thinking_level: 'low' } }
    })
    const setOk = await client.waitFor((ev) => ev.type === 'config' && ev.reply_to === setOkId)
    assert.equal((setOk.data as Record<string, any>).pet.name, '小新')
    assert.equal((setOk.data as Record<string, any>).agent.thinking_level, 'low')
    assert.equal(loadConfig(wsConfigPath).pet.name, '小新')
    assert.match(fs.readFileSync(wsConfigPath, 'utf-8'), /# 自定义文件头注释/)

    const setBadId = client.send('set_config', { patch: { bogus: {} } })
    const setBad = await client.waitFor((ev) => ev.type === 'error' && ev.reply_to === setBadId)
    assert.equal(setBad.data.code, 'CONFIG_INVALID')
    assert.match(String(setBad.data.message), /不支持的配置项/)

    const testId = client.send('test_llm', { base_url: '', model: '', key: null })
    const testResult = await client.waitFor(
      (ev) => ev.type === 'llm_test_result' && ev.reply_to === testId
    )
    assert.equal(testResult.data.ok, true)
    assert.equal(testResult.data.message, '连接成功（model=mock-model）')
    assert.deepEqual(testResult.data.models, ['mock-model'])
    assert.ok(llmCalls.some((call) => call.url === 'https://mock.example/v1/chat/completions'))
    assert.equal(
      llmCalls.find((call) => call.url === 'https://mock.example/v1/chat/completions')?.auth,
      'Bearer sk-ws-secret-12345678'
    )
    client.close()
  })

  await server.stop()

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.ws 全部通过（${passed} 项）`)
}

void main()
