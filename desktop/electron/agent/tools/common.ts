/**
 * 任务工具的共用定义与文件系统小工具。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import type { AgentSourceItem, ExecutionMode } from '../types'
import type { SandboxState } from '../sandbox/plan'
import type { SandboxSpawn } from './shell'

/** 单文件读取上限（字节） */
export const READ_LIMIT_BYTES = 1024 * 1024
/** 写入 / 编辑上限（字节） */
export const WRITE_LIMIT_BYTES = 512 * 1024
/** read_file 默认读取行数 / 上限（单次结果另有 token 预算约束） */
export const READ_DEFAULT_LIMIT_LINES = 200
export const READ_MAX_LIMIT_LINES = 2000
/** 估算 token 的字节口径（Codex 同款：约 4 个 UTF-8 字节 = 1 token，不依赖 tokenizer） */
export const APPROX_BYTES_PER_TOKEN = 4
/** read_file 单次返回给模型的输出预算（约 tokens；按字节 / 4 估算） */
export const READ_MAX_OUTPUT_TOKENS = 1500
/** search_text 默认最大返回条数 / 结果总字符上限 */
export const SEARCH_DEFAULT_MAX_RESULTS = 30
export const SEARCH_MAX_OUTPUT_CHARS = 8000
/** 命令行输出上限（字符；超出保留头尾） */

export const SKIP_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  '.idea',
  '.vscode',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  'dist',
  'build',
  'out',
  '.next',
  '.cache'
])

/** 内部端点返回的单个文件（文本正文或图片 data URL，二选一） */
export interface InternalFilePayload {
  name: string
  text: string
  chars: number
  imageUrl: string | null
  mime: string | null
}

/** 内部端点统一回执（联网搜索 / 抓取 / 文件抽取 / 任务配置；蛇形结果由后端转成驼峰） */
export interface InternalResult {
  ok: boolean
  code?: string
  message?: string
  modelContent?: string
  /** 结构化来源（引用悬浮卡片用；搜索失败时为空） */
  sources?: AgentSourceItem[]
  /** 文件抽取端点返回的文件列表（成功时） */
  files?: InternalFilePayload[]
  /** 任务配置端点的默认工作区（空串 = 平台默认） */
  defaultWorkspace?: string
  /** 任务配置端点的思考强度（low / high / max） */
  thinkingLevel?: string
  /** 任务配置端点的自动压缩开关（2026-12-25；缺省 true） */
  autoCompact?: boolean
  /** 配置读取/校验失败（任务配置端点）；此时 defaultWorkspace 不可信 */
  configError?: boolean
}

export interface ToolContext {
  /** 工作区 realpath（已校验） */
  workspace: string
  /** 用户亲手附上的文件原路径（只读放行；数组会被原地追加） */
  extraReadPaths?: string[]
  /** 模型维护的待办清单回调 */
  onTodo: (items: Array<{ text: string; status: 'pending' | 'active' | 'done' }>) => void
  /** 调后端内部端点（主进程注入；离线自测不提供） */
  callInternal?: (path: string, body: Record<string, unknown>) => Promise<InternalResult>
  /** 向用户提问（ask_user；主进程注入，返回 null 表示没答/被取消） */
  askUser?: (question: string, options: string[]) => Promise<string | null>
  /** 移入系统回收站（delete_path；主进程注入，离线测试用桩） */
  trashPath?: (abs: string) => Promise<void>
  /** 记忆根目录（userData；memory 工具读写 agent-memory/ 用；缺省则记忆工具不可用） */
  memoryBaseDir?: string
  /** 当前执行模式读函数（ask_user 在「全自动」下直接返回已授权，不弹提问卡） */
  mode?: () => ExecutionMode
  /** 加载技能（load_skill 工具；service 注入，按任务去重并记录轨迹） */
  loadSkill?: (name: string) => Promise<{ ok: boolean; text: string }> | { ok: boolean; text: string }
  /** bash 沙箱（2026-12-25；缺省 = 宿主执行，离线自测/不可用环境走这里） */
  bashSandbox?: {
    state: () => SandboxState
    build: (
      command: string,
      cwd: string,
      mode: 'sandbox' | 'sandbox-net'
    ) => SandboxSpawn | null
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function toRel(root: string, abs: string): string {
  const rel = relative(root, abs)
  return rel === '' ? '.' : rel
}

export function isProbablyBinary(buf: Buffer): boolean {
  const probe = buf.subarray(0, 8192)
  return probe.includes(0)
}

/** 工具成功返回值（pi-agent-core 要求 details 字段） */
export function ok(text: string): {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, never>
} {
  return { content: [{ type: 'text', text }], details: {} }
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符）`
}

/** 估算文本 token 数（UTF-8 字节 / 4，向上取整） */
export function approxTokensOf(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / APPROX_BYTES_PER_TOKEN)
}

/** 按 UTF-8 字节上限截断文本（按字符边界切，避免切坏多字节字符）；超限时追加以 suffix 结尾的提示 */
export function clipTextToBytes(text: string, maxBytes: number, suffix = ''): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) return suffix.slice(0, maxBytes)
  let out = ''
  let used = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes - suffixBytes) break
    out += ch
    used += size
  }
  return out + suffix
}

/** 简单 diff 预览：生成 -/+ 行（最多 20 行改动，够用户判断即可） */
export function diffPreview(oldText: string, newText: string, oldLabel = '原内容'): string {
  const oldLines = oldText.split(/\r?\n/)
  const newLines = newText.split(/\r?\n/)
  const lines: string[] = []
  const max = Math.max(oldLines.length, newLines.length)
  let shown = 0
  for (let i = 0; i < max && shown < 20; i += 1) {
    const a = oldLines[i]
    const b = newLines[i]
    if (a === b) continue
    if (a !== undefined) {
      lines.push(`- ${a}`)
      shown += 1
    }
    if (b !== undefined) {
      lines.push(`+ ${b}`)
      shown += 1
    }
  }
  if (lines.length === 0) return `${oldLabel}与新内容逐行相同（仅行尾差异）`
  return lines.join('\n')
}

/** 原子写：同目录临时文件 + rename，避免写一半损坏 */
export function atomicWrite(abs: string, content: string): void {
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = join(dirname(abs), `.${basename(abs)}.pet-${process.pid}.tmp`)
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, abs)
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    throw err
  }
}

/** 递归遍历工作区文件（跳过 SKIP_DIRS / 符号链接） */
export function* walkFiles(root: string, start: string, maxDepth: number, depth = 0): Generator<string> {
  let entries
  try {
    entries = readdirSync(start, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const abs = join(start, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      if (depth < maxDepth) yield* walkFiles(root, abs, maxDepth, depth + 1)
      continue
    }
    if (entry.isFile()) yield abs
  }
}

/** 确认卡内容（不含 id / expiresAt，由 service 补齐） */
export interface ApprovalDescription {
  title: string
  command?: string
  path?: string
  preview?: string
  dangerous: boolean
}
