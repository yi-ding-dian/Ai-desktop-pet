/**
 * local-server 阶段 2b 离线自测（npm run test:chat）：
 * 情绪解析、分句、LLM 流式客户端、提示词/记忆注入、记忆存储/提取/后台服务、
 * 对话流水线（事件顺序/工具/附件/搜索续写/打断/语音）、记忆本占位无。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LocalDatabase } from '../../shared/db'
import { defaultConfig, type AppConfigData } from '../../shared/config'
import { EmotionTagParser, EMOTION_VALUES } from '../../modules/chat/emotion'
import { SentenceSplitter } from '../../modules/voice/splitter'
import {
  estimateCost,
  isPeakTime,
  priceForModel,
  contextWindowForModel
} from '../../modules/chat/pricing'
import { PromptBuilder, TEACHING_HINT, insertSystemHints, isSpeakable, storedUserText } from '../../modules/chat/prompts'
import { ChatPipeline } from '../../modules/chat/pipeline'
import { SessionManager } from '../../modules/chat/session'
import { HistoryStore } from '../../modules/chat/history'
import {
  LlmError,
  type ChatMessage,
  type Chunk,
  type LLMProvider,
  type ReplySink,
  type TokenUsage
} from '../../modules/chat/types'
import { StreamRunner } from '../../modules/chat/stream'
import {
  FALLBACK_ACK,
  matchDirectiveSpec,
  resetToolsSupportState,
  toolsUnsupported
} from '../../modules/chat/tool-orchestrator'
import { OpenAICompatProvider, createProviderFromConfig } from '../../modules/llm/client'
import { buildDefaultRegistry, type SearchServiceLike } from '../../modules/tools/builtin'
import { ToolRegistry } from '../../modules/tools/registry'
import { matchDirective, matchForcedTool } from '../../modules/tools/directives'
import { MemoryStore, similarity, extractKeywords } from '../../modules/memory/store'
import { parseExtraction, MemoryExtractor, formatTranscript } from '../../modules/memory/extractor'
import { MemoryService } from '../../modules/memory/memory-service'
import { ProfileStore } from '../../modules/memory/profile'
import { VoiceOut } from '../../modules/voice/voice-out'
import { TtsError, type TTSProvider } from '../../modules/voice/tts'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-chat-core-'))
let caseIndex = 0
function freshDir(): string {
  caseIndex += 1
  const dir = path.join(tmpRoot, `case-${caseIndex}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class FakeSink implements ReplySink {
  events: Array<{ type: string; data: Record<string, unknown> }> = []
  binaryFrames: Buffer[] = []

  private push(type: string, data: Record<string, unknown>): void {
    this.events.push({ type, data })
  }
  types(): string[] {
    return this.events.map((item) => item.type)
  }
  dataOf(type: string): Array<Record<string, unknown>> {
    return this.events.filter((item) => item.type === type).map((item) => item.data)
  }
  async state(state: string): Promise<void> {
    this.push('state', { state })
  }
  async replyStart(messageId: string): Promise<void> {
    this.push('reply_start', { message_id: messageId })
  }
  async messageSaved(clientId: string, dbId: number, role: string): Promise<void> {
    this.push('message_saved', { client_id: clientId, db_id: dbId, role })
  }
  async reasoning(messageId: string, text: string): Promise<void> {
    this.push('reasoning', { message_id: messageId, text })
  }
  async token(messageId: string, text: string): Promise<void> {
    this.push('token', { message_id: messageId, text })
  }
  async sentence(messageId: string, index: number, text: string): Promise<void> {
    this.push('sentence', { message_id: messageId, index, text })
  }
  async emotion(messageId: string, emotion: string, intensity: number): Promise<void> {
    this.push('emotion', { message_id: messageId, emotion, intensity })
  }
  async replyEnd(
    messageId: string,
    fullText: string,
    options: { interrupted?: boolean; stats?: Record<string, unknown> | null } = {}
  ): Promise<void> {
    this.push('reply_end', {
      message_id: messageId,
      full_text: fullText,
      interrupted: options.interrupted ?? false,
      stats: options.stats ?? null
    })
  }
  async toolStep(messageId: string, step: Record<string, unknown>): Promise<void> {
    this.push('tool_step', { message_id: messageId, ...step })
  }
  async toolCall(toolId: string, name: string, args: Record<string, unknown>): Promise<void> {
    this.push('tool_call', { id: toolId, name, args })
  }
  async error(code: string, message: string): Promise<void> {
    this.push('error', { code, message })
  }
  async notice(code: string, message: string, level = 'info'): Promise<void> {
    this.push('notice', { code, message, level })
  }
  async sources(messageId: string, items: Array<Record<string, unknown>>): Promise<void> {
    this.push('sources', { message_id: messageId, items })
  }
  async sendBinary(frame: Buffer): Promise<void> {
    this.binaryFrames.push(Buffer.from(frame))
    this.push('audio', { length: frame.length })
  }
}

/** 按调用序号返回预置 chunk 的测试 provider。 */
class ScriptedProvider implements LLMProvider {
  calls: Array<{ messages: ChatMessage[]; opts: Record<string, unknown> }> = []
  private readonly scripts: Chunk[][]
  private readonly finish: { finish_reason?: string; usage?: TokenUsage | null }
  private readonly throwOn?: (callIndex: number, opts: Record<string, unknown>) => Error | null

  constructor(
    scripts: Array<Chunk[] | string>,
    options: {
      finish_reason?: string
      usage?: TokenUsage | null
      throwOn?: (callIndex: number, opts: Record<string, unknown>) => Error | null
    } = {}
  ) {
    this.scripts = scripts.map((item) =>
      typeof item === 'string' ? [{ text: item }, { finished: true }] : item
    )
    this.finish = {
      finish_reason: options.finish_reason ?? 'stop',
      usage: options.usage === undefined ? { input: 10, output: 5, cache_read: 2 } : options.usage
    }
    this.throwOn = options.throwOn
  }

  async *streamChat(
    messages: ChatMessage[],
    opts: Record<string, unknown> = {}
  ): AsyncGenerator<Chunk, void, unknown> {
    const index = this.calls.length
    this.calls.push({ messages: messages.map((item) => ({ ...item })), opts: { ...opts } })
    const error = this.throwOn?.(index, opts)
    if (error) throw error
    const script = this.scripts[Math.min(index, this.scripts.length - 1)] ?? []
    for (const chunk of script) yield chunk
    yield { finished: true, finish_reason: this.finish.finish_reason, usage: this.finish.usage }
  }
}

