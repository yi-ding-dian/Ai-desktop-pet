/**
 * DeepSeek Search / Fetch 实现（对齐 Python 端 modules/search/deepseek.py）。
 *
 * 官方接口（与对话 API 同一 Bearer Key，独立的原始 JSON 端点）：
 *  - POST https://api.deepseek.com/v1/tools/search
 *  - POST https://api.deepseek.com/v1/tools/fetch
 * 计费：Search / Fetch 各 ¥5 / 1000 次成功请求；失败/无结果/超时不计费；各 5 QPS。
 */
import type { SearchConfigData } from '../../shared/config'

const MIN_INTERVAL_MS = 210
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])
const RETRY_DELAY_MS = 600
const API_MESSAGE_LIMIT = 200

const STATUS_MESSAGES: Record<number, string> = {
  400: '搜索/抓取请求不合法',
  401: 'DeepSeek API Key 无效或未配置',
  402: 'DeepSeek 账户余额不足',
  403: '抓取被目标站点或安全策略拒绝',
  404: '没有抓到可用的网页内容',
  408: '请求超时',
  413: '请求内容过大',
  429: '请求太频繁（Search / Fetch 各 5 QPS）',
  500: 'DeepSeek 搜索服务内部错误',
  504: 'DeepSeek 下游请求超时'
}

export interface SearchResultItem {
  title: string
  url: string
  snippet: string
  summary: string
  content: string
  site_name: string | null
  date: string | null
  authority: number
  rerank_score: number
}

export interface SearchOutcome {
  ok: boolean
  code: string
  message: string
  results: SearchResultItem[]
}

export interface FetchOutcome {
  ok: boolean
  code: string
  message: string
  title: string
  content: string
  truncated: boolean
}

export interface SearchProvider {
  search(
    query: string,
    options: { count: number; oriQuestion?: string | null; needContent?: boolean }
  ): Promise<SearchOutcome>
  fetch(url: string, options: { maxChars: number }): Promise<FetchOutcome>
}

export interface SearchProviderDeps {
  /** 测试注入 fetch；缺省用全局 fetch */
  fetchImpl?: typeof fetch
  keyProvider?: () => Promise<string | null>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** 两次请求的最小间隔（测试可调小）；默认 210ms */
  minIntervalMs?: number
  retryDelayMs?: number
}

/** 拼官方端点；容忍用户在 base_url 末尾带上 /v1。 */
export function searchEndpoint(baseUrl: string, path: string): string {
  let base = (baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '')
  if (base.endsWith('/v1')) base = base.slice(0, -3).replace(/\/+$/, '')
  return `${base}${path}`
}

function validateFetchUrl(url: string): string | null {
  if (!url) return '网页地址不能为空'
  if (url.length > 8192) return '网页地址太长（最多 8192 字）'
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return '网页地址格式不对'
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname
  ) {
    return '只支持 http/https 网页地址'
  }
  if (parsed.username || parsed.password) return '网页地址不能带用户名或密码'
  return null
}

function parseResults(data: Record<string, unknown> | null): SearchResultItem[] {
  const raw = data ? data.results : undefined
  if (!Array.isArray(raw)) return []
  const results: SearchResultItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    let authority = -1
    if (record.authority !== undefined && record.authority !== null) {
      const parsed = Number(record.authority)
      authority = Number.isFinite(parsed) ? Math.trunc(parsed) : -1
    }
    let score = 0
    if (record.rerank_score !== undefined && record.rerank_score !== null) {
      const parsed = Number(record.rerank_score)
      score = Number.isFinite(parsed) ? parsed : 0
    }
    results.push({
      title: String(record.title ?? ''),
      url: String(record.url ?? ''),
      snippet: String(record.snippet ?? ''),
      summary: String(record.summary ?? ''),
      content: String(record.content ?? ''),
      site_name: record.site_name != null ? String(record.site_name) : null,
      date: record.date != null ? String(record.date) : null,
      authority,
      rerank_score: score
    })
  }
  return results
}

async function apiErrorMessage(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as unknown
    if (!data || typeof data !== 'object') return ''
    const error = (data as Record<string, unknown>).error
    if (typeof error === 'string') return error.trim()
    if (error && typeof error === 'object' && !Array.isArray(error)) {
      const message = (error as Record<string, unknown>).message
      if (typeof message === 'string') return message.trim()
    }
    return ''
  } catch {
    return ''
  }
}

export class DeepSeekSearchProvider implements SearchProvider {
  private readonly config: () => SearchConfigData
  private readonly deps: SearchProviderDeps
  private throttleChain: Promise<void> = Promise.resolve()
  private lastCall = 0

  constructor(config: () => SearchConfigData, deps: SearchProviderDeps = {}) {
    this.config = config
    this.deps = deps
  }

