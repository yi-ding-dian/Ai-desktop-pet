/**
 * config.toml 读取与保留注释的行级写回（对齐 Python 端 shared/config.py 的语义）。
 *
 * - 读取：smol-toml 解析 + 默认值补齐 + 规范化（llm 档案列表/active_profile/主字段同步）；
 * - 写回：只改指定字段所在行（保留用户手写注释、其它字段与排版），原子落盘；
 * - API key 不写入本文件（存 keyring / llm_secret.json，见 shared/secrets.ts）。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { parse as parseToml } from 'smol-toml'
import { getConfigPath } from './paths'

export const DEFAULT_CONFIG_TEMPLATE = `# AI 桌面宠物配置文件（可手工编辑，设置面板修改后也会写回此文件）
# 注意：API key 不写入此文件（存系统 keyring）。

[llm]
# OpenAI 兼容端点：留空 = 未配置（首启引导里选服务商，或手工填，如 https://api.deepseek.com/v1）
base_url    = ""
model       = "deepseek-flash"
# 多个模型/Key 配置（设置 → LLM 管理）：[[llm.profiles]] 存全部配置，active_profile 指定当前生效；
# base_url / model 始终同步为当前生效配置（旧读取方直接读这两个字段）。API key 仍存系统 keyring（按配置各一条）。
active_profile = "default"
temperature = 0.8
# 最大回复长度：推理型模型（如 deepseek-flash）的思考过程也消耗 token，需给足
max_tokens  = 768
# 上下文预算（tokens）：历史 + 记忆 + 文件 + 问题超过此值时先丢历史；文件仍超则拒绝。
# 注意不要超过所用模型的实际上下文窗口（8,000–200,000）。
context_tokens = 100000

[embedding]
mode  = "follow"   # follow=复用对话服务商 / custom=单独配置
model = ""

[pet]
name     = "小兔"
scale    = 1.0
idle_fps = 10
# 回复气泡自动收起时间（秒）：0 = 不自动收起；其余范围 5–300
bubble_idle_seconds = 30
# 宠物是否跟随工作模式窗口 / 教学黑板（false = 打开时留在原地不移动）
follow_window = true

[voice]            # Phase 2：语音播报（TTS）
enabled  = true
provider = "edge"
voice    = "zh-CN-XiaoxiaoNeural"

[behavior]         # Phase 3：自主行为引擎
enabled            = true
proactive_enabled  = true
greeting           = true
# 免打扰时段（本地时间，可跨午夜；空 = 无免打扰）：命中期间不做任何自主行为
quiet_hours        = []
# 自主行为的空闲间隔（秒）——两次行为之间的随机等待范围
idle_min_seconds   = 10.0
idle_max_seconds   = 40.0

[memory]           # Phase 3：长期记忆（结构化 + 规则召回；向量待网关支持 embedding）
enabled                = true
idle_seconds           = 300   # 会话空闲多久后触发记忆提取（秒）
check_interval_seconds = 15    # 空闲扫描周期（秒）

[files]            # 文件分析：本地文本/代码文件的读取限额
# 本轮所有附件正文合计上限（字）。超过直接拒绝、不调用模型（1,000–100,000）
max_chars    = 20000
# 单个文件字节上限（超过则不读入；默认 20MB）
max_bytes    = 20971520
# 图片（需要多模态模型）：PNG/JPEG/WebP/GIF，单张上限 8MB
allow_images    = true
max_image_bytes = 8388608
# 单轮最多几个文件/图片
max_per_turn = 3

[reminders]        # 提醒：到点宠物主动气泡 + 可选语音（2026-10-18）
enabled                     = true
# 到点是否语音播报（默认关闭：气泡一定会出，语音只是附加通道；全局语音关闭时自动静默）
voice                       = false
# 免打扰时段策略：normal=照常提醒 / silent=只出气泡不出声（时段沿用 [behavior].quiet_hours）
quiet_hours_policy          = "normal"
# 一次最多合并/补报几条提醒（1–10；同一轮到期的会合并成一条列表气泡）
max_catchup                 = 10
# 宠物隐藏时是否补系统通知
os_notification_when_hidden = true
# 二期"稍后提醒"默认分钟数（当前仅存配置）
snooze_minutes              = 10

[agent]            # 任务模式（2026-10-25）
# 默认工作区：新任务从这里开始执行；留空 = 平台默认
#（Windows / Linux 都是「用户文档目录/ai-desktop-pet」）。
# 必须是绝对路径；目录不存在时任务页会报错让你重新选择，不会静默换目录。
default_workspace = ""
# 任务页顶部显示项（默认都关闭；开启余额后每 10 分钟查询一次）
show_balance = false
show_model   = false
show_cost    = false
# 任务模式思考强度：low / high / max（默认 high；下次新任务生效）
thinking_level = "high"
# 命令沙箱（Linux 用 bubblewrap）：开启后 bash 默认在沙箱内执行
#（系统只读、仅工作区可写、/tmp 独立、默认断网）；需要联网/出沙箱会请用户确认。
# 保存时同步到主进程；bwrap 不可用或非 Linux 自动降级为直接执行。
sandbox = true
# 自动压缩上下文：上下文占用达到 80% 时在下一轮开始前自动摘要压缩历史（默认开启）
auto_compact = true

[search]           # 联网搜索（DeepSeek Search / Fetch，2026-10-18；默认开启）
# 打开后模型可调用 web_search / web_fetch：先搜网页、读结果，再回答。
# 计费：Search / Fetch 各 ¥5 / 1000 次成功请求；北京时间 2026-11-01 00:00 起计费
#（失败、无结果、超时不计费；count 不影响单次价格）。API Key 复用 [llm] 的 DeepSeek Key。
enabled          = true
# DeepSeek 官方接口根地址（不是对话 base_url；换网关时可改）
base_url         = "https://api.deepseek.com"
# 每次搜索返回几条（1–50；默认 5，控制上下文与 token）
count            = 5
# 是否让 Search 直接返回网页正文（默认 false：用 summary，正文交给 web_fetch）
need_content     = false
# 单次请求超时（秒）
timeout_seconds  = 15
# web_fetch 注入给模型的正文上限（字）；超出截断
max_fetch_chars  = 6000
`

export interface LlmProfileConfig {
  id: string
  name: string
  base_url: string
  model: string
}

export interface LlmConfigData {
  base_url: string
  model: string
  active_profile: string
  profiles: LlmProfileConfig[]
  temperature: number
  max_tokens: number
  context_tokens: number
}

export type ThinkingLevel = 'low' | 'high' | 'max'

export interface AgentConfigData {
  default_workspace: string
  show_balance: boolean
  show_model: boolean
  show_cost: boolean
  thinking_level: ThinkingLevel
  sandbox: boolean
  auto_compact: boolean
}

export interface SearchConfigData {
  enabled: boolean
  base_url: string
  count: number
  need_content: boolean
  timeout_seconds: number
  max_fetch_chars: number
}

export interface FilesConfigData {
  max_chars: number
  max_bytes: number
  max_per_turn: number
  allow_images: boolean
  max_image_bytes: number
}

export interface EmbeddingConfigData {
  mode: string
  model: string
}

export interface PetConfigData {
  name: string
  scale: number
  idle_fps: number
  bubble_idle_seconds: number
  follow_window: boolean
}

export interface VoiceConfigData {
  enabled: boolean
  provider: string
  voice: string
}

export interface BehaviorConfigData {
  enabled: boolean
  proactive_enabled: boolean
  greeting: boolean
  quiet_hours: string[]
  idle_min_seconds: number
  idle_max_seconds: number
}

export interface MemoryConfigData {
  enabled: boolean
  idle_seconds: number
  check_interval_seconds: number
}

export interface RemindersConfigData {
  enabled: boolean
  voice: boolean
  quiet_hours_policy: string
  max_catchup: number
  os_notification_when_hidden: boolean
  snooze_minutes: number
}

export interface AppConfigData {
  llm: LlmConfigData
  embedding: EmbeddingConfigData
  pet: PetConfigData
  voice: VoiceConfigData
  behavior: BehaviorConfigData
  memory: MemoryConfigData
  files: FilesConfigData
  reminders: RemindersConfigData
  search: SearchConfigData
  agent: AgentConfigData
}

export class ConfigError extends Error {}

function isAbsolutePathForConfig(path: string): boolean {
  return isAbsolute(path)
}

function dirnamePathForConfig(path: string): string {
  return dirname(path)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strField(rec: Record<string, unknown>, key: string, fallback: string, where: string): string {
  const value = rec[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new ConfigError(`${where}.${key} 必须是字符串`)
  return value
}

function boolField(rec: Record<string, unknown>, key: string, fallback: boolean, where: string): boolean {
  const value = rec[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`${where}.${key} 必须是布尔值`)
  return value
}

function intField(rec: Record<string, unknown>, key: string, fallback: number, where: string): number {
  const value = rec[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${where}.${key} 必须是数字`)
  }
  return Math.trunc(value)
}

function floatField(rec: Record<string, unknown>, key: string, fallback: number, where: string): number {
  const value = rec[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${where}.${key} 必须是数字`)
  }
  return value
}

function rangeCheck(value: number, min: number, max: number, message: string): number {
  if (value < min || value > max) throw new ConfigError(message)
  return value
}

function defaultLlm(): LlmConfigData {
  return {
    base_url: '',
    model: 'deepseek-flash',
    active_profile: 'default',
    profiles: [{ id: 'default', name: '默认配置', base_url: '', model: 'deepseek-flash' }],
    temperature: 0.8,
    max_tokens: 768,
    context_tokens: 100_000
  }
}

function defaultAgent(): AgentConfigData {
  return {
    default_workspace: '',
    show_balance: false,
    show_model: false,
    show_cost: false,
    thinking_level: 'high',
    sandbox: true,
    auto_compact: true
  }
}

function defaultSearch(): SearchConfigData {
  return {
    enabled: true,
    base_url: 'https://api.deepseek.com',
    count: 5,
    need_content: false,
    timeout_seconds: 15,
    max_fetch_chars: 6000
  }
}

function defaultFiles(): FilesConfigData {
  return {
    max_chars: 20_000,
    max_bytes: 20 * 1024 * 1024,
    max_per_turn: 3,
    allow_images: true,
    max_image_bytes: 8 * 1024 * 1024
  }
}

function defaultEmbedding(): EmbeddingConfigData {
  return { mode: 'follow', model: '' }
}

function defaultPet(): PetConfigData {
  return { name: '小兔', scale: 1.0, idle_fps: 10, bubble_idle_seconds: 30, follow_window: true }
}

function defaultVoice(): VoiceConfigData {
  return { enabled: true, provider: 'edge', voice: 'zh-CN-XiaoxiaoNeural' }
}

function defaultBehavior(): BehaviorConfigData {
  return {
    enabled: true,
    proactive_enabled: true,
    greeting: true,
    quiet_hours: [],
    idle_min_seconds: 10.0,
    idle_max_seconds: 40.0
  }
}

function defaultMemory(): MemoryConfigData {
  return { enabled: true, idle_seconds: 300, check_interval_seconds: 15 }
}

function defaultReminders(): RemindersConfigData {
  return {
    enabled: true,
    voice: false,
    quiet_hours_policy: 'normal',
    max_catchup: 10,
    os_notification_when_hidden: true,
    snooze_minutes: 10
  }
}

/** 校验并规范化一个已解析的配置对象（设置 patch 合并后验证用）。 */
export function validateConfigObject(raw: unknown): AppConfigData {
  return normalizeConfig(raw)
}

