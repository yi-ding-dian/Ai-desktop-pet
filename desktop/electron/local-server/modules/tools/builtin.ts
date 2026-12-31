/**
 * 内置工具集（对齐 Python 端 modules/tools/builtin/）：
 * 前端工具 open_settings/open_work + 联网搜索 + 提醒 + 记忆本 + 磁盘体检 + 系统巡检。
 */
import type { SearchToolResult } from '../../shared/types'
import { ToolRegistry, type ToolSpec } from './registry'

export interface SearchServiceLike {
  searchFromTool(args: { query?: unknown; userText?: string }): Promise<SearchToolResult>
  fetchFromTool(args: { url?: unknown }): Promise<SearchToolResult>
}

export interface ReminderServiceLike {
  createFromTool(text: string, dueAt: string, repeat?: string): Promise<Record<string, unknown>>
  listForTool(limit?: number): Promise<Record<string, unknown>>
  cancelFromTool(key: string): Promise<Record<string, unknown>>
}

export interface MemoryBookServiceLike {
  saveFromTool(items: unknown, options?: { allowProgram?: boolean }): Promise<Record<string, unknown>>
  listFromTool(kind?: string | null, limit?: number): Promise<Record<string, unknown>>
  renameFromTool(oldName: string, newName: string): Promise<Record<string, unknown>>
  deleteFromTool(
    names: unknown,
    userText?: string,
    options?: { trust?: boolean }
  ): Promise<Record<string, unknown>>
  prepareOpen(args: Record<string, unknown>, userText: string): Promise<Record<string, unknown>>
  prepareRunProgram(args: Record<string, unknown>, userText: string): Promise<Record<string, unknown>>
  prepareDeletePath(args: Record<string, unknown>, userText: string): Promise<Record<string, unknown>>
}

export interface DiskServiceLike {
  reportFromTool(): Promise<Record<string, unknown>>
  prepareClean(args: Record<string, unknown>, userText: string): Promise<Record<string, unknown>>
}

export interface SystemServiceLike {
  inspectFromTool(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

export interface BuiltinServices {
  search?: SearchServiceLike
  reminders?: ReminderServiceLike
  memoryBook?: MemoryBookServiceLike
  disk?: DiskServiceLike
  system?: SystemServiceLike
}

function stringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

function intArg(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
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
      properties: { query: { type: 'string', description: '搜索关键词（1–128 字）' } },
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
      properties: { url: { type: 'string', description: '要读取的网页地址（http/https）' } },
      required: ['url']
    },
    executor: 'backend',
    handler: webFetch,
    feedback: true,
    ack: '我看看这个网页～'
  })
}

function registerReminderTools(registry: ToolRegistry, reminders: ReminderServiceLike): void {
  registry.register({
    name: 'create_reminder',
    description:
      '创建定时提醒，到点后主动提醒用户。' +
      '用户说“提醒我 / 到点告诉我”时调用。' +
      '相对时间先按当前时间换算成绝对 ISO 时间再传。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '提醒内容（1–200 字）' },
        due_at: {
          type: 'string',
          description:
            '本地 ISO 8601 带时区偏移，如 2026-10-18T09:00:00+08:00；必须晚于当前时间，最多 5 年'
        },
        repeat: {
          type: 'string',
          enum: ['none', 'daily', 'weekdays', 'weekly'],
          description: 'none=一次性 / daily=每天 / weekdays=工作日 / weekly=每周'
        }
      },
      required: ['text', 'due_at']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) =>
      reminders.createFromTool(
        stringArg(args, 'text'),
        stringArg(args, 'due_at'),
        stringArg(args, 'repeat') || 'none'
      ),
    ack: '好嘞，提醒给你设好啦～'
  })
  registry.register({
    name: 'list_reminders',
    description: '查看用户当前还未触发的提醒（用户问“我有哪些提醒 / 待办”时调用）。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回几条（默认 20）' }
      }
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) => reminders.listForTool(intArg(args.limit, 20)),
    ack: '我看看有哪些提醒～'
  })
  registry.register({
    name: 'cancel_reminder',
    description:
      '取消一条未触发的提醒（用户说“取消 xx 提醒 / 不用提醒我了”时调用）。' +
      'key 可以传提醒 id，也可以传提醒内容里的关键词。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '提醒 id 或提醒内容中的关键词（如“交房租”）' }
      },
      required: ['key']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) => reminders.cancelFromTool(stringArg(args, 'key')),
    ack: '好，已经帮你取消啦～'
  })
}

