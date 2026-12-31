/**
 * local-server 联网搜索离线自测（npm run test:internal 一并运行）：
 * SearchService 契约（开关/格式化/来源）、DeepSeek provider 请求/重试/错误翻译。
 */
import assert from 'node:assert/strict'
import { fetchFromTool, searchFromTool } from './index'
import { formatSearchForModel, MAX_MODEL_CHARS } from './format'
import {
  DeepSeekSearchProvider,
  searchEndpoint,
  type FetchOutcome,
  type SearchOutcome,
  type SearchProvider,
  type SearchResultItem
} from './provider'
import type { SearchConfigData } from '../../shared/config'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

function makeConfig(overrides: Partial<SearchConfigData> = {}): SearchConfigData {
  return {
    enabled: true,
    base_url: 'https://api.deepseek.com',
    count: 5,
    need_content: false,
    timeout_seconds: 5,
    max_fetch_chars: 6000,
    ...overrides
  }
}

function resultItem(index = 1): SearchResultItem {
  return {
    title: `标题${index}`,
    url: `https://example.com/${index}`,
    snippet: '短摘要',
    summary: `长摘要${index}`,
    content: '',
    site_name: null,
    date: '2026-10-18T00:00:00Z',
    authority: 3,
    rerank_score: 2.4
  }
}

class FakeProvider implements SearchProvider {
  searchOutcome: SearchOutcome
  fetchOutcome: FetchOutcome
  searchCalls: Array<Record<string, unknown>> = []
  fetchCalls: Array<Record<string, unknown>> = []

  constructor(searchOutcome?: SearchOutcome, fetchOutcome?: FetchOutcome) {
    this.searchOutcome = searchOutcome ?? {
      ok: true,
      code: 'search_ok',
      message: '',
      results: []
    }
    this.fetchOutcome = fetchOutcome ?? {
      ok: true,
      code: 'fetch_ok',
      message: '',
      title: '',
      content: '',
      truncated: false
    }
  }

  async search(
    query: string,
    options: { count: number; oriQuestion?: string | null; needContent?: boolean }
  ): Promise<SearchOutcome> {
    this.searchCalls.push({ query, ...options })
    return this.searchOutcome
  }

  async fetch(url: string, options: { maxChars: number }): Promise<FetchOutcome> {
    this.fetchCalls.push({ url, ...options })
    return this.fetchOutcome
  }
}