export function defaultConfig(): AppConfigData {
  return {
    llm: defaultLlm(),
    embedding: defaultEmbedding(),
    pet: defaultPet(),
    voice: defaultVoice(),
    behavior: defaultBehavior(),
    memory: defaultMemory(),
    files: defaultFiles(),
    reminders: defaultReminders(),
    search: defaultSearch(),
    agent: defaultAgent()
  }
}

function normalizeLlm(raw: unknown): LlmConfigData {
  const def = defaultLlm()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [llm] 段格式不正确')
  const hasMain = 'base_url' in raw || 'model' in raw
  let baseUrl = strField(raw, 'base_url', '', 'llm')
  let model = strField(raw, 'model', 'deepseek-flash', 'llm')
  if (model.trim() === '') throw new ConfigError('llm.model 不能为空')

  const profiles: LlmProfileConfig[] = []
  const rawProfiles = raw.profiles
  if (rawProfiles !== undefined && rawProfiles !== null) {
    if (!Array.isArray(rawProfiles)) throw new ConfigError('llm.profiles 必须是数组')
    for (const item of rawProfiles) {
      if (!isRecord(item)) throw new ConfigError('llm.profiles 的条目必须是对象')
      const id = strField(item, 'id', '', 'llm.profiles')
      if (!id.trim() || id.length > 40 || !/^[A-Za-z0-9_-]+$/.test(id)) {
        throw new ConfigError('llm.profiles[].id 只能是字母/数字/下划线/连字符（1–40 字符）')
      }
      const rawName = strField(item, 'name', id, 'llm.profiles')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ')
      const name = rawName.trim() || id
      if (name.length > 40) throw new ConfigError('配置名称过长（最多 40 字）')
      if (profiles.length >= 20) throw new ConfigError('llm.profiles 最多 20 个配置')
      if (profiles.some((existing) => existing.id === id)) {
        throw new ConfigError('llm.profiles 的 id 不能重复')
      }
      profiles.push({
        id,
        name,
        base_url: strField(item, 'base_url', '', 'llm.profiles'),
        model: strField(item, 'model', 'deepseek-flash', 'llm.profiles') || 'deepseek-flash'
      })
    }
  }

  let active = strField(raw, 'active_profile', 'default', 'llm') || 'default'
  if (profiles.length === 0) {
    profiles.push({ id: 'default', name: '默认配置', base_url: baseUrl, model })
    active = 'default'
  }
  if (!profiles.some((item) => item.id === active)) {
    active = profiles.some((item) => item.id === 'default') ? 'default' : profiles[0].id
  }
  const activeItem = profiles.find((item) => item.id === active)!
  if (hasMain) {
    // 主字段显式提供时以主字段为准（与 Python model_validator 的 explicit_main 语义一致）
    activeItem.base_url = baseUrl
    activeItem.model = model
  } else {
    baseUrl = activeItem.base_url
    model = activeItem.model
  }

  return {
    base_url: baseUrl,
    model,
    active_profile: active,
    profiles,
    temperature: floatField(raw, 'temperature', def.temperature, 'llm'),
    max_tokens: intField(raw, 'max_tokens', def.max_tokens, 'llm'),
    context_tokens: rangeCheck(
      intField(raw, 'context_tokens', def.context_tokens, 'llm'),
      8_000,
      200_000,
      'llm.context_tokens 必须在 8,000–200,000 之间'
    )
  }
}