function makePipeline(
  provider: LLMProvider | (() => LLMProvider),
  extra: Partial<ConstructorParameters<typeof ChatPipeline>[0]> = {}
): ChatPipeline {
  return new ChatPipeline({
    providerFactory: typeof provider === 'function' ? provider : () => provider,
    ...extra
  })
}

function parseAudioFrame(frame: Buffer): { header: Record<string, unknown>; payload: Buffer } {
  const headLen = frame.readUInt32BE(0)
  const header = JSON.parse(frame.subarray(4, 4 + headLen).toString('utf-8')) as Record<
    string,
    unknown
  >
  return { header, payload: frame.subarray(4 + headLen) }
}

function sseResponse(lines: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line))
      controller.close()
    }
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' }
  })
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

async function main(): Promise<void> {
  // ------------------------------------------------------------ 纯机制

  await check('EmotionTagParser：跨片段标签、宽容 HTML 变体、非法前缀与 flush', () => {
    const parser = new EmotionTagParser()
    const parts1 = parser.feed('你好<emo:ha')
    assert.deepEqual(parts1, [{ kind: 'text', text: '你好' }])
    const parts2 = parser.feed('ppy>开心</emo>！<emo:unknown>')
    assert.deepEqual(parts2, [
      { kind: 'emotion', emotion: 'happy' },
      { kind: 'text', text: '开心' },
      { kind: 'text', text: '！' },
      { kind: 'emotion', emotion: 'unknown' }
    ])
    assert.equal(EMOTION_VALUES.has('happy'), true)
    assert.equal(EMOTION_VALUES.has('unknown'), false)
    // 非标签 '<' 与未闭合半标签
    const p2 = new EmotionTagParser()
    assert.deepEqual(p2.feed('1 < 2 <emo:sa'), [
      { kind: 'text', text: '1 ' },
      { kind: 'text', text: '<' },
      { kind: 'text', text: ' 2 ' }
    ])
    assert.deepEqual(p2.flush(), [{ kind: 'text', text: '<emo:sa' }])
  })

  await check('SentenceSplitter：强/弱边界、小数点、收尾符吸收与 flush', () => {
    const sp = new SentenceSplitter()
    assert.deepEqual(sp.feed('你好'), [])
    assert.deepEqual(sp.feed('。今天呢'), ['你好。'])
    assert.deepEqual(sp.feed('，还好吧'), [])
    // 强标点位于缓冲末尾时延迟一个片段确认收尾符
    assert.deepEqual(sp.feed('？'), [])
    assert.deepEqual(sp.feed('下一句'), ['今天呢，还好吧？'])
    assert.deepEqual(sp.flush(), ['下一句'])
    const spNum = new SentenceSplitter()
    assert.deepEqual(spNum.feed('3.14 是圆周率'), [])
    assert.deepEqual(spNum.flush(), ['3.14 是圆周率'])
    const sp2 = new SentenceSplitter()
    assert.deepEqual(sp2.feed('他说：“好的'), [])
    assert.deepEqual(sp2.feed('。”然后'), ['他说：“好的。”'])
    assert.deepEqual(sp2.flush(), ['然后'])
    // 短句弱边界不切
    const sp3 = new SentenceSplitter()
    assert.deepEqual(sp3.feed('嗯，好的，然后我们开始吧'), [])
    assert.deepEqual(sp3.flush(), ['嗯，好的，然后我们开始吧'])
  })

  await check('pricing：模型价格/上下文窗口与高峰时段', () => {
    assert.equal(priceForModel('deepseek-flash')?.input, 2.0)
    assert.equal(priceForModel('deepseek-v4-pro')?.output, 27.0)
    assert.equal(priceForModel('unknown'), null)
    assert.equal(contextWindowForModel('deepseek-flash'), 1_000_000)
    // 2026-01-01 是周四
    assert.equal(isPeakTime(new Date(Date.UTC(2026, 0, 1, 1, 30))), true)
    assert.equal(isPeakTime(new Date(Date.UTC(2026, 0, 1, 5, 0))), false)
    assert.equal(isPeakTime(new Date(Date.UTC(2026, 0, 1, 7, 0))), true)
    assert.equal(isPeakTime(new Date(Date.UTC(2026, 0, 3, 2, 0))), false) // 周六
    const peak = estimateCost(priceForModel('deepseek-flash')!, {
      input: 1_000_000,
      cache_read: 0,
      output: 0,
      at: new Date(Date.UTC(2026, 0, 1, 2, 0))
    })
    assert.equal(peak, 2.0)
    const offPeak = estimateCost(priceForModel('deepseek-flash')!, {
      input: 1_000_000,
      cache_read: 0,
      output: 0,
      at: new Date(Date.UTC(2026, 0, 1, 5, 0))
    })
    assert.equal(offPeak, 1.0)
  })

  await check('提示词：system 结构/名字注入/工具清单/教学模式提示/时间块条件', async () => {
    const registry = new ToolRegistry()
    const builder = new PromptBuilder({ tools: registry, petName: () => '小白' })
    const empty = builder.toolLines({ search: true })
    assert.deepEqual(empty, [])
    // 没有 create_reminder 工具时不注入时间块
    assert.equal(builder.timeBlock(), null)
    registry.register({
      name: 'web_search',
      description: '联网搜索实时网页。后面细节',
      parameters: {},
      executor: 'backend'
    })
    registry.register({
      name: 'create_reminder',
      description: '设置提醒。',
      parameters: {},
      executor: 'backend'
    })
    const lines = builder.toolLines({ search: true })
    assert.equal(lines.length, 2)
    assert.ok(lines[0].startsWith('- web_search：联网搜索实时网页。'))
    assert.deepEqual(builder.toolLines({ search: false }), ['- create_reminder：设置提醒。'])
    assert.ok(builder.timeBlock()?.startsWith('当前本地时间：'))
    assert.equal(builder.contextBudget(), 100_000 - 768 - 512)

    const { Session } = await import('../../modules/chat/session')
    const session = new Session({ id: 's1', createdAt: 1, lastActiveAt: 1 })
    session.history.push({ role: 'user', content: '旧消息' })
    const messages = await builder.buildMessages(session, { userText: '新问题', search: true })
    assert.equal(messages[0].role, 'system')
    assert.match(messages[0].content, /你的名字叫「小白」/)
    assert.match(messages[0].content, /## 情绪表达/)
    assert.match(messages[0].content, /可用工具：/)
    assert.match(messages[0].content, /- web_search：/)
    assert.ok(messages.some((m) => m.role === 'system' && m.content.startsWith('当前本地时间：')))
    assert.equal(messages[messages.length - 1].content, '旧消息')
    // 教学模式提示插在 system 之后、历史之前
    const hinted = insertSystemHints(messages, [TEACHING_HINT])
    assert.equal(hinted.filter((m) => m.content === TEACHING_HINT).length, 1)
    assert.ok(hinted.findIndex((m) => m.content === TEACHING_HINT) < hinted.length - 1)
    assert.equal(isSpeakable('你好'), true)
    assert.equal(isSpeakable('！？。'), false)
    assert.equal(
      storedUserText(' 看看 ', [{ path: '/tmp/a.pdf' }, { path: '/tmp/b.txt', name: 'b.txt' }]),
      '📎 a.pdf、b.txt\n看看'
    )
  })

  await check('directives：快通道词表与提醒强制工具', () => {
    assert.equal(matchDirective('帮我打开设置面板'), 'open_settings')
    assert.equal(matchDirective('打开工作模式'), 'open_work')
    assert.equal(matchDirective('什么是工作模式'), null)
    assert.equal(matchForcedTool('提醒我10分钟后喝水'), 'create_reminder')
    assert.equal(matchForcedTool('明天晚上提醒我'), null)
    assert.equal(matchForcedTool('今天天气'), null)
    const registry = buildDefaultRegistry()
    assert.equal(matchDirectiveSpec(registry, '打开设置')?.name, 'open_settings')
    assert.equal(matchDirectiveSpec(registry, '随便聊聊'), null)
  })

  // ------------------------------------------------------------ LLM 客户端

  await check('OpenAICompatProvider：SSE 流解析（reasoning/tool_calls/usage/finish）', async () => {
    const seen: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        auth: headers.Authorization ?? null
      })
      return sseResponse([
        sseChunk({
          choices: [{ delta: { reasoning_content: '先想想' } }]
        }),
        sseChunk({
          choices: [
            {
              delta: {
                content: '你好',
                tool_calls: [
                  { index: 0, id: 'call_1', function: { name: 'web_search', arguments: '{"qu' } },
                  { index: 1, id: 'call_2', function: { name: 'open_work', arguments: '{}' } }
                ]
              }
            }
          ]
        }),
        sseChunk({ choices: [{ delta: { content: '呀', tool_calls: [{ index: 0, function: { arguments: 'ery":"x"}' } }] } }] }),
        sseChunk({
          choices: [{ delta: {}, finish_reason: 'tool_calls' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            prompt_cache_hit_tokens: 30,
            prompt_cache_miss_tokens: 70
          }
        }),
        'data: [DONE]\n\n'
      ])
    }) as typeof fetch
    const provider = new OpenAICompatProvider({
      base_url: 'https://llm.example/v1/',
      model: 'm1',
      keyProvider: async () => 'sk-test-key-123456',
      fetchImpl
    })
    const messages: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '看图', images: ['data:image/png;base64,xx'] },
      { role: 'tool', content: '结果', tool_call_id: 'call_0' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c0', type: 'function', function: { name: 'f', arguments: '{}' } }]
      }
    ]
    const chunks: Chunk[] = []
    for await (const chunk of provider.streamChat(messages, {
      tools: [{ type: 'function', function: { name: 'f' } }],
      tool_choice: { type: 'function', function: { name: 'f' } }
    })) {
      chunks.push(chunk)
    }
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, 'https://llm.example/v1/chat/completions')
    assert.equal(seen[0].auth, 'Bearer sk-test-key-123456')
    const body = seen[0].body
    assert.equal(body.model, 'm1')
    assert.equal(body.stream, true)
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal('max_tokens' in body, false)
    assert.equal(body.temperature, 0.8)
    assert.ok(Array.isArray(body.tools))
    assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'f' } })
    const payloadMessages = body.messages as Array<Record<string, unknown>>
    assert.equal(payloadMessages[0].content, 'sys')
    assert.ok(Array.isArray(payloadMessages[1].content))
    assert.equal(payloadMessages[2].tool_call_id, 'call_0')
    assert.ok(Array.isArray(payloadMessages[3].tool_calls))

    // 顺序：reasoning → text + 两个 tool_delta → 最终 finished
    assert.deepEqual(chunks[0], { reasoning: '先想想' })
    assert.equal(chunks[1].text, '你好')
    assert.equal(chunks[1].tool_delta?.id, 'call_1')
    assert.equal(chunks[1].tool_delta?.name, 'web_search')
    assert.equal(chunks[2].tool_delta?.id, 'call_2')
    assert.equal(chunks[3].text, '呀')
    assert.equal(chunks[3].tool_delta?.arguments, 'ery":"x"}')
    const last = chunks[chunks.length - 1]
    assert.equal(last.finished, true)
    assert.equal(last.finish_reason, 'tool_calls')
    assert.deepEqual(last.usage, { input: 70, output: 20, cache_read: 30 })
  })

  await check('OpenAICompatProvider：stream_options 被拒重试 / 401 / 网络重试 / 缺配置 / 超时', async () => {
    let calls = 0
    const bodies: Array<Record<string, unknown>> = []
    const providerFallback = new OpenAICompatProvider({
      base_url: 'https://x/v1',
      model: 'm',
      keyProvider: async () => 'sk-k-12345678',
      maxRetries: 0,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls += 1
        bodies.push(JSON.parse(String(init?.body ?? '{}')))
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: 'stream_options unsupported' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          })
        }
        return sseResponse([sseChunk({ choices: [{ delta: { content: 'ok' } }] }), 'data: [DONE]\n\n'])
      }) as typeof fetch
    })
    const texts: string[] = []
    for await (const chunk of providerFallback.streamChat([{ role: 'user', content: 'hi' }])) {
      if (chunk.text) texts.push(chunk.text)
    }
    assert.equal(calls, 2)
    assert.equal('stream_options' in bodies[0], true)
    assert.equal('stream_options' in bodies[1], false)
    assert.equal(texts.join(''), 'ok')

    // 401
    const provider401 = new OpenAICompatProvider({
      base_url: 'https://x/v1',
      model: 'm',
      keyProvider: async () => 'bad-key-123456',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: 'invalid key' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' }
        })) as unknown as typeof fetch
    })
    await assert.rejects(
      (async () => {
        for await (const _chunk of provider401.streamChat([{ role: 'user', content: 'hi' }])) {
          /* noop */
        }
      })(),
      (err: unknown) =>
        err instanceof LlmError &&
        err.code === 'LLM_AUTH' &&
        err.message.includes('API key 无效或无权限（401）')
    )

    // 网络错误重试
    let netCalls = 0
    const providerNet = new OpenAICompatProvider({
      base_url: 'https://x/v1',
      model: 'm',
      keyProvider: async () => 'sk-k-12345678',
      maxRetries: 1,
      fetchImpl: (async () => {
        netCalls += 1
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch
    })
    await assert.rejects(
      (async () => {
        for await (const _chunk of providerNet.streamChat([{ role: 'user', content: 'hi' }])) {
          /* noop */
        }
      })(),
      (err: unknown) =>
        err instanceof LlmError &&
        err.code === 'LLM_NETWORK' &&
        err.message === '无法连接 LLM 服务，请检查网络与服务地址'
    )
    assert.equal(netCalls, 2)

    // 缺配置 / 缺 key
    const providerNoUrl = new OpenAICompatProvider({
      base_url: '',
      model: 'm',
      keyProvider: async () => null
    })
    await assert.rejects(
      (async () => {
        for await (const _chunk of providerNoUrl.streamChat([])) {
          /* noop */
        }
      })(),
      (err: unknown) =>
        err instanceof LlmError &&
        err.code === 'LLM_NOT_CONFIGURED' &&
        err.message === '还没有配置 AI 服务，打开设置里选一个服务商即可'
    )
    const providerNoKey = new OpenAICompatProvider({
      base_url: 'https://x/v1',
      model: 'm',
      keyProvider: async () => null
    })
    await assert.rejects(
      (async () => {
        for await (const _chunk of providerNoKey.streamChat([])) {
          /* noop */
        }
      })(),
      (err: unknown) =>
        err instanceof LlmError && err.code === 'LLM_NO_KEY' && err.message.includes('未配置 LLM API key')
    )

    // 超时（fetch 抛出并受 abort 信号）
    const providerTimeout = new OpenAICompatProvider({
      base_url: 'https://x/v1',
      model: 'm',
      keyProvider: async () => 'sk-k-12345678',
      timeoutMs: 20,
      maxRetries: 0,
      fetchImpl: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })) as unknown as typeof fetch
    })
    await assert.rejects(
      (async () => {
        for await (const _chunk of providerTimeout.streamChat([{ role: 'user', content: 'hi' }])) {
          /* noop */
        }
      })(),
      (err: unknown) =>
        err instanceof LlmError && err.code === 'LLM_TIMEOUT' && err.message.includes('请求超时（0.02s）')
    )
  })

  await check('createProviderFromConfig：按配置构造并惰性取 key', async () => {
    const config = defaultConfig()
    config.llm.base_url = 'https://cfg.example/v1'
    config.llm.model = 'cfg-model'
    config.llm.active_profile = 'default'
    const provider = createProviderFromConfig(config, {
      secretDeps: {
        env: { PET_LLM_KEY: 'sk-env-key-123456' },
        platform: 'linux',
        keyringReadImpl: async () => null
      }
    })
    assert.equal(provider.model, 'cfg-model')
    assert.equal(provider.baseUrl, 'https://cfg.example/v1')
    assert.equal(await provider['keyProvider'](), 'sk-env-key-123456')
  })

  // ------------------------------------------------------------ 记忆

  await check('MemoryStore：相似度/关键词、增删查、全量召回与打分召回', async () => {
    assert.ok(similarity('用户喜欢喝拿铁', '用户喜欢喝拿铁') === 1)
    assert.ok(similarity('用户喜欢喝拿铁', '完全无关内容') < 0.3)
    const keywords = extractKeywords('DeepSeek V4 发布了吗')
    assert.equal(keywords.has('deepseek'), true)
    assert.equal(keywords.has('发布'), true)

    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new MemoryStore(db)
    const m1 = await store.add('用户叫张三', 'fact', 0.9, 1000)
    const m2 = await store.add('用户喜欢喝拿铁', 'preference', 0.6, 2000)
    assert.equal((await store.count()), 2)
    assert.equal((await store.get(m1.id))?.text, '用户叫张三')
    const similar = await store.findSimilar('用户喜欢喝拿铁咖啡')
    assert.equal(similar?.id, m2.id)
    // ≤50 条全量返回：按 importance 降序（m1 0.9 在前）
    const recalled = await store.recall('喝什么咖啡')
    assert.equal(recalled[0].id, m1.id)
    assert.equal(recalled[1].id, m2.id)
    await store.markUsed([m1.id], 5000)
    assert.equal((await store.get(m1.id))?.last_used_at, 5000)
    assert.equal(await store.delete(m1.id), true)
    assert.equal(await store.delete(m1.id), false)
    // >50 条走打分召回
    for (let i = 0; i < 55; i += 1) {
      await store.add(`无关记忆条目编号 ${i}`, 'fact', 0.3, 10_000 + i)
    }
    await store.add('用户养了一只叫豆豆的猫', 'fact', 0.8, 30_000)
    const scored = await store.recall('我的猫叫什么', { limit: 3 })
    assert.ok(scored.length <= 3)
    assert.ok(scored.some((memory) => memory.text.includes('豆豆')))
    assert.ok((await store.deleteContaining('豆豆')) >= 1)
    await db.close()
  })

  await check('记忆提取：容错解析、去重、遗忘过滤与画像更新', async () => {
    const fenced =
      '```json\n{"memories":[{"text":"用户叫张三","kind":"fact","importance":0.9},{"text":"  ","kind":"x"},{"text":"用户喜欢猫","kind":"unknown","importance":"bad"}],"profile":[{"key":"称呼","value":"张三"},{"key":"","value":"x"}]}\n```'
    const [memories, profiles] = parseExtraction(fenced)
    assert.equal(memories.length, 2)
    assert.equal(memories[1].kind, 'fact')
    assert.equal(memories[1].importance, 0.5)
    assert.deepEqual(profiles, [{ key: '称呼', value: '张三' }])
    assert.deepEqual(parseExtraction('完全不是 JSON'), [[], []])
    const arrForm = parseExtraction('[{"text":"用户住杭州","kind":"fact"}]')[0]
    assert.equal(arrForm[0].text, '用户住杭州')
    assert.equal(formatTranscript([{ role: 'user', content: '你好' }, { role: 'assistant', content: ' ' }]), '用户：你好')

    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new MemoryStore(db)
    const profileStore = new ProfileStore(db)
    await store.add('用户叫张三', 'fact', 0.9)
    const extractor = new MemoryExtractor({
      store,
      profileStore,
      complete: async () =>
        JSON.stringify({
          memories: [
            { text: '用户叫张三', kind: 'fact', importance: 0.9 },
            { text: '用户喜欢喝拿铁', kind: 'preference', importance: 0.7 },
            { text: '用户已经忘掉的内容', kind: 'fact', importance: 0.5 }
          ],
          profile: [{ key: '称呼', value: '张三' }]
        }),
      prompt: '提取提示词',
      isForgotten: (text) => text.includes('忘掉')
    })
    const result = await extractor.extract([{ role: 'user', content: '我叫张三，喜欢拿铁' }])
    assert.equal(result.ok, true)
    assert.equal(result.added.length, 1)
    assert.equal(result.added[0].text, '用户喜欢喝拿铁')
    assert.equal(result.duplicates, 1)
    assert.equal(result.forgotten, 1)
    assert.deepEqual(result.profile_keys, ['称呼'])
    assert.equal(await profileStore.get('称呼'), '张三')
    await db.close()
  })

  await check('MemoryService：空闲判定、后台提取推进水位与停用', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const history = new HistoryStore(db)
    const sessions = new SessionManager(history)
    const store = new MemoryStore(db)
    const profileStore = new ProfileStore(db)
    const provider = new ScriptedProvider([
      JSON.stringify({
        memories: [{ text: '用户喜欢喝拿铁', kind: 'preference', importance: 0.7 }],
        profile: [{ key: '称呼', value: '小红' }]
      }),
      JSON.stringify({ memories: [], profile: [] })
    ])
    const service = new MemoryService({
      providerFactory: () => provider,
      store,
      profileStore,
      sessions,
      history,
      idleSeconds: 1,
      checkIntervalSeconds: 0.5
    })
    const session = await sessions.start('s-idle')
    await session.appendMessage('user', '我喜欢喝拿铁')
    await session.appendMessage('assistant', '好的')
    // 未空闲：不触发
    session.lastActiveAt = Date.now() - 200
    session.lastExtractedAt = 0
    assert.deepEqual(await service.extractIdle(), [])
    // 空闲且上次提取后有新消息 → 触发
    session.lastActiveAt = Date.now() - 5000
    const results = await service.extractIdle()
    assert.equal(results.length, 1)
    assert.equal(results[0][1].ok, true)
    assert.equal(results[0][1].added.length, 1)
    assert.equal(await profileStore.get('称呼'), '小红')
    assert.ok(session.lastExtractedAt >= session.lastActiveAt)
    assert.equal(provider.calls.length, 1)
    assert.match(provider.calls[0].messages[0].content, /## 对话记录/)
    assert.match(provider.calls[0].messages[0].content, /用户：我喜欢喝拿铁/)
    // 已提取且无新消息：不再触发
    assert.deepEqual(await service.extractIdle(), [])

    // updateConfig 启停
    service.updateConfig({ enabled: true, idle_seconds: 1, check_interval_seconds: 0.5 })
    await service.updateConfig({ enabled: false, idle_seconds: 1, check_interval_seconds: 0.5 })
    // 直接 start/stop 一次确保不悬挂
    service.updateConfig({ enabled: true, idle_seconds: 60, check_interval_seconds: 60 })
    await service.stop()
    await db.close()
  })

  // ------------------------------------------------------------ 流水线

  await check('ChatPipeline：基础事件顺序、token 拼接、情绪/默认 neutral、落库与统计', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const history = new HistoryStore(db)
    const sessions = new SessionManager(history)
    const provider = new ScriptedProvider(['你好呀<emo:happy>！'], {
      usage: { input: 100, output: 20, cache_read: 30 }
    })
    const pipeline = makePipeline(provider)
    const session = await sessions.start('basic')
    const sink = new FakeSink()
    await pipeline.runTurn(sink, { session, userText: '你好' })
    const types = sink.types()
    assert.equal(types[0], 'state')
    assert.deepEqual(sink.events[0].data, { state: 'thinking' })
    // 有落库时：先 message_saved(user) 再 reply_start
    assert.equal(types[1], 'message_saved')
    assert.equal(sink.events[1].data.role, 'user')
    assert.equal(types[2], 'reply_start')
    assert.equal(types[types.length - 2], 'reply_end')
    assert.equal(types[types.length - 1], 'state')
    assert.deepEqual(sink.events[sink.events.length - 1].data, { state: 'idle' })
    assert.equal(sink.dataOf('token').map((d) => d.text).join(''), '你好呀！')
    assert.deepEqual(sink.dataOf('emotion')[0], {
      message_id: sink.dataOf('reply_start')[0].message_id,
      emotion: 'happy',
      intensity: 1.0
    })
    const saved = sink.dataOf('message_saved')
    assert.equal(saved.length, 2)
    assert.equal(saved[0].role, 'user')
    assert.equal(saved[1].role, 'assistant')
    const replyEnd = sink.dataOf('reply_end')[0]
    assert.equal(replyEnd.full_text, '你好呀！')
    assert.equal(replyEnd.interrupted, false)
    const stats = replyEnd.stats as Record<string, number>
    assert.equal(stats.calls, 1)
    assert.equal(stats.input, 100)
    assert.equal(stats.output, 20)
    assert.equal(stats.cacheRead, 30)
    assert.equal(stats.contextUsed, 100 + 30 + 20)
    // 落库与上下文
    assert.equal((await history.messageCount('basic')), 2)
    const restored = await new SessionManager(history).start('basic')
    assert.deepEqual(restored.recentMessages(), [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好呀！' }
    ])
    const rows = await history.recentMessages('basic', 10)
    assert.equal(rows[1].emotion, 'happy')

    // 无标签 → 默认 neutral
    const provider2 = new ScriptedProvider(['普通回复。'])
    const sink2 = new FakeSink()
    const session2 = await sessions.start('neutral')
    await makePipeline(provider2).runTurn(sink2, { session: session2, userText: '在吗' })
    assert.deepEqual(sink2.dataOf('emotion').map((d) => d.emotion), ['neutral'])
    assert.equal(sink2.dataOf('reply_end')[0].full_text, '普通回复。')
    await db.close()
  })

  await check('ChatPipeline：跨片段标签、reasoning 顺序与 LLM 失败收尾', async () => {
    const sessions = new SessionManager()
    const session = await sessions.start('stream')
    const provider = new ScriptedProvider([
      [
        { reasoning: '思考一' },
        { reasoning: '思考二' },
        { text: '<emo:th' },
        { text: 'inking>考虑一下' },
        { text: '再回复。' }
      ]
    ])
    const sink = new FakeSink()
    await makePipeline(provider).runTurn(sink, { session, userText: '问题' })
    const types = sink.types()
    assert.deepEqual(sink.dataOf('reasoning').map((d) => d.text), ['思考一', '思考二'])
    assert.ok(types.indexOf('reasoning') < types.indexOf('token'))
    assert.deepEqual(sink.dataOf('emotion').map((d) => d.emotion), ['thinking'])
    assert.equal(sink.dataOf('token').map((d) => d.text).join(''), '考虑一下再回复。')

    // LLM 失败：reply_end + error + idle
    const failing = new ScriptedProvider([[]], {
      throwOn: () => new LlmError('LLM_AUTH', 'API key 无效或无权限（401），请检查设置中的 key')
    })
    const sink2 = new FakeSink()
    const session2 = await sessions.start('fail')
    await makePipeline(failing).runTurn(sink2, { session: session2, userText: '你好' })
    const types2 = sink2.types()
    assert.equal(types2[0], 'state')
    assert.ok(types2.includes('reply_end'))
    assert.ok(types2.includes('error'))
    assert.equal(types2[types2.length - 1], 'state')
    assert.equal(sink2.dataOf('error')[0].code, 'LLM_AUTH')
    assert.equal(sink2.dataOf('reply_end')[0].full_text, '')
    assert.equal(sink2.events[sink2.events.length - 1].data.state, 'idle')
  })

  await check('ChatPipeline：快通道指令（打开设置）不调 LLM 并下发 tool_call', async () => {
    const sessions = new SessionManager()
    const session = await sessions.start('directive')
    let factoryCalls = 0
    const registry = buildDefaultRegistry()
    const pipeline = makePipeline(
      () => {
        factoryCalls += 1
        return new ScriptedProvider(['不应被调用'])
      },
      { tools: registry }
    )
    const sink = new FakeSink()
    await pipeline.runTurn(sink, { session, userText: '帮我打开设置面板' })
    assert.equal(factoryCalls, 0)
    assert.deepEqual(sink.dataOf('emotion').map((d) => d.emotion), ['happy'])
    assert.equal(sink.dataOf('token').map((d) => d.text).join(''), '好嘞，设置给你开好啦~ 改完记得保存哦')
    const types = sink.types()
    const replyEndIndex = types.indexOf('reply_end')
    const toolCallIndex = types.indexOf('tool_call')
    assert.ok(replyEndIndex >= 0 && toolCallIndex > replyEndIndex)
    const call = sink.dataOf('tool_call')[0]
    assert.equal(call.name, 'open_settings')
    assert.ok(String(call.id).startsWith('dir_'))
  })

  await check('ChatPipeline：模型工具调用（前端 open_work / 后端 web_search 回喂续写）', async () => {
    const sessions = new SessionManager()
    // 前端工具：无正文、只有 tool_call
    const frontProvider = new ScriptedProvider([
      [
        { tool_delta: { index: 0, id: 'call_a', name: 'open_work', arguments: '{}' } },
        { finished: true, finish_reason: 'tool_calls', usage: { input: 5, output: 2, cache_read: 0 } }
      ]
    ])
    const sink = new FakeSink()
    const session = await sessions.start('front-tool')
    await makePipeline(frontProvider, { tools: buildDefaultRegistry() }).runTurn(sink, {
      session,
      userText: '打开工作台'
    })
    // 注意：'打开工作台' 会命中快通道 open_work；改用不命中词表的说法（如 '把工作模式窗口打开'? 也不命中?）
    // 这里用 '进入工作模式' 会快通道；改用 '帮我打开一下工作模式聊天窗'（含"打开工作模式"也会命中）；
    // 用 '工作模式窗口打开一下'（不含精确词表）→ 走模型工具路径。
    const sinkModel = new FakeSink()
    const sessionModel = await sessions.start('front-tool-2')
    await makePipeline(frontProvider, { tools: buildDefaultRegistry() }).runTurn(sinkModel, {
      session: sessionModel,
      userText: '把工作模式窗口打开一下'
    })
    const modelCalls = sinkModel.dataOf('tool_call')
    assert.equal(modelCalls.length, 1)
    assert.equal(modelCalls[0].name, 'open_work')
    assert.equal(modelCalls[0].id, 'call_a')
    assert.match(
      sinkModel.dataOf('token').map((d) => d.text).join(''),
      /好，工作台给你打开啦~/
    )
    assert.ok(sinkModel.types().indexOf('reply_end') < sinkModel.types().indexOf('tool_call'))

    // 后端 feedback 工具：web_search → 工具步骤 + sources + 第二轮续写
    const searchCalls: Array<Record<string, unknown>> = []
    const searchService: SearchServiceLike = {
      searchFromTool: async (args) => {
        searchCalls.push(args as Record<string, unknown>)
        return {
          ok: true,
          code: 'search_ok',
          message: '已联网搜索：1 条结果',
          modelContent: '[联网搜索结果] 示例资料',
          sources: [
            { index: 1, title: '标题', url: 'https://example.com/a', snippet: '摘要', site_name: '站点', date: '2026-01-01' }
          ]
        }
      },
      fetchFromTool: async () => ({ ok: false, code: 'fetch_failed', message: 'no' })
    }
    const tools = buildDefaultRegistry({ search: searchService })
    const searchProvider = new ScriptedProvider([
      [
        { tool_delta: { index: 0, id: 'call_s', name: 'web_search', arguments: '{"query":"天气"}' } }
      ],
      [{ text: '根据搜索[1]，今天晴。' }]
    ])
    const sinkSearch = new FakeSink()
    const sessionSearch = await sessions.start('search-tool')
    await makePipeline(searchProvider, { tools }).runTurn(sinkSearch, {
      session: sessionSearch,
      userText: '今天天气怎么样'
    })
    assert.equal(searchCalls.length, 1)
    assert.deepEqual(searchCalls[0], { query: '天气', userText: '今天天气怎么样' })
    const steps = sinkSearch.dataOf('tool_step')
    assert.equal(steps.some((s) => s.status === 'running' && s.name === 'web_search'), true)
    assert.equal(steps.some((s) => s.status === 'done' && s.name === 'web_search'), true)
    assert.equal(steps[0].title, '联网搜索「天气」')
    assert.deepEqual(sinkSearch.dataOf('sources')[0].items, [
      { index: 1, title: '标题', url: 'https://example.com/a', snippet: '摘要', site_name: '站点', date: '2026-01-01' }
    ])
    assert.equal(sinkSearch.dataOf('notice').some((n) => n.code === 'search_ok'), true)
    // 第二轮请求带 assistant tool_calls + tool 消息
    assert.equal(searchProvider.calls.length, 2)
    const secondMessages = searchProvider.calls[1].messages
    const assistantMsg = secondMessages.find((m) => m.role === 'assistant')
    assert.ok(assistantMsg?.tool_calls && assistantMsg.tool_calls.length === 1)
    const toolMsg = secondMessages.find((m) => m.role === 'tool')
    assert.equal(toolMsg?.content, '[联网搜索结果] 示例资料')
    assert.equal(toolMsg?.tool_call_id, 'call_s')
    const fullText = String(sinkSearch.dataOf('reply_end')[0].full_text)
    assert.ok(fullText.endsWith('根据搜索[1]，今天晴。'))
    assert.equal((sinkSearch.dataOf('reply_end')[0].stats as Record<string, number>).calls, 2)
  })

  await check('ChatPipeline：tools 被网关拒绝 → 摘除 tools 重放；强制工具未命中提示', async () => {
    resetToolsSupportState()
    const sessions = new SessionManager()
    const registry = buildDefaultRegistry()
    const provider = new ScriptedProvider([[], '直接回答'], {
      throwOn: (index, opts) => {
        if (index === 0) {
          if (Array.isArray(opts.tools)) {
            return new LlmError('LLM_BAD_REQUEST', '请求被服务商拒绝：tools unsupported')
          }
        }
        return null
      }
    })
    const sink = new FakeSink()
    const session = await sessions.start('fallback')
    await makePipeline(provider, { tools: registry }).runTurn(sink, {
      session,
      userText: '你好呀'
    })
    assert.equal(provider.calls.length, 2)
    assert.equal(toolsUnsupported(), true)
    assert.equal('tools' in provider.calls[1].opts, false)
    assert.equal(sink.dataOf('reply_end')[0].full_text, '直接回答')
    assert.equal(sink.dataOf('error').length, 0)
    resetToolsSupportState()

    // 强制工具（提醒）未返回时给 notice 警示
    const reminderRegistry = new ToolRegistry()
    reminderRegistry.register({
      name: 'create_reminder',
      description: '创建提醒',
      parameters: {},
      executor: 'backend',
      handler: () => ({ ok: true, code: 'reminder_created', message: '已设置提醒' }),
      ack: '好，记下啦～'
    })
    const providerForced = new ScriptedProvider(['好的'])
    const sinkForced = new FakeSink()
    const sessionForced = await sessions.start('forced')
    await makePipeline(providerForced, { tools: reminderRegistry }).runTurn(sinkForced, {
      session: sessionForced,
      userText: '提醒我10分钟后喝水'
    })
    assert.deepEqual(providerForced.calls[0].opts.tool_choice, {
      type: 'function',
      function: { name: 'create_reminder' }
    })
    const missed = sinkForced.dataOf('notice').find((n) => n.code === 'reminder_tool_missed')
    assert.ok(missed)
    assert.equal(missed?.level, 'warn')
  })

  await check('ChatPipeline：附件注入、历史脱敏、超预算拒绝与丢历史提示', async () => {
    const dir = freshDir()
    const txt = path.join(dir, 'note.txt')
    fs.writeFileSync(txt, '文件正文内容\n第二行', 'utf-8')
    const sessions = new SessionManager()
    const session = await sessions.start('attach')
    const provider = new ScriptedProvider(['已阅读附件。'])
    const sink = new FakeSink()
    await makePipeline(provider).runTurn(sink, {
      session,
      userText: '看看',
      attachments: [{ path: txt }]
    })
    const messages = provider.calls[0].messages
    const userMsg = messages[messages.length - 1]
    assert.match(userMsg.content, /<attachment name="note\.txt">/)
    assert.match(userMsg.content, /文件正文内容/)
    assert.match(userMsg.content, /用户的问题：看看/)
    assert.equal(session.recentMessages()[0].content.startsWith('📎 note.txt\n看看'), true)
    // 无存储的 Session 不落库、不推 message_saved
    assert.equal(sink.dataOf('message_saved').length, 0)
    // 真实发送给模型的 user 消息不含路径，仅正文引用
    assert.equal(JSON.stringify(messages).includes(txt), false)

    // 超预算拒绝：context_tokens=8000 → budget=6720；10000 字文本超预算
    const bigTxt = path.join(dir, 'big.txt')
    fs.writeFileSync(bigTxt, '字'.repeat(10000), 'utf-8')
    const tightConfig: AppConfigData = defaultConfig()
    tightConfig.llm.context_tokens = 8000
    tightConfig.files.max_chars = 100000
    let providerCalled = 0
    const sinkReject = new FakeSink()
    const sessionReject = await sessions.start('reject')
    await makePipeline(
      () => {
        providerCalled += 1
        return new ScriptedProvider(['x'])
      },
      { config: () => tightConfig }
    ).runTurn(sinkReject, {
      session: sessionReject,
      userText: '看大文件',
      attachments: [{ path: bigTxt }]
    })
    assert.equal(providerCalled, 0)
    const rejectText = sinkReject.dataOf('token').map((d) => d.text).join('')
    assert.match(rejectText, /超过本轮可用上下文预算 6,720 tokens/)
    assert.deepEqual(sinkReject.dataOf('emotion').map((d) => d.emotion), ['sad'])
    assert.equal(sinkReject.dataOf('reply_end')[0].full_text, rejectText)

    // 丢历史提示：历史过长但去掉历史可放下
    const smallTxt = path.join(dir, 'small.txt')
    fs.writeFileSync(smallTxt, '字'.repeat(300), 'utf-8')
    const sessionDrop = await sessions.start('drop')
    for (let i = 0; i < 10; i += 1) {
      await sessionDrop.appendMessage('user', '字'.repeat(500))
      await sessionDrop.appendMessage('assistant', '回'.repeat(500))
    }
    const sinkDrop = new FakeSink()
    const providerDrop = new ScriptedProvider(['好'])
    await makePipeline(providerDrop, { config: () => tightConfig }).runTurn(sinkDrop, {
      session: sessionDrop,
      userText: '看小文件',
      attachments: [{ path: smallTxt }]
    })
    assert.equal(
      sinkDrop.dataOf('notice').some((n) => n.code === 'context_reset'),
      true
    )
    assert.equal(providerDrop.calls.length, 1)
    assert.equal(sessionDrop.recentMessages().length, 2) // 本轮 user + assistant（历史已丢弃）
  })

  await check('ChatPipeline：打断 → reply_end(interrupted) + 已产出文本落库 + idle', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const history = new HistoryStore(db)
    const sessions = new SessionManager(history)
    const session = await sessions.start('abort')
    const controller = new AbortController()
    const provider: LLMProvider = {
      async *streamChat(_messages, opts = {}) {
        const signal = opts.signal as AbortSignal | undefined
        yield { text: '已经说了一半' }
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            const err = new Error('aborted')
            err.name = 'AbortError'
            reject(err)
            return
          }
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true }
          )
        })
      }
    }
    const sink = new FakeSink()
    const runPromise = makePipeline(provider).runTurn(sink, {
      session,
      userText: '说个长的',
      signal: controller.signal
    })
    // 等首 token 出现
    for (let i = 0; i < 100; i += 1) {
      if (sink.dataOf('token').length > 0) break
      await sleep(5)
    }
    assert.equal(sink.dataOf('token').map((d) => d.text).join(''), '已经说了一半')
    controller.abort()
    await runPromise
    const replyEnd = sink.dataOf('reply_end')[0]
    assert.equal(replyEnd.interrupted, true)
    assert.equal(replyEnd.full_text, '已经说了一半')
    assert.equal(sink.events[sink.events.length - 1].data.state, 'idle')
    const rows = await history.recentMessages('abort', 10)
    assert.equal(rows[rows.length - 1].role, 'assistant')
    assert.equal(rows[rows.length - 1].content, '已经说了一半')
    await db.close()
  })

  await check('语音链路：sentence 事件 → 二进制音频帧在 reply_end 之前且 final 标记正确', async () => {
    const sessions = new SessionManager()
    const session = await sessions.start('voice')
    const spoken: string[] = []
    const tts: TTSProvider = {
      synthesize: async (text) => {
        spoken.push(text)
        return Buffer.from(`mp3:${text}`, 'utf-8')
      }
    }
    const voice = new VoiceOut({ providerFactory: () => tts, enabled: () => true })
    const provider = new ScriptedProvider(['你好呀。今天天气不错！'])
    const sink = new FakeSink()
    await makePipeline(provider).runTurn(sink, { session, userText: '聊聊', voice })
    assert.deepEqual(
      sink.dataOf('sentence').map((d) => d.text),
      ['你好呀。', '今天天气不错！']
    )
    assert.deepEqual(spoken, ['你好呀。', '今天天气不错！'])
    assert.equal(sink.binaryFrames.length, 2)
    const frames = sink.binaryFrames.map(parseAudioFrame)
    const replyStartId = sink.dataOf('reply_start')[0].message_id
    assert.equal(frames[0].header.type, 'audio')
    assert.equal(frames[0].header.message_id, replyStartId)
    assert.equal(frames[0].header.seq, 0)
    assert.equal(frames[0].header.format, 'mp3')
    assert.equal(frames[0].header.sample_rate, 24000)
    assert.equal(frames[0].header.final, false)
    assert.equal(frames[1].header.seq, 1)
    assert.equal(frames[1].header.final, true)
    assert.equal(frames[0].payload.toString('utf-8'), 'mp3:你好呀。')
    const types = sink.types()
    const lastAudioIndex = types.lastIndexOf('audio')
    assert.ok(lastAudioIndex < types.indexOf('reply_end'))
    assert.equal(sink.dataOf('reply_end')[0].full_text, '你好呀。今天天气不错！')
  })

  await check('语音降级：连续失败达阈值推 TTS_FAILED 且对话正常完成', async () => {
    const sessions = new SessionManager()
    const session = await sessions.start('voice-fail')
    const failingTts: TTSProvider = {
      synthesize: async () => {
        throw new TtsError('TTS_NETWORK', 'Edge TTS 合成失败（Error），请检查网络后重试')
      }
    }
    const voice = new VoiceOut({ providerFactory: () => failingTts, enabled: () => true })
    const provider = new ScriptedProvider(['第一句。第二句。第三句。第四句。'])
    const sink = new FakeSink()
    await makePipeline(provider).runTurn(sink, { session, userText: '讲四句', voice })
    const ttsErrors = sink.dataOf('error').filter((e) => e.code === 'TTS_FAILED')
    assert.equal(ttsErrors.length, 1)
    assert.equal(voice.disabled, true)
    assert.equal(sink.binaryFrames.length, 0)
    assert.equal(sink.dataOf('reply_end')[0].full_text, '第一句。第二句。第三句。第四句。')
    assert.equal(sink.events[sink.events.length - 1].data.state, 'idle')
  })

  await check('StreamRunner：tool_choice 被拒先摘 tool_choice 重试、再摘 tools 重放', async () => {
    resetToolsSupportState()
    const parser = new EmotionTagParser()
    const cleanParts: string[] = []
    const toolAcc: Record<number, { id: string | null; name: string | null; arguments: string }> = {}
    const calls: Array<Record<string, unknown>> = []
    const provider: LLMProvider = {
      async *streamChat(_messages, opts = {}) {
        calls.push({ ...opts })
        if ('tool_choice' in opts) throw new LlmError('LLM_BAD_REQUEST', 'tool_choice bad')
        yield { text: '成功' }
      }
    }
    const runner = new StreamRunner({
      provider,
      parser,
      cleanParts,
      toolAcc,
      emit: async (parts) => {
        for (const part of parts) if (part.kind === 'text') cleanParts.push(part.text)
        return null
      },
      reasoning: async () => undefined
    })
    const requestOpts: Record<string, unknown> = {
      tools: [{ type: 'function' }],
      tool_choice: { type: 'function' }
    }
    const error = await runner.consumeWithFallback(
      [{ role: 'user', content: 'x' }],
      requestOpts,
      { useTools: true }
    )
    assert.equal(error, null)
    assert.equal(calls.length, 2)
    assert.equal('tool_choice' in calls[0], true)
    assert.equal('tool_choice' in calls[1], false)
    assert.equal('tools' in calls[1], true)
    assert.equal(cleanParts.join(''), '成功')
    resetToolsSupportState()
  })

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.chat 全部通过（${passed} 项）`)
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
