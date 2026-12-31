/**
 * 内置工具集（对齐 Python 端 modules/tools/builtin/ 的阶段 2b 子集：
 * 前端工具 open_settings / open_work + 联网工具 web_search / web_fetch）。
 * 提醒 / 记忆本 / 磁盘 / 系统巡检工具在阶段 3 注册进同一注册表。
 */
import type { SearchToolResult } from '../../shared/types'
import { ToolRegistry, type ToolSpec } from './registry'

export interface SearchServiceLike {
  searchFromTool(
    args: { query?: unknown; userText?: string }
  ): Promise<SearchToolResult>
  fetchFromTool(args: { url?: unknown }): Promise<SearchToolResult>
}

export interface BuiltinServices {
  search?: SearchServiceLike
}

function registerSearchTools(registry: ToolRegistry, search: SearchServiceLike): void {
  const webSearch = async (
    args: Record<string, unknown>,
    userText: string
  ): Promise<Record<string, unknown>> => {
    const result = await search.searchFromTool({ query: args.query, userText })
    return {
      ok: result.ok,
      code: result.code,
      message: result.message,
      model_content: result.modelContent,
      sources: result.sources
    }
  }
  const webFetch = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await search.fetchFromTool({ url: args.url })
    return {
      ok: result.ok,
      code: result.code,
      message: result.message,
      model_content: result.modelContent,
      sources: result.sources
    }
  }
  registry.register({
    name: 'web_search',
    description:
      '联网搜索实时网页（DeepSeek Search）。用户问最新/今天/最近/实时/' +
      '新闻/价格/天气/版本发布等当前信息，或明确说“搜一下/查一下/搜索”时调用。' +
      'query 用简洁关键词（1–128 字，支持 site: / -site: / "精确短语" / ' +
      'after: / before: 等语法）；不要搜索用户隐私或本地文件内容。' +
      '搜索结果会返回给你阅读；回答时用 [1][2] 标注来源，并在末尾列出' +
      '用到的标题与 URL。结果条数由用户设置决定，不要自己指定。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（1–128 字）' }
      },
      required: ['query']
    },
    executor: 'backend',
    handler: webSearch,
    needsUserText: true,
    feedback: true,
    ack: '我搜一下～'
  })
  registry.register({
    name: 'web_fetch',
    description:
      '抓取一个 http/https 网页并读取 Markdown 正文（DeepSeek Fetch）。' +
      '用户给出具体链接并让你看看/总结/读一下，或搜索结果里的页面需要' +
      '细读时调用。不要抓取需要登录、明显私密或本机/内网的地址。' +
      '抓到的正文会返回给你阅读；回答时注明本页标题与 URL。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要读取的网页地址（http/https）' }
      },
      required: ['url']
    },
    executor: 'backend',
    handler: webFetch,
    feedback: true,
    ack: '我看看这个网页～'
  })
}

export function buildDefaultRegistry(services: BuiltinServices = {}): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register({
    name: 'open_settings',
    description:
      '打开小兔的设置面板' +
      '（用户想改配置、换模型或服务商、改名字、主题、声音等时使用）',
    parameters: { type: 'object', properties: {} },
    executor: 'frontend',
    ack: '好嘞，设置给你开好啦~ 改完记得保存哦'
  })
  registry.register({
    name: 'open_work',
    description:
      '打开工作模式聊天窗（完整对话记录、历史导航、深度思考/联网搜索开关；' +
      '用户想展开长对话、回看历史或认真处理一件事时使用）',
    parameters: { type: 'object', properties: {} },
    executor: 'frontend',
    ack: '好，工作台给你打开啦~'
  })
  if (services.search) registerSearchTools(registry, services.search)
  return registry
}

export type { ToolSpec }