function normalizeAgent(raw: unknown): AgentConfigData {
  const def = defaultAgent()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [agent] 段格式不正确')
  const level = strField(raw, 'thinking_level', def.thinking_level, 'agent')
  if (level !== 'low' && level !== 'high' && level !== 'max') {
    throw new ConfigError('agent.thinking_level 只能是 low / high / max')
  }
  const workspace = strField(raw, 'default_workspace', def.default_workspace, 'agent').trim()
  if (workspace) {
    if (workspace.includes('\x00')) throw new ConfigError('agent.default_workspace 不能包含非法字符')
    if (workspace.startsWith('\\\\')) throw new ConfigError('agent.default_workspace 不支持网络路径（UNC）')
    if (!isAbsolutePathForConfig(workspace)) {
      throw new ConfigError('agent.default_workspace 必须是绝对路径（~ 不会展开）')
    }
    if (dirnamePathForConfig(workspace) === workspace) {
      throw new ConfigError('agent.default_workspace 不能是磁盘根目录')
    }
  }
  return {
    default_workspace: workspace,
    show_balance: boolField(raw, 'show_balance', def.show_balance, 'agent'),
    show_model: boolField(raw, 'show_model', def.show_model, 'agent'),
    show_cost: boolField(raw, 'show_cost', def.show_cost, 'agent'),
    thinking_level: level,
    sandbox: boolField(raw, 'sandbox', def.sandbox, 'agent'),
    auto_compact: boolField(raw, 'auto_compact', def.auto_compact, 'agent')
  }
}

