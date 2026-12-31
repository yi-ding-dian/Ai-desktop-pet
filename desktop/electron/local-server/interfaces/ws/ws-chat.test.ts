/**
 * local-server 阶段 2b WS 连接级对话自测（npm run test:chat-ws）：
 * user_message → 事件流（message_saved/reply_start/token/emotion/reply_end/state）→ 落库与历史；
 * interrupt 打断（reply_end interrupted + 半截落库 + idle）；mock SSE 网关，不联网。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { LocalServer } from '../../server'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-ws-chat-'))

const CONFIG_TEXT = `[llm]
base_url = "https://mock.example/v1"
model = "mock-model"
active_profile = "default"
temperature = 0.8
max_tokens = 768
context_tokens = 100000

[[llm.profiles]]
id = "default"
name = "默认配置"
base_url = "https://mock.example/v1"
model = "mock-model"

[voice]
enabled = false
provider = "edge"
voice = "zh-CN-XiaoxiaoNeural"

[memory]
enabled = false
idle_seconds = 300
check_interval_seconds = 15

[search]
enabled = false
`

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
  log: AnyEnvelope[] = []

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      try {
        const envelope = JSON.parse(raw.toString('utf-8')) as AnyEnvelope
        this.events.push(envelope)
        this.log.push(envelope)
      } catch {
        /* ignore */
      }
    })
  }

  reset(): void {
    this.events = []
    this.log = []
  }

  static connect(port: number): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      const client = new TestClient(ws)
      ws.once('open', () => resolve(client))
      ws.once('error', reject)
    })
  }

  send(type: string, data: Record<string, unknown> = {}): string {
    idCounter += 1
    const id = `c_${idCounter}`
    this.ws.send(JSON.stringify({ v: 1, id, reply_to: null, type, ts: Date.now(), data }))
    return id
  }

  async waitFor(
    predicate: (event: AnyEnvelope) => boolean,
    timeoutMs = 5000
  ): Promise<AnyEnvelope> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const index = this.events.findIndex(predicate)
      if (index >= 0) return this.events.splice(index, 1)[0]
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`等待事件超时；已收到：${JSON.stringify(this.events.map((e) => e.type))}`)
  }

  allOfType(type: string): AnyEnvelope[] {
    return this.events.filter((e) => e.type === type)
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

function sseLine(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

function delayedSse(
  chunks: Array<{ text?: string; delayMs?: number; finish?: boolean; usage?: boolean }>,
  signal?: AbortSignal
): Response {
  const encoder = new TextEncoder()
  let timer: NodeJS.Timeout | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let index = 0
      const abortError = (): Error => {
        const err = new Error('aborted')
        err.name = 'AbortError'
        return err
      }
      const onAbort = (): void => {
        if (timer) clearTimeout(timer)
        try {
          controller.error(abortError())
        } catch {
          /* ignore */
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const step = (): void => {
        if (signal?.aborted) return
        if (index >= chunks.length) {
          try {
            controller.close()
          } catch {
            /* ignore */
          }
          return
        }
        const chunk = chunks[index]
        index += 1
        if (chunk.finish) {
          controller.enqueue(
            encoder.encode(
              sseLine({ choices: [{ delta: {}, finish_reason: 'stop' }] })
            )
          )
          if (chunk.usage) {
            controller.enqueue(
              encoder.encode(
                sseLine({
                  choices: [],
                  usage: { prompt_tokens: 50, completion_tokens: 10 }
                })
              )
            )
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          step()
          return
        }
        controller.enqueue(encoder.encode(sseLine({ choices: [{ delta: { content: chunk.text ?? '' } }] })))
        timer = setTimeout(step, chunk.delayMs ?? 1)
      }
      step()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

async function main(): Promise<void> {
  const dir = path.join(tmpRoot, 'data')
  fs.mkdirSync(dir, { recursive: true })
  const configPath = path.join(dir, 'config.toml')
  fs.writeFileSync(configPath, CONFIG_TEXT, 'utf-8')
  const dbPath = path.join(dir, 'pet.db')
  let scenario: 'normal' | 'slow' = 'normal'
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const signal = init?.signal ?? undefined
    if (url.endsWith('/chat/completions')) {
      if (scenario === 'slow') {
        return delayedSse(
          [
            { text: '半截', delayMs: 5 },
            { text: '继续中', delayMs: 300 },
            { text: '结束', delayMs: 300 },
            { finish: true, usage: true }
          ],
          signal
        )
      }
      return delayedSse([
        { text: '你好<emo:hap', delayMs: 1 },
        { text: 'py>！', delayMs: 1 },
        { finish: true, usage: true }
      ])
    }
    return new Response('{}', { status: 404 })
  }) as typeof fetch

  const server = new LocalServer({
    token: 'chat-token',
    appVersion: '9.9.9',
    dbPath,
    configPath,
    fetchImpl,
    secretDeps: {
      env: { PET_LLM_KEY: 'sk-mock-key-123456' },
      platform: 'linux',
      keyringReadImpl: async () => null
    },
    secretWriteDeps: {
      platform: 'linux',
      keyringWriteImpl: async () => true
    }
  })
  const ready = await server.start()

  const client = await TestClient.connect(ready.port)
  const helloId = client.send('hello', {
    token: 'chat-token',
    protocol_version: 1,
    app_version: '1.0.0',
    client_role: 'pet'
  })
  const ack = await client.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === helloId)
  assert.equal(ack.data.ok, true)
  assert.equal(ack.data.session_id, 'pet-primary')

  await check('WS 对话：user_message → 流式事件序列/落库/history 回填', async () => {
    scenario = 'normal'
    client.reset()
    client.send('user_message', { text: '你好', client_id: 'local-1' })
    const replyEnd = await client.waitFor((ev) => ev.type === 'reply_end')
    assert.equal(replyEnd.data.session_id, 'pet-primary')
    assert.equal(replyEnd.data.full_text, '你好！')
    assert.equal(replyEnd.data.interrupted, undefined)
    const stats = replyEnd.data.stats as Record<string, number>
    assert.equal(stats.calls, 1)
    assert.equal(stats.input, 50)
    assert.equal(stats.output, 10)
    const idle = await client.waitFor(
      (ev) => ev.type === 'state' && ev.data.state === 'idle'
    )
    assert.equal(idle.data.session_id, 'pet-primary')

    const types = client.log.map((ev) => ev.type)
    assert.equal(types[0], 'state')
    assert.equal(client.log[0].data.state, 'thinking')
    const replyStartIndex = types.indexOf('reply_start')
    const savedIndexes = types
      .map((type, index) => (type === 'message_saved' ? index : -1))
      .filter((index) => index >= 0)
    assert.equal(savedIndexes.length, 2)
    // 先落用户消息，再 reply_start
    assert.ok(savedIndexes[0] < replyStartIndex)
    const savedUser = client.log[savedIndexes[0]]
    assert.equal(savedUser.data.role, 'user')
    assert.equal(savedUser.data.client_id, 'local-1')
    assert.equal(savedUser.data.session_id, 'pet-primary')
    const replyStart = client.log[replyStartIndex]
    const messageId = String(replyStart.data.message_id)
    const replyEndLogIndex = client.log.indexOf(replyEnd)
    assert.ok(savedIndexes[1] < replyEndLogIndex)
    const savedAssistant = client.log[savedIndexes[1]]
    assert.equal(savedAssistant.data.role, 'assistant')
    assert.equal(savedAssistant.data.client_id, messageId)
    // token 拼接与情绪
    const tokens = client.log.filter((ev) => ev.type === 'token')
    assert.equal(tokens.map((ev) => ev.data.text).join(''), '你好！')
    assert.equal(tokens.every((ev) => ev.data.message_id === messageId), true)
    assert.equal(tokens.every((ev) => ev.data.session_id === 'pet-primary'), true)
    const emotions = client.log.filter((ev) => ev.type === 'emotion')
    assert.equal(emotions.map((ev) => ev.data.emotion).join(','), 'happy')
    assert.ok(types.indexOf('reply_end') < types.lastIndexOf('state'))

    // history 回填（DB 持久化与情绪）
    const histId = client.send('load_history', {})
    const hist = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === histId)
    const messages = hist.data.messages as Array<{
      role: string
      content: string
      emotion: string | null
    }>
    assert.deepEqual(
      messages.map((m) => [m.role, m.content]),
      [
        ['user', '你好'],
        ['assistant', '你好！']
      ]
    )
    assert.equal(messages[1].emotion, 'happy')
  })

  await check('WS 对话：interrupt 打断 → reply_end(interrupted) + 半截落库 + idle', async () => {
    scenario = 'slow'
    client.reset()
    client.send('user_message', { text: '讲长一点', client_id: 'local-2' })
    // 等到首 token
    const firstToken = await client.waitFor((ev) => ev.type === 'token')
    assert.equal(firstToken.data.text, '半截')
    assert.equal(firstToken.data.session_id, 'pet-primary')
    client.send('interrupt', { session_id: 'pet-primary' })
    const replyEnd = await client.waitFor((ev) => ev.type === 'reply_end')
    assert.equal(replyEnd.data.interrupted, true)
    assert.ok(String(replyEnd.data.full_text).startsWith('半截'))
    await client.waitFor((ev) => ev.type === 'state' && ev.data.state === 'idle')
    const histId = client.send('load_history', {})
    const hist = await client.waitFor((ev) => ev.type === 'history' && ev.reply_to === histId)
    const messages = hist.data.messages as Array<{ role: string; content: string }>
    assert.equal(messages[messages.length - 1].role, 'assistant')
    assert.ok(messages[messages.length - 1].content.startsWith('半截'))
    assert.equal(messages.filter((m) => m.role === 'user').length, 2)
  })

  client.close()
  await server.stop()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.chat-ws 全部通过（${passed} 项）`)
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
