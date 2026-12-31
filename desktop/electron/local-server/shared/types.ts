/**
 * local-server 跨模块共享契约（与主进程 agent 侧使用的驼峰字段保持一致）。
 */

/** 文件抽取结果里的单个文件（文本正文或图片 data URL，二选一） */
export interface FilePayload {
  name: string
  text: string
  chars: number
  imageUrl: string | null
  mime: string | null
}

/** files/extract 返回契约（原 /internal/files/extract 响应） */
export interface ExtractFilesResult {
  ok: boolean
  code?: string
  message?: string
  files?: FilePayload[]
}

/** 联网搜索/抓取返回的结构化来源（引用悬浮卡片用） */
export interface SearchSourceItem {
  index: number
  title: string
  url: string
  snippet: string
  site_name: string
  date: string
}

/** 联网搜索/抓取返回契约（原 /internal/search、/internal/fetch 响应） */
export interface SearchToolResult {
  ok: boolean
  code?: string
  message?: string
  modelContent?: string
  sources?: SearchSourceItem[]
}

/** 任务配置（原 /internal/agent-config GET 响应） */
export interface AgentConfigPayload {
  defaultWorkspace: string
  thinkingLevel: string
  autoCompact: boolean
  configError?: boolean
}

/** 任务配置写回结果（原 /internal/agent-config POST 响应） */
export interface AgentConfigSaveResult {
  ok: boolean
  code?: string
  message?: string
  defaultWorkspace?: string
  thinkingLevel?: string
}

/** 任务模式读取的聊天 LLM 配置（原 /internal/llm-key 响应） */
export interface LlmKeyConfig {
  configured: boolean
  key: string
  baseUrl: string
  model: string
}

export interface LlmProfileStatusItem {
  id: string
  name: string
  model: string
  baseUrl: string
  configured: boolean
}

/** 模型 + 余额状态（原 /internal/llm-status 响应；字段名与主进程 AgentLlmStatus 对齐） */
export interface LlmStatusPayload {
  configured: boolean
  model: string
  baseUrl: string
  showBalance: boolean
  showModel: boolean
  showCost: boolean
  thinkingLevel: string
  profiles?: LlmProfileStatusItem[]
  activeProfile?: string
  balanceSupported: boolean
  currency: string
  total: number | null
  granted: number | null
  toppedUp: number | null
  code: string
  message: string
}

export interface LlmSwitchRequest {
  profileId?: string
  model?: string
}

/** 切换 LLM 配置/模型结果（原 /internal/llm-switch 响应） */
export interface LlmSwitchResult {
  ok: boolean
  error?: string
  model?: string
  activeProfile?: string
}