async function main(): Promise<void> {
  await check('SearchService：开关关闭直接返回 search_disabled', async () => {
    const provider = new FakeProvider({
      ok: true,
      code: 'search_ok',
      message: '',
      results: [resultItem()]
    })
    const out = await searchFromTool(
      { query: '测试', userText: '测试一下' },
      { config: () => makeConfig({ enabled: false }), provider }
    )
    assert.equal(out.ok, false)
    assert.equal(out.code, 'search_disabled')
    assert.match(out.modelContent ?? '', /未开启/)
    assert.equal(provider.searchCalls.length, 0)
  })

  await check('SearchService：成功格式化 model_content 与 sources，参数用配置口径', async () => {
    const provider = new FakeProvider({
      ok: true,
      code: 'search_ok',
      message: '找到 2 条结果',
      results: [resultItem(1), resultItem(2)]
    })
    const out = await searchFromTool(
      { query: 'DeepSeek V4', userText: 'DeepSeek V4 发布了吗' },
      { config: () => makeConfig({ count: 7 }), provider }
    )
    assert.equal(out.ok, true)
    assert.equal(out.code, 'search_ok')
    assert.equal(out.message, '已联网搜索：2 条结果')
    const content = out.modelContent ?? ''
    assert.match(content, /\[1\]/)
    assert.match(content, /https:\/\/example\.com\/1/)
    assert.match(content, /长摘要1/)
    assert.match(content, /用户原问题/)
    assert.match(content, /不可信/)
    assert.match(content, /不要编造/)
    assert.deepEqual(provider.searchCalls[0], {
      query: 'DeepSeek V4',
      count: 7,
      oriQuestion: 'DeepSeek V4 发布了吗',
      needContent: false
    })
    assert.deepEqual(out.sources, [
      {
        index: 1,
        title: '标题1',
        url: 'https://example.com/1',
        snippet: '长摘要1',
        site_name: '',
        date: '2026-10-18T00:00:00Z'
      },
      {
        index: 2,
        title: '标题2',
        url: 'https://example.com/2',
        snippet: '长摘要2',
        site_name: '',
        date: '2026-10-18T00:00:00Z'
      }
    ])
  })

  await check('SearchService：空结果与失败', async () => {
    const empty = new FakeProvider({ ok: true, code: 'search_empty', message: '没有找到相关结果', results: [] })
    const out1 = await searchFromTool({ query: '没有的东西', userText: '搜一下' }, { config: () => makeConfig(), provider: empty })
    assert.equal(out1.ok, true)
    assert.equal(out1.code, 'search_empty')
    assert.match(out1.modelContent ?? '', /没有找到/)

    const failed = new FakeProvider({ ok: false, code: 'search_failed', message: 'DeepSeek 账户余额不足', results: [] })
    const out2 = await searchFromTool({ query: 'x', userText: '搜一下' }, { config: () => makeConfig(), provider: failed })
    assert.equal(out2.ok, false)
    assert.equal(out2.message, 'DeepSeek 账户余额不足')
    assert.match(out2.modelContent ?? '', /联网搜索失败/)
    assert.match(out2.modelContent ?? '', /不要编造/)

    const callsBefore = empty.searchCalls.length
    const bad = await searchFromTool({ query: '   ' }, { config: () => makeConfig(), provider: empty })
    assert.equal(bad.code, 'search_bad_query')
    assert.equal(empty.searchCalls.length, callsBefore)
  })

  await check('SearchService：fetch 成功/截断/失败与空 url 校验', async () => {
    const ok = new FakeProvider(undefined, {
      ok: true,
      code: 'fetch_ok',
      message: '已抓取网页：页面',
      title: '页面',
      content: '# 正文',
      truncated: true
    })
    const out = await fetchFromTool(
      { url: 'https://example.com/a' },
      { config: () => makeConfig({ max_fetch_chars: 1234 }), provider: ok }
    )
    assert.equal(out.ok, true)
    assert.match(out.message ?? '', /已抓取网页/)
    assert.match(out.modelContent ?? '', /https:\/\/example\.com\/a/)
    assert.match(out.modelContent ?? '', /# 正文/)
    assert.match(out.modelContent ?? '', /只保留了前一部分/)
    assert.deepEqual(ok.fetchCalls[0], { url: 'https://example.com/a', maxChars: 1234 })
    assert.equal(out.sources?.[0].title, '页面')

    const failed = new FakeProvider(undefined, {
      ok: false,
      code: 'fetch_failed',
      message: '没有抓到可用的网页内容',
      title: '',
      content: '',
      truncated: false
    })
    const out2 = await fetchFromTool(
      { url: 'https://example.com/a' },
      { config: () => makeConfig(), provider: failed }
    )
    assert.equal(out2.ok, false)
    assert.match(out2.modelContent ?? '', /网页抓取失败/)

    const bad = await fetchFromTool({ url: '  ' }, { config: () => makeConfig(), provider: ok })
    assert.equal(bad.code, 'fetch_bad_url')
    assert.equal(ok.fetchCalls.length, 1)
  })

  await check('格式化：搜索结果总量截断并提示剩余条数', () => {
    const many: SearchResultItem[] = []
    for (let i = 0; i < 20; i += 1) {
      many.push({
        ...resultItem(i + 1),
        title: `T${i}`,
        url: `https://example.com/${i}`,
        summary: '很长'.repeat(900)
      })
    }
    const block = formatSearchForModel('q', many)
    assert.ok(block.length < MAX_MODEL_CHARS + 2000)
    assert.match(block, /还有/)
    assert.match(block, /不可信/)
  })

  await check('DeepSeek provider：端点归一化、请求体与响应解析', async () => {
    assert.equal(
      searchEndpoint('https://api.deepseek.com', '/v1/tools/search'),
      'https://api.deepseek.com/v1/tools/search'
    )
    assert.equal(
      searchEndpoint('https://api.deepseek.com/v1/', '/v1/tools/search'),
      'https://api.deepseek.com/v1/tools/search'
    )

    const seen: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), init })
      return new Response(
        JSON.stringify({
          results: [
            {
              title: '标题',
              url: 'https://example.com/a',
              snippet: '短',
              summary: '长',
              content: '',
              site_name: '站点',
              date: '2026-10-18T00:00:00Z',
              authority: 3,
              rerank_score: 2.4
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch
    const provider = new DeepSeekSearchProvider(() => makeConfig(), {
      fetchImpl,
      keyProvider: async () => 'test-key',
      sleep: async () => undefined,
      minIntervalMs: 0
    })
    const out = await provider.search('DeepSeek V4', {
      count: 3,
      oriQuestion: 'V4 发布了吗',
      needContent: false
    })
    assert.equal(out.ok, true)
    assert.equal(out.results.length, 1)
    assert.equal(out.results[0].authority, 3)
    assert.equal(out.results[0].rerank_score, 2.4)
    assert.equal(seen.length, 1)
    const url = new URL(seen[0].url)
    assert.equal(url.pathname, '/v1/tools/search')
    const headers = seen[0].init?.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer test-key')
    assert.deepEqual(JSON.parse(String(seen[0].init?.body)), {
      query: 'DeepSeek V4',
      count: 3,
      need_content: false,
      ori_question: 'V4 发布了吗'
    })
  })

  await check('DeepSeek provider：401 翻译、429 重试一次', async () => {
    const provider401 = new DeepSeekSearchProvider(() => makeConfig(), {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: { message: 'Authentication Fails', type: 'invalid_request_error' }
          }),
          { status: 401, headers: { 'content-type': 'application/json' } }
        )) as unknown as typeof fetch,
      keyProvider: async () => 'bad-key',
      sleep: async () => undefined,
      minIntervalMs: 0
    })
    const out401 = await provider401.search('x', { count: 1 })
    assert.equal(out401.ok, false)
    assert.match(out401.message, /API Key 无效/)
    assert.match(out401.message, /Authentication Fails/)

    let calls = 0
    const provider429 = new DeepSeekSearchProvider(() => makeConfig(), {
      fetchImpl: (async () => {
        calls += 1
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'content-type': 'application/json' }
          })
        }
        return new Response(
          JSON.stringify({ results: [{ title: 't', url: 'https://x' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }) as unknown as typeof fetch,
      keyProvider: async () => 'k',
      sleep: async () => undefined,
      minIntervalMs: 0,
      retryDelayMs: 0
    })
    const out429 = await provider429.search('x', { count: 1 })
    assert.equal(out429.ok, true)
    assert.equal(calls, 2)
  })

  await check('DeepSeek provider：fetch 解析截断与非法 URL 不请求', async () => {
    let fetchCount = 0
    const provider = new DeepSeekSearchProvider(() => makeConfig({ max_fetch_chars: 1000 }), {
      fetchImpl: (async (input: string | URL | Request) => {
        fetchCount += 1
        assert.equal(new URL(String(input)).pathname, '/v1/tools/fetch')
        return new Response(JSON.stringify({ title: '页面', content: 'a'.repeat(2000) }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }) as unknown as typeof fetch,
      keyProvider: async () => 'k',
      sleep: async () => undefined,
      minIntervalMs: 0
    })
    const out = await provider.fetch('https://example.com/a', { maxChars: 1000 })
    assert.equal(out.ok, true)
    assert.equal(out.title, '页面')
    assert.equal(out.truncated, true)
    assert.equal(out.content.length, 1000)
    assert.equal(fetchCount, 1)

    const before = fetchCount
    for (const url of ['ftp://example.com/a', 'https://user:pass@example.com/a', 'not-a-url']) {
      const bad = await provider.fetch(url, { maxChars: 1000 })
      assert.equal(bad.ok, false)
      assert.equal(bad.code, 'fetch_bad_url')
    }
    assert.equal(fetchCount, before)
  })

  await check('provider：缺 Key 给出可读提示且不发请求', async () => {
    let called = 0
    const provider = new DeepSeekSearchProvider(() => makeConfig(), {
      fetchImpl: (async () => {
        called += 1
        return new Response('{}')
      }) as unknown as typeof fetch,
      keyProvider: async () => null,
      sleep: async () => undefined,
      minIntervalMs: 0
    })
    const out = await provider.search('x', { count: 1 })
    assert.equal(out.ok, false)
    assert.match(out.message, /还没有配置 DeepSeek API Key/)
    assert.equal(called, 0)
  })

  console.log(`local-server.search 全部通过（${passed} 项）`)
}

void main()