function normalizeSearch(raw: unknown): SearchConfigData {
  const def = defaultSearch()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [search] 段格式不正确')
  let baseUrl = strField(raw, 'base_url', def.base_url, 'search').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//.test(baseUrl) || !baseUrl.slice(baseUrl.indexOf('://') + 3).split('/')[0]) {
    throw new ConfigError('search.base_url 必须是 http:// 或 https:// 开头的地址')
  }
  if (!baseUrl) baseUrl = def.base_url
  return {
    enabled: boolField(raw, 'enabled', def.enabled, 'search'),
    base_url: baseUrl,
    count: rangeCheck(intField(raw, 'count', def.count, 'search'), 1, 50, 'search.count 必须在 1–50 之间'),
    need_content: boolField(raw, 'need_content', def.need_content, 'search'),
    timeout_seconds: rangeCheck(
      intField(raw, 'timeout_seconds', def.timeout_seconds, 'search'),
      1,
      60,
      'search.timeout_seconds 必须在 1–60 秒之间'
    ),
    max_fetch_chars: rangeCheck(
      intField(raw, 'max_fetch_chars', def.max_fetch_chars, 'search'),
      1_000,
      50_000,
      'search.max_fetch_chars 必须在 1,000–50,000 之间'
    )
  }
}

function normalizeFiles(raw: unknown): FilesConfigData {
  const def = defaultFiles()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [files] 段格式不正确')
  return {
    max_chars: rangeCheck(
      intField(raw, 'max_chars', def.max_chars, 'files'),
      1_000,
      100_000,
      'files.max_chars 必须在 1,000–100,000 之间'
    ),
    max_bytes: rangeCheck(
      intField(raw, 'max_bytes', def.max_bytes, 'files'),
      1024 * 1024,
      100 * 1024 * 1024,
      'files.max_bytes 必须在 1MB–100MB 之间'
    ),
    max_per_turn: rangeCheck(
      intField(raw, 'max_per_turn', def.max_per_turn, 'files'),
      1,
      10,
      'files.max_per_turn 必须在 1–10 之间'
    ),
    allow_images: boolField(raw, 'allow_images', def.allow_images, 'files'),
    max_image_bytes: rangeCheck(
      intField(raw, 'max_image_bytes', def.max_image_bytes, 'files'),
      1024 * 1024,
      20 * 1024 * 1024,
      'files.max_image_bytes 必须在 1MB–20MB 之间'
    )
  }
}