  async search(
    query: string,
    options: { count: number; oriQuestion?: string | null; needContent?: boolean }
  ): Promise<SearchOutcome> {
    const cfg = this.config()
    let text = (query || '').trim()
    if (!text) return { ok: false, code: 'search_bad_query', message: '搜索词不能为空', results: [] }
    if (text.length > 128) text = text.slice(0, 128)
    const payload: Record<string, unknown> = {
      query: text,
      count: Math.max(1, Math.min(50, Math.trunc(options.count))),
      need_content: Boolean(options.needContent)
    }
    if (options.oriQuestion && options.oriQuestion.trim()) {
      payload.ori_question = options.oriQuestion.trim().slice(0, 128)
    }
    const { data, error } = await this.post(cfg, '/v1/tools/search', payload)
    if (error) return { ok: false, code: 'search_failed', message: error, results: [] }
    const results = parseResults(data)
    if (results.length === 0) {
      return { ok: true, code: 'search_empty', message: '没有找到相关结果', results: [] }
    }
    return { ok: true, code: 'search_ok', message: `找到 ${results.length} 条结果`, results }
  }

  async fetch(url: string, options: { maxChars: number }): Promise<FetchOutcome> {
    const cfg = this.config()
    const text = (url || '').trim()
    const problem = validateFetchUrl(text)
    if (problem) return { ok: false, code: 'fetch_bad_url', message: problem, title: '', content: '', truncated: false }
    const { data, error } = await this.post(cfg, '/v1/tools/fetch', { url: text })
    if (error) return { ok: false, code: 'fetch_failed', message: error, title: '', content: '', truncated: false }

    const title = data && typeof data.title === 'string' ? data.title : ''
    let content = data && typeof data.content === 'string' ? data.content : ''
    if (!content.trim()) {
      return {
        ok: false,
        code: 'fetch_empty',
        message: '没有抓到可用的网页内容（页面可能被拦截、需要登录，或没有正文）',
        title,
        content: '',
        truncated: false
      }
    }
    const limit = Math.max(1_000, Math.min(50_000, Math.trunc(options.maxChars)))
    const truncated = content.length > limit
    if (truncated) content = content.slice(0, limit)
    return {
      ok: true,
      code: 'fetch_ok',
      message: `已抓取网页：${title || text}`,
      title,
      content,
      truncated
    }
  }

  private async post(
    cfg: SearchConfigData,
    path: string,
    payload: Record<string, unknown>
  ): Promise<{ data: Record<string, unknown> | null; error: string }> {
    const key = String((await this.deps.keyProvider?.()) ?? '').trim()
    if (!key) {
      return { data: null, error: '还没有配置 DeepSeek API Key（设置 → LLM 里填）' }
    }
    const url = searchEndpoint(cfg.base_url, path)
    const headers = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    }
    const fetchImpl = this.deps.fetchImpl ?? fetch
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const retryDelay = this.deps.retryDelayMs ?? RETRY_DELAY_MS
    const timeoutMs = Math.max(1, cfg.timeout_seconds) * 1000

    let response: Response | null = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await this.throttle()
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs)
        })
      } catch (err) {
        const name = (err as Error | undefined)?.name ?? ''
        if (name === 'TimeoutError' || name === 'AbortError') {
          return { data: null, error: `请求超时（${cfg.timeout_seconds} 秒）` }
        }
        console.warn('[local-server] DeepSeek Search 网络错误：', (err as Error)?.name ?? 'Error')
        return { data: null, error: '连不上 DeepSeek 搜索服务（网络或代理问题）' }
      }
      if (RETRYABLE_STATUS.has(response.status) && attempt === 0) {
        await sleep(retryDelay)
        continue
      }
      break
    }
    if (!response) {
      return { data: null, error: '连不上 DeepSeek 搜索服务（网络或代理问题）' }
    }
    if (response.status !== 200) {
      const apiMessage = await apiErrorMessage(response)
      let friendly = STATUS_MESSAGES[response.status] ?? `联网搜索失败（HTTP ${response.status}）`
      if (apiMessage) friendly = `${friendly}：${apiMessage.slice(0, API_MESSAGE_LIMIT)}`
      return { data: null, error: friendly }
    }
    let raw: unknown
    try {
      raw = await response.json()
    } catch {
      return { data: null, error: '搜索服务返回了无法解析的结果' }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { data: null, error: '搜索服务返回了无法识别的结果' }
    }
    return { data: raw as Record<string, unknown>, error: '' }
  }

  /** 账号级 5 QPS：任意两次请求之间至少间隔 0.21s（串行排队）。 */
  private async throttle(): Promise<void> {
    const previous = this.throttleChain
    let release!: () => void
    this.throttleChain = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      const now = this.deps.now ?? Date.now
      const minInterval = this.deps.minIntervalMs ?? MIN_INTERVAL_MS
      const wait = minInterval - (now() - this.lastCall)
      if (wait > 0) {
        const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
        await sleep(wait)
      }
      this.lastCall = now()
    } finally {
      release()
    }
  }
}
