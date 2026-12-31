/** 任务模式长期记忆（2026-12-24）：作用域 / 类型 */
export type MemoryScope = 'user' | 'project'
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'

/** 设置 → 记忆 页展示的单条记忆文件 */
export interface AgentMemoryItem {
  scope: MemoryScope
  /** 文件名去掉 .md */
  name: string
  description: string
  type: MemoryType
  updated: string
  /** 来源标记（自动复盘写入时含 taskId；2026-12-28） */
  source?: string
  /** 记忆文件绝对路径（点击用默认程序打开） */
  path: string
}

/** 自动复盘的记忆候选（2026-12-28）：apply 后带 applied/skipReason */
export interface AgentReflectionCandidate {
  scope: MemoryScope
  type: MemoryType
  name: string
  description: string
  content: string
  confidence: number
  applied: boolean
  skipReason?: string
}

/** 一次自动复盘记录（设置 → 记忆「自动复盘」列表用；费用单列，不计入任务费用） */
export interface AgentReflectionRecord {
  taskId: string
  taskTitle: string
  workspace: string
  at: number
  trigger: string
  status: 'done' | 'failed'
  model?: string
  durationMs?: number
  usage?: { input: number; output: number; cacheRead: number; cost?: number }
  summary?: string
  digestChars?: number
  digest?: string
  candidates?: AgentReflectionCandidate[]
  appliedCount?: number
  skippedCount?: number
  error?: string
}

/** 设置 → 记忆「自动复盘」整页数据（记录列表 + 累计费用 + 开关） */
export interface AgentLearningState {
  enabled: boolean
  records: AgentReflectionRecord[]
  totals: {
    count: number
    input: number
    output: number
    cacheRead: number
    cost: number
  }
}

/** 设置 → 记忆 页的一个分组（全局 / 某个工作区） */
export interface AgentMemoryGroup {
  scope: MemoryScope
  /** 分组标题：全局记忆 / 工作区路径 */
  title: string
  /** 项目分组对应的 workspace realpath（全局分组缺省） */
  workspace?: string
  /** 记忆目录绝对路径（打开目录用） */
  dir: string
  items: AgentMemoryItem[]
}