const QUIET_HOURS_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/

function normalizeEmbedding(raw: unknown): EmbeddingConfigData {
  const def = defaultEmbedding()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [embedding] 段格式不正确')
  return {
    mode: strField(raw, 'mode', def.mode, 'embedding'),
    model: strField(raw, 'model', def.model, 'embedding')
  }
}

function normalizePet(raw: unknown): PetConfigData {
  const def = defaultPet()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [pet] 段格式不正确')
  const name = strField(raw, 'name', def.name, 'pet').trim()
  if (!name) throw new ConfigError('pet.name 不能为空（请给宠物起一个名字）')
  if (name.length > 20) throw new ConfigError('pet.name 过长（最多 20 个字符）')
  const scale = floatField(raw, 'scale', def.scale, 'pet')
  const allowed = [0.8, 0.9, 1.0, 1.1, 1.2]
  if (!allowed.some((item) => Math.abs(scale - item) < 1e-6)) {
    throw new ConfigError('pet.scale 必须是 0.8/0.9/1.0/1.1/1.2 之一')
  }
  const bubble = intField(raw, 'bubble_idle_seconds', def.bubble_idle_seconds, 'pet')
  if (bubble !== 0 && (bubble < 5 || bubble > 300)) {
    throw new ConfigError('pet.bubble_idle_seconds 必须为 0 或 5–300')
  }
  return {
    name,
    scale,
    idle_fps: intField(raw, 'idle_fps', def.idle_fps, 'pet'),
    bubble_idle_seconds: bubble,
    follow_window: boolField(raw, 'follow_window', def.follow_window, 'pet')
  }
}

function normalizeVoice(raw: unknown): VoiceConfigData {
  const def = defaultVoice()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [voice] 段格式不正确')
  return {
    enabled: boolField(raw, 'enabled', def.enabled, 'voice'),
    provider: strField(raw, 'provider', def.provider, 'voice'),
    voice: strField(raw, 'voice', def.voice, 'voice')
  }
}

function normalizeBehavior(raw: unknown): BehaviorConfigData {
  const def = defaultBehavior()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [behavior] 段格式不正确')
  const quietRaw = raw.quiet_hours
  const quiet_hours: string[] = []
  if (quietRaw !== undefined && quietRaw !== null) {
    if (!Array.isArray(quietRaw)) throw new ConfigError('behavior.quiet_hours 必须是数组')
    for (const item of quietRaw) {
      const text = String(item).trim()
      if (text && !QUIET_HOURS_RE.test(text)) {
        throw new ConfigError(`quiet_hours 条目格式应为 'HH:MM-HH:MM'（如 '23:00-07:00'）：${JSON.stringify(text)}`)
      }
      quiet_hours.push(text)
    }
  }
  return {
    enabled: boolField(raw, 'enabled', def.enabled, 'behavior'),
    proactive_enabled: boolField(raw, 'proactive_enabled', def.proactive_enabled, 'behavior'),
    greeting: boolField(raw, 'greeting', def.greeting, 'behavior'),
    quiet_hours,
    idle_min_seconds: floatField(raw, 'idle_min_seconds', def.idle_min_seconds, 'behavior'),
    idle_max_seconds: floatField(raw, 'idle_max_seconds', def.idle_max_seconds, 'behavior')
  }
}

function normalizeMemory(raw: unknown): MemoryConfigData {
  const def = defaultMemory()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [memory] 段格式不正确')
  return {
    enabled: boolField(raw, 'enabled', def.enabled, 'memory'),
    idle_seconds: intField(raw, 'idle_seconds', def.idle_seconds, 'memory'),
    check_interval_seconds: intField(
      raw,
      'check_interval_seconds',
      def.check_interval_seconds,
      'memory'
    )
  }
}

function normalizeReminders(raw: unknown): RemindersConfigData {
  const def = defaultReminders()
  if (raw === undefined || raw === null) return def
  if (!isRecord(raw)) throw new ConfigError('config.toml 的 [reminders] 段格式不正确')
  const policy = strField(raw, 'quiet_hours_policy', def.quiet_hours_policy, 'reminders')
    .trim()
    .toLowerCase()
  if (policy !== 'normal' && policy !== 'silent') {
    throw new ConfigError('reminders.quiet_hours_policy 只支持 normal / silent')
  }
  return {
    enabled: boolField(raw, 'enabled', def.enabled, 'reminders'),
    voice: boolField(raw, 'voice', def.voice, 'reminders'),
    quiet_hours_policy: policy,
    max_catchup: rangeCheck(
      intField(raw, 'max_catchup', def.max_catchup, 'reminders'),
      1,
      10,
      'reminders.max_catchup 必须在 1–10 之间'
    ),
    os_notification_when_hidden: boolField(
      raw,
      'os_notification_when_hidden',
      def.os_notification_when_hidden,
      'reminders'
    ),
    snooze_minutes: rangeCheck(
      intField(raw, 'snooze_minutes', def.snooze_minutes, 'reminders'),
      1,
      120,
      'reminders.snooze_minutes 必须在 1–120 之间'
    )
  }
}