function registerMemoryBookTools(registry: ToolRegistry, memoryBook: MemoryBookServiceLike): void {
  registry.register({
    name: 'save_item',
    description:
      '把用户要求记住的精确条目存到「记忆本」。' +
      '用户说“记住 / 收藏”链接、绝对路径、编号/单号，' +
      '或明确说“存到记忆本”时调用；偏好、事实、经历不要用本工具。' +
      'items 最多 10 条，同名更新；name 可省略（自动起名）。' +
      '可执行程序只能由用户在设置里手动添加；不要保存密码/密钥。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '短名字（可省略，自动起名）' },
              kind: {
                type: 'string',
                enum: ['link', 'path', 'text'],
                description: 'link/path/text（可省略自动判断）'
              },
              value: {
                type: 'string',
                description: '完整链接、绝对路径或编号/短文本'
              }
            },
            required: ['value']
          }
        }
      },
      required: ['items']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) => memoryBook.saveFromTool(args.items),
    ack: '记好啦～'
  })
  registry.register({
    name: 'list_items',
    description:
      '查看记忆本里的条目（用户问“我记了什么 / 有哪些链接 / 某个名字是什么”' +
      '或需要某个条目的具体地址/内容时调用）。会顺手检查本机路径是否还存在。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['link', 'path', 'text', 'program'],
          description: '只看某一类（省略=全部）'
        },
        limit: { type: 'integer', description: '最多返回几条（默认 50）' }
      }
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) =>
      memoryBook.listFromTool(stringArg(args, 'kind') || null, intArg(args.limit, 50)),
    ack: '我看看记忆本～'
  })
  registry.register({
    name: 'rename_item',
    description:
      '给记忆本里的条目改名（用户说“把 xx 改名叫 yy / 以后叫它 yy”时调用）。' +
      '新名字已被占用时会返回冲突，先问用户换一个。',
    parameters: {
      type: 'object',
      properties: {
        old_name: { type: 'string', description: '现在的名字' },
        new_name: { type: 'string', description: '新名字（1–30 字）' }
      },
      required: ['old_name', 'new_name']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) =>
      memoryBook.renameFromTool(stringArg(args, 'old_name'), stringArg(args, 'new_name')),
    ack: '好，改好啦～'
  })
  registry.register({
    name: 'delete_item',
    description:
      '只从记忆本删除**记录**，不删除磁盘上的任何文件/文件夹。' +
      '用户说“忘掉 / 别记了 / 从记忆本删掉 / 不要这条了”时调用；' +
      'names 是要删的名字数组。如果用户说的是“把某个文件夹删了”，' +
      '不要用本工具——用 delete_path（会弹确认气泡）。路径条目只说“删掉 X”' +
      '时先问清楚是删记录还是删文件，不要猜。',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'string' },
          description: '要删的记忆本条目名（用户话里明确提到的名字）'
        }
      },
      required: ['names']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>, userText: string) =>
      memoryBook.deleteFromTool(args.names, userText),
    needsUserText: true,
    ack: '好，已经忘掉啦～'
  })
  registry.register({
    name: 'open_item',
    description:
      '打开记忆本里的条目，或用户本轮消息里给出的网页链接。' +
      '优先传 name（记忆本条目名，如“博客”）；用户临时给了一个 http/https ' +
      '链接时传 url。打开本机文件/文件夹只支持记忆本里已保存的条目。' +
      '**程序条目不要用本工具**——要运行程序请用 run_program。' +
      '不要猜名字、不要改写链接；找不到就调用 list_items 或问用户。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '记忆本里的条目名' },
        url: { type: 'string', description: '临时链接（必须出现在用户本轮消息里）' }
      }
    },
    executor: 'frontend',
    prepare: (args, userText) => memoryBook.prepareOpen(args, userText),
    ack: '好，帮你打开～'
  })
  registry.register({
    name: 'delete_path',
    description:
      '删除本机真实存在的文件或文件夹（会先弹「删除 / 取消」确认气泡，' +
      '用户点删除后移入系统回收站，可恢复）。**只用于用户明确要求删除磁盘上的' +
      '文件/文件夹时**；只删记忆本记录请用 delete_item。参数 name（记忆本里的' +
      '路径条目名）或 path（用户本轮消息里给出的绝对路径），二选一。' +
      '路径条目只说“删掉 X”时先问清楚是删记录还是删文件。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '记忆本里的路径条目名' },
        path: { type: 'string', description: '用户本轮消息里明确给出的绝对路径' }
      }
    },
    executor: 'frontend',
    prepare: (args, userText) => memoryBook.prepareDeletePath(args, userText),
    ack: '好，我先跟你确认一下～'
  })
  registry.register({
    name: 'run_program',
    description:
      '启动本机程序（只启动本体、不带参数，不支持命令/管道）。' +
      '用户说“打开 / 运行 / 启动”某个程序或应用时调用。' +
      'name 用记忆本登记名或用户原话的应用名，不要翻译或猜测；' +
      'path 仅在用户本轮给出绝对路径时传。临时路径会先弹确认气泡。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '记忆本程序名或用户原话的应用名（不要改写）' },
        path: { type: 'string', description: '用户本轮给出的可执行文件绝对路径' }
      }
    },
    executor: 'frontend',
    prepare: (args, userText) => memoryBook.prepareRunProgram(args, userText),
    ack: '好，我去启动～'
  })
}

