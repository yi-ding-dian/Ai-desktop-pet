/**
 * 联网搜索 / 网页抓取用例（对齐 Python 端 application/search_service.py）。
 *
 * 开关来自 config.toml [search]（「设置 → 搜索」是唯一口径）；结果转成主进程使用的
 * 驼峰契约：ok/code/message/modelContent/sources。
 */
import { loadConfig, type SearchConfigData } from '../../shared/config'
import { getActiveLlmKey } from '../../shared/secrets'
import type { SearchSourceItem, SearchToolResult } from '../../shared/types'
import {
  formatFetchErrorForModel,
  formatFetchForModel,
  formatSearchEmptyForModel,
  formatSearchErrorForModel,
  formatSearchForModel
} from './format'
import { DeepSeekSearchProvider, type SearchProvider } from './provider'

export interface SearchDeps {
  configPath?: string
  /** 测试注入配置（缺省 loadConfig(configPath).search） */
  config?: () => SearchConfigData
  /** 测试注入 provider（缺省 DeepSeek 实现） */
  provider?: SearchProvider
  /** 注入给默认 DeepSeek provider 的 fetch（测试用） */
  fetchImpl?: typeof fetch
  /** 注入 key 解析（缺省按默认 config 路径读取当前档案 key） */
  keyProvider?: () => Promise<string | null>
}

function disabledResult(): SearchToolResult {
  return {
    ok: false,
    code: 'search_disabled',
    message: '联网搜索还没开，去设置 → 搜索里打开开关～',
    modelContent:
      '[联网搜索未开启] 请告诉用户去“设置 → 搜索”打开「联网搜索」开关；这次不要编造搜索结果。'
  }
}

async function defaultKeyProvider(): Promise<string | null> {
  try {
    const config = loadConfig()
    return await getActiveLlmKey(config)
  } catch {
    return null
  }
}

let defaultProvider: DeepSeekSearchProvider | null = null

function getDefaultProvider(): DeepSeekSearchProvider {
  if (!defaultProvider) {
    defaultProvider = new DeepSeekSearchProvider(() => loadConfig().search, {
      keyProvider: defaultKeyProvider
    })
  }
  return defaultProvider
}

/** 测试用：重置模块级默认 provider（避免跨用例的状态影响）。 */
export function resetDefaultSearchProvider(): void {
  defaultProvider = null
}

function resolveConfig(deps: SearchDeps): SearchConfigData {
  if (deps.config) return deps.config()
  return loadConfig(deps.configPath).search
}

function resolveProvider(deps: SearchDeps): SearchProvider {
  if (deps.provider) return deps.provider
  if (deps.config || deps.fetchImpl || deps.keyProvider) {
    return new DeepSeekSearchProvider(() => resolveConfig(deps), {
      fetchImpl: deps.fetchImpl,
      keyProvider: deps.keyProvider ?? defaultKeyProvider
    })
  }
  return getDefaultProvider()
}

export async function searchFromTool(
  args: { query?: unknown; userText?: string },
  deps: SearchDeps = {}
): Promise<SearchToolResult> {
  const cfg = resolveConfig(deps)
  if (!cfg.enabled) return disabledResult()

  const query = typeof args.query === 'string' ? args.query.trim() : ''
  if (!query) {
    return {
      ok: false,
      code: 'search_bad_query',
      message: '要搜索什么？给我一个关键词就行～',
      modelContent: '[联网搜索失败] 没有提供搜索词。请先问用户想搜什么，不要编造结果。'
    }
  }
  const userText = args.userText || ''
  const count = Math.max(1, Math.min(50, Math.trunc(cfg.count)))
  const provider = resolveProvider(deps)
  const outcome = await provider.search(query, {
    count,
    oriQuestion: userText || null,
    needContent: cfg.need_content
  })
  if (!outcome.ok) {
    return {
      ok: false,
      code: outcome.code,
      message: outcome.message,
      modelContent: formatSearchErrorForModel(outcome.message)
    }
  }
  if (outcome.results.length === 0) {
    return {
      ok: true,
      code: outcome.code,
      message: '没有找到相关结果',
      modelContent: formatSearchEmptyForModel(query)
    }
  }
  const sources: SearchSourceItem[] = outcome.results.map((item, index) => ({
    index: index + 1,
    title: item.title.trim(),
    url: item.url.trim(),
    snippet: (item.summary || item.snippet || '').trim().slice(0, 300),
    site_name: (item.site_name || '').trim(),
    date: (item.date || '').trim()
  }))
  return {
    ok: true,
    code: 'search_ok',
    message: `已联网搜索：${outcome.results.length} 条结果`,
    modelContent: formatSearchForModel(query, outcome.results, userText || null),
    sources
  }
}

export async function fetchFromTool(
  args: { url?: unknown },
  deps: SearchDeps = {}
): Promise<SearchToolResult> {
  const cfg = resolveConfig(deps)
  if (!cfg.enabled) return disabledResult()

  const url = typeof args.url === 'string' ? args.url.trim() : ''
  if (!url) {
    return {
      ok: false,
      code: 'fetch_bad_url',
      message: '要读取哪个网页？给我一个 http/https 链接～',
      modelContent: '[网页抓取失败] 没有提供网址。请先问用户要读取哪个链接，不要编造内容。'
    }
  }
  const provider = resolveProvider(deps)
  const outcome = await provider.fetch(url, { maxChars: cfg.max_fetch_chars })
  if (!outcome.ok) {
    return {
      ok: false,
      code: outcome.code,
      message: outcome.message,
      modelContent: formatFetchErrorForModel(outcome.message)
    }
  }
  const title = (outcome.title || url).trim()
  return {
    ok: true,
    code: 'fetch_ok',
    message: `已抓取网页：${title.slice(0, 60)}`,
    modelContent: formatFetchForModel({
      title: outcome.title,
      url,
      content: outcome.content,
      truncated: outcome.truncated
    }),
    sources: [
      {
        index: 1,
        title,
        url,
        snippet: outcome.content.trim().slice(0, 300),
        site_name: '',
        date: ''
      }
    ]
  }
}