function normalizeConfig(raw: unknown): AppConfigData {
  if (!isRecord(raw)) throw new ConfigError('config.toml 顶层必须是表')
  return {
    llm: normalizeLlm(raw.llm),
    embedding: normalizeEmbedding(raw.embedding),
    pet: normalizePet(raw.pet),
    voice: normalizeVoice(raw.voice),
    behavior: normalizeBehavior(raw.behavior),
    memory: normalizeMemory(raw.memory),
    files: normalizeFiles(raw.files),
    reminders: normalizeReminders(raw.reminders),
    search: normalizeSearch(raw.search),
    agent: normalizeAgent(raw.agent)
  }
}

/** 读取 config.toml；不存在时生成默认模板并返回默认配置。解析/校验失败抛错。 */
export function loadConfig(configPath?: string): AppConfigData {
  const path = configPath ?? getConfigPath()
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, DEFAULT_CONFIG_TEMPLATE, { encoding: 'utf-8', mode: 0o600 })
    return defaultConfig()
  }
  let raw: unknown
  try {
    raw = parseToml(readFileSync(path, 'utf-8'))
  } catch (err) {
    throw new ConfigError(`config.toml 解析失败：${(err as Error).message}`)
  }
  return normalizeConfig(raw)
}

// ---------------------------------------------------------------- 行级写回

export type TomlFieldValue = string | number | boolean | string[]

export interface TomlTableEdit {
  kind: 'table'
  table: string
  key: string
  value: TomlFieldValue
}

export interface TomlArrayTableEdit {
  kind: 'array-table'
  table: string
  matchKey: string
  matchValue: string
  key: string
  value: TomlFieldValue
}

export type TomlEdit = TomlTableEdit | TomlArrayTableEdit