const DISK_KEYS = [
  'user_temp',
  'chrome_cache',
  'edge_cache',
  'firefox_cache',
  'thumbnails',
  'user_cache',
  'browser_cache'
]

function registerDiskTools(registry: ToolRegistry, disk: DiskServiceLike): void {
  registry.register({
    name: 'disk_report',
    description:
      '只读查看本机各磁盘容量和常见临时/缓存目录占用，给出可清理建议。' +
      '用户问“C 盘还有多少空间 / 磁盘满了 / 哪些数据可以清理”时调用。' +
      '本工具不会删除任何文件；清理建议让用户自己确认操作。',
    parameters: { type: 'object', properties: {} },
    executor: 'backend',
    handler: () => disk.reportFromTool(),
    feedback: true,
    ack: '好，我看看磁盘～'
  })
  registry.register({
    name: 'clean_disk',
    description:
      '清理磁盘缓存/临时目录（只处理 disk_report 返回的白名单 key）。' +
      '会先弹「清理 / 取消」确认气泡，用户点清理后才把内容移入回收站' +
      '（可恢复；正在使用的文件会跳过）。只有用户明确要求清理时才调用；' +
      '用户点确认前不要说已经清理完。',
    parameters: {
      type: 'object',
      properties: {
        targets: {
          type: 'array',
          items: { type: 'string', enum: DISK_KEYS },
          minItems: 1,
          maxItems: 7,
          description: '要清理的缓存 key，必须来自 disk_report 的「小兔可代清理」列表；不要自己编路径'
        }
      },
      required: ['targets']
    },
    executor: 'frontend',
    prepare: (args, userText) => disk.prepareClean(args, userText),
    ack: '好，我先跟你确认一下～'
  })
}

const SYSTEM_OPS = [
  'system_info',
  'drives',
  'top_dirs',
  'largest_files',
  'startup_items',
  'installed_apps',
  'services',
  'processes'
]

function registerSystemTools(registry: ToolRegistry, system: SystemServiceLike): void {
  registry.register({
    name: 'inspect_system',
    description:
      '只读查看本机系统信息：系统配置、磁盘容量、目录占用、最大文件、' +
      '启动项、已安装程序、服务、进程。不执行任意命令、不读写文件正文、' +
      '不 kill 进程、不启停服务。用户问“电脑配置/启动项/装了什么/' +
      '哪些服务在跑/哪个文件夹大/最大的文件”时调用。' +
      'top_dirs/largest_files 的 path 必须是本地绝对目录；limit 默认 10。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: SYSTEM_OPS },
        path: {
          type: 'string',
          description: 'top_dirs / largest_files 的本地绝对目录；其他 op 忽略'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '返回条数，默认 10'
        }
      },
      required: ['op']
    },
    executor: 'backend',
    handler: (args: Record<string, unknown>) => system.inspectFromTool(args),
    feedback: true,
    ack: '好，我看看～'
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
  if (services.reminders) registerReminderTools(registry, services.reminders)
  if (services.memoryBook) registerMemoryBookTools(registry, services.memoryBook)
  if (services.search) registerSearchTools(registry, services.search)
  if (services.disk) registerDiskTools(registry, services.disk)
  if (services.system) registerSystemTools(registry, services.system)
  return registry
}

export type { ToolSpec }