export function formatTomlValue(value: TomlFieldValue): string {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(', ')}]`
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface HeaderInfo {
  index: number
  kind: 'table' | 'array-table'
  name: string
}

const ARRAY_HEADER_RE = /^\s*\[\[\s*([^\[\]]+?)\s*\]\]\s*(?:#.*)?$/
const TABLE_HEADER_RE = /^\s*\[\s*([^\[\]]+?)\s*\]\s*(?:#.*)?$/

function headerAt(line: string): { kind: 'table' | 'array-table'; name: string } | null {
  const arrayMatch = ARRAY_HEADER_RE.exec(line)
  if (arrayMatch) return { kind: 'array-table', name: arrayMatch[1].trim() }
  const tableMatch = TABLE_HEADER_RE.exec(line)
  if (tableMatch) return { kind: 'table', name: tableMatch[1].trim() }
  return null
}

function listHeaders(lines: string[]): HeaderInfo[] {
  const headers: HeaderInfo[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const header = headerAt(lines[i])
    if (header) headers.push({ index: i, ...header })
  }
  return headers
}

function blockEnd(headers: HeaderInfo[], header: HeaderInfo, lineCount: number): number {
  const next = headers.find((item) => item.index > header.index)
  return next ? next.index - 1 : lineCount - 1
}

/** 把行内值部分拆成（值, 行尾注释）：注释必须在引号外才识别。 */
function splitValueAndComment(rest: string): { value: string; comment: string } {
  let inBasic = false
  let inLiteral = false
  let escaped = false
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]
    if (inBasic) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inBasic = false
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false
    } else if (ch === '"') {
      inBasic = true
    } else if (ch === "'") {
      inLiteral = true
    } else if (ch === '#') {
      return { value: rest.slice(0, i).trimEnd(), comment: rest.slice(i) }
    }
  }
  return { value: rest.trim(), comment: '' }
}

function readStringValue(raw: string): string {
  const { value } = splitValueAndComment(raw)
  const text = value.trim()
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text) as string
    } catch {
      return text.slice(1, -1)
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1)
  }
  return text
}

/** 在块内设置 key 行（已有则原位替换并保留缩进/行尾注释，没有则插在块内最后一个非空行后）。 */
function setKeyInBlock(
  lines: string[],
  headerIndex: number,
  endIndex: number,
  key: string,
  value: TomlFieldValue
): void {
  const formatted = formatTomlValue(value)
  const keyRe = new RegExp(`^([ \\t]*)${escapeRegExp(key)}([ \\t]*=[ \\t]*)(.*)$`)
  for (let i = headerIndex + 1; i <= endIndex; i += 1) {
    const match = keyRe.exec(lines[i])
    if (!match) continue
    const { comment } = splitValueAndComment(match[3])
    const suffix = comment ? ` ${comment}` : ''
    lines[i] = `${match[1]}${key}${match[2]}${formatted}${suffix}`
    return
  }
  let insertAt = -1
  for (let i = endIndex; i > headerIndex; i -= 1) {
    if (lines[i].trim() !== '') {
      insertAt = i + 1
      break
    }
  }
  if (insertAt < 0) insertAt = headerIndex + 1
  lines.splice(insertAt, 0, `${key} = ${formatted}`)
  // splice 会改变后续行号：由调用方按“每次编辑重新定位”使用
}

interface BlockRange {
  header: HeaderInfo
  end: number
}

function findBlock(
  lines: string[],
  headers: HeaderInfo[],
  kind: 'table' | 'array-table',
  name: string,
  predicate?: (block: BlockRange) => boolean
): BlockRange | null {
  for (const header of headers) {
    if (header.kind !== kind || header.name !== name) continue
    const block: BlockRange = { header, end: blockEnd(headers, header, lines.length) }
    if (!predicate || predicate(block)) return block
  }
  return null
}

function arrayTableMatches(
  lines: string[],
  block: BlockRange,
  matchKey: string,
  matchValue: string
): boolean {
  const keyRe = new RegExp(`^[ \\t]*${escapeRegExp(matchKey)}[ \\t]*=[ \\t]*(.+)$`)
  for (let i = block.header.index + 1; i <= block.end; i += 1) {
    const match = keyRe.exec(lines[i])
    if (match && readStringValue(match[1]) === matchValue) return true
  }
  return false
}

/** 纯函数：对 TOML 文本应用若干行级字段编辑，返回新文本。 */
export function applyTomlEdits(text: string, edits: TomlEdit[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailingEol = text.endsWith('\n')
  const lines = text.split(/\r?\n/)
  if (trailingEol) lines.pop()

  for (const edit of edits) {
    if (edit.kind === 'table') {
      const headers = listHeaders(lines)
      const block = findBlock(lines, headers, 'table', edit.table)
      if (block) {
        setKeyInBlock(lines, block.header.index, block.end, edit.key, edit.value)
      } else {
        // 表不存在：追加到文件末尾
        if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('')
        lines.push(`[${edit.table}]`)
        lines.push(`${edit.key} = ${formatTomlValue(edit.value)}`)
      }
      continue
    }
    const headers = listHeaders(lines)
    const block = findBlock(lines, headers, 'array-table', edit.table, (candidate) =>
      arrayTableMatches(lines, candidate, edit.matchKey, edit.matchValue)
    )
    if (!block) continue
    setKeyInBlock(lines, block.header.index, block.end, edit.key, edit.value)
  }

  return lines.join(eol) + (trailingEol ? eol : '')
}

/** 原子变换并写回 config.toml（保留原有注释/排版，权限沿用原文件，新文件 600）。 */
function atomicTransformConfig(path: string, transform: (text: string) => string): void {
  mkdirSync(dirname(path), { recursive: true })
  let text: string
  let mode = 0o600
  if (existsSync(path)) {
    text = readFileSync(path, 'utf-8')
    try {
      mode = statSync(path).mode & 0o777
    } catch {
      mode = 0o600
    }
  } else {
    text = DEFAULT_CONFIG_TEMPLATE
  }
  const next = transform(text)
  const tmp = join(dirname(path), `.config-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, next, { encoding: 'utf-8', mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件清理失败不覆盖原始错误 */
    }
    throw err
  }
}

/** 原子写回 config.toml（只改指定字段）。 */
export function updateConfigFile(edits: TomlEdit[], configPath?: string): void {
  const path = configPath ?? getConfigPath()
  atomicTransformConfig(path, (text) => applyTomlEdits(text, edits))
}

/** 生成完整配置的标量/数组字段编辑列表（不含 llm.profiles 数组表）。 */
function buildConfigEdits(config: AppConfigData): TomlTableEdit[] {
  const edits: TomlTableEdit[] = []
  const push = (table: string, fields: Record<string, TomlFieldValue>): void => {
    for (const [key, value] of Object.entries(fields)) {
      edits.push({ kind: 'table', table, key, value })
    }
  }
  push('llm', {
    base_url: config.llm.base_url,
    model: config.llm.model,
    active_profile: config.llm.active_profile,
    temperature: config.llm.temperature,
    max_tokens: config.llm.max_tokens,
    context_tokens: config.llm.context_tokens
  })
  push('embedding', { mode: config.embedding.mode, model: config.embedding.model })
  push('pet', {
    name: config.pet.name,
    scale: config.pet.scale,
    idle_fps: config.pet.idle_fps,
    bubble_idle_seconds: config.pet.bubble_idle_seconds,
    follow_window: config.pet.follow_window
  })
  push('voice', {
    enabled: config.voice.enabled,
    provider: config.voice.provider,
    voice: config.voice.voice
  })
  push('behavior', {
    enabled: config.behavior.enabled,
    proactive_enabled: config.behavior.proactive_enabled,
    greeting: config.behavior.greeting,
    quiet_hours: config.behavior.quiet_hours,
    idle_min_seconds: config.behavior.idle_min_seconds,
    idle_max_seconds: config.behavior.idle_max_seconds
  })
  push('memory', {
    enabled: config.memory.enabled,
    idle_seconds: config.memory.idle_seconds,
    check_interval_seconds: config.memory.check_interval_seconds
  })
  push('files', {
    max_chars: config.files.max_chars,
    max_bytes: config.files.max_bytes,
    allow_images: config.files.allow_images,
    max_image_bytes: config.files.max_image_bytes,
    max_per_turn: config.files.max_per_turn
  })
  push('reminders', {
    enabled: config.reminders.enabled,
    voice: config.reminders.voice,
    quiet_hours_policy: config.reminders.quiet_hours_policy,
    max_catchup: config.reminders.max_catchup,
    os_notification_when_hidden: config.reminders.os_notification_when_hidden,
    snooze_minutes: config.reminders.snooze_minutes
  })
  push('agent', {
    default_workspace: config.agent.default_workspace,
    show_balance: config.agent.show_balance,
    show_model: config.agent.show_model,
    show_cost: config.agent.show_cost,
    thinking_level: config.agent.thinking_level,
    sandbox: config.agent.sandbox,
    auto_compact: config.agent.auto_compact
  })
  push('search', {
    enabled: config.search.enabled,
    base_url: config.search.base_url,
    count: config.search.count,
    need_content: config.search.need_content,
    timeout_seconds: config.search.timeout_seconds,
    max_fetch_chars: config.search.max_fetch_chars
  })
  return edits
}

/** 重写/追加 [[llm.profiles]] 数组表（按当前档案列表重建块，其它段落不动）。 */
function applyProfilesArrayLines(lines: string[], profiles: LlmProfileConfig[]): void {
  const headers = listHeaders(lines)
  const blocks = headers.filter((item) => item.kind === 'array-table' && item.name === 'llm.profiles')
  const rendered: string[] = []
  profiles.forEach((item, index) => {
    if (index > 0) rendered.push('')
    rendered.push('[[llm.profiles]]')
    rendered.push(`id = ${formatTomlValue(item.id)}`)
    rendered.push(`name = ${formatTomlValue(item.name)}`)
    rendered.push(`base_url = ${formatTomlValue(item.base_url)}`)
    rendered.push(`model = ${formatTomlValue(item.model)}`)
  })
  if (blocks.length > 0) {
    const firstStart = blocks[0].index
    const lastHeader = blocks[blocks.length - 1]
    let lastEnd = blockEnd(headers, lastHeader, lines.length)
    while (lastEnd > lastHeader.index && lines[lastEnd].trim() === '') lastEnd -= 1
    const hasFollowing = lastEnd < lines.length - 1
    const replacement = [...rendered]
    if (hasFollowing) replacement.push('')
    lines.splice(firstStart, lastEnd - firstStart + 1, ...replacement)
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('')
    lines.push(...rendered)
  }
}

/** 纯函数：按完整配置改写 TOML 文本（标量字段 + [[llm.profiles]]），保留未知段落与注释。 */
export function applyFullConfigEdits(text: string, config: AppConfigData): string {
  const next = applyTomlEdits(text, buildConfigEdits(config))
  const eol = next.includes('\r\n') ? '\r\n' : '\n'
  const trailingEol = next.endsWith('\n')
  const lines = next.split(/\r?\n/)
  if (trailingEol) lines.pop()
  applyProfilesArrayLines(lines, config.llm.profiles)
  return lines.join(eol) + (trailingEol ? eol : '')
}

/** 完整写回配置（设置面板保存）：原子落盘，保留未知段落与大多数注释。 */
export function writeConfig(config: AppConfigData, configPath?: string): void {
  const path = configPath ?? getConfigPath()
  atomicTransformConfig(path, (text) => applyFullConfigEdits(text, config))
}

/** 深拷贝配置（快照/合并用）。 */
export function cloneConfig(config: AppConfigData): AppConfigData {
  return JSON.parse(JSON.stringify(config)) as AppConfigData
}
