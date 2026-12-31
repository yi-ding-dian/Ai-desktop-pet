/**
 * 执行模式的工具权限策略（2026-10-24；全自动与沙箱 2026-12-25）。
 *
 * 纯函数：beforeToolCall 每次调用时按 **当前模式的实时值** 问这里，
 * 因此任务内切换模式从下一次工具调用起立即生效。
 *
 * - 标准：工作区内写/改/删免确认；工作区外写/改/删确认；bash 一律确认；
 * - 自动：工作区内写/改/删免确认；工作区外写/改/删确认；bash 沙箱内直接执行
 *   （network/outside 提权与危险命令确认）；
 * - 全自动：除危险命令直接拒绝外全部放行（不弹确认；工作区内外、提权都放行）；
 * - 计划：写/改/删/命令一律拒绝（只读）。
 *
 * 系统目录/盘符根/应用目录等受保护路径 **所有模式永久拒绝**，
 * 复用 safety/path-safety.ts 的 protectedPathReason。
 */
import { relative } from 'node:path'
import { protectedPathReason } from '../../safety/path-safety'
import { resolveDeletionTarget, resolveMutationTarget } from '../workspace/workspace'
import { classifyBashCommand } from '../tools/danger'
import { requestsElevation, type SandboxState } from '../sandbox/plan'
import type { ExecutionMode } from '../types'

export type PolicyDecision =
  | { action: 'allow' }
  | { action: 'confirm'; dangerous: boolean; reason?: string }
  | { action: 'deny'; reason: string }

export interface PolicyInput {
  mode: ExecutionMode
  toolName: string
  args: unknown
  /** 工作区 realpath */
  workspace: string
  /** 沙箱当前状态（缺省视为关闭/不可用：提权参数不额外确认） */
  sandbox?: SandboxState
  /** MCP 工具信任查询（按 agent 工具名返回 trust / 显示名；未注册返回 undefined）；缺省视为无 MCP 工具 */
  mcpTrust?: (toolName: string) => { trust: 'allow' | 'confirm'; label?: string } | undefined
}

/** 沙箱状态缺省值（离线测试/未注入） */
const NO_SANDBOX: SandboxState = { enabled: false, available: false }

/** 只读/无副作用工具：三模式都放行 */
const READ_TOOLS = new Set([
  'list_files',
  'read_file',
  'search_text',
  'web_search',
  'web_fetch',
  'disk_usage',
  'cleanup_candidates',
  'todo',
  'ask_user',
  'load_skill'
])

/** 结构化写/删工具：走路径判定（service 也用它判断「首次动手」） */
export const MUTATION_TOOL_NAMES = new Set(['write_file', 'edit_file', 'delete_path'])

const PLAN_DENY =
  '当前是计划模式，只能读取和规划，不能写文件、改文件、删除或执行命令。' +
  '如果用户只是在讨论或提问，正常回答即可，不要为了绕过限制硬凑计划；' +
  '用户明确要动手时，把计划列给用户，等用户点「按此执行」后再执行。'

export function decideToolCall(input: PolicyInput): PolicyDecision {
  const { mode, toolName, args, workspace } = input
  const sandbox = input.sandbox ?? NO_SANDBOX
  const a = (args ?? {}) as Record<string, unknown>

  if (READ_TOOLS.has(toolName)) return { action: 'allow' }
  // 记忆工具自带动作级判定（list/read 在计划模式也放行），必须在 plan 统一拒绝之前
  if (toolName === 'memory') return decideMemory(mode, a)
  if (mode === 'plan') return { action: 'deny', reason: PLAN_DENY }

  // MCP 工具（2026-12-26）：计划模式已在上方拒绝；全自动放行；自动模式按 server.trust
  // （内置 Playwright 预设默认 allow，其他自定义 server 默认 confirm）；标准模式一律确认。
  if (toolName.startsWith('mcp__')) {
    const info = input.mcpTrust?.(toolName)
    if (!info) {
      return { action: 'deny', reason: 'MCP 工具当前不可用（服务未启用或未连接）' }
    }
    if (mode === 'full') return { action: 'allow' }
    if (mode === 'auto' && info.trust === 'allow') return { action: 'allow' }
    return {
      action: 'confirm',
      dangerous: false,
      reason: `调用 MCP 工具 ${info.label ?? toolName}（MCP 服务在本机运行，不受命令沙箱限制），确认后才执行`
    }
  }

  if (MUTATION_TOOL_NAMES.has(toolName)) {
    return decideMutation(mode, toolName, String(a.path ?? ''), workspace)
  }

  if (toolName === 'bash') {
    return decideBash(mode, String(a.command ?? ''), a, sandbox)
  }

  return { action: 'deny', reason: `未知工具：${toolName}` }
}

/**
 * 长期记忆工具（2026-12-24）：list/read 只读放行；计划模式禁写/删；
 * 保存直接放行（记忆不算工作区改动，也不弹工作区外确认）；标准模式删除需确认，自动放行。
 */
function decideMemory(mode: ExecutionMode, args: Record<string, unknown>): PolicyDecision {
  const action = String(args.action ?? '').trim().toLowerCase()
  if (action === 'list' || action === 'read') return { action: 'allow' }
  if (mode === 'plan') {
    return {
      action: 'deny',
      reason: '当前是计划模式，只能读取和规划，不能写入或删除长期记忆。'
    }
  }
  if (action === 'delete' && mode === 'standard') {
    return { action: 'confirm', dangerous: false, reason: '将删除一条长期记忆，确认后才执行' }
  }
  return { action: 'allow' }
}

function decideMutation(
  mode: ExecutionMode,
  toolName: string,
  rawPath: string,
  workspace: string
): PolicyDecision {
  let target
  try {
    target =
      toolName === 'delete_path'
        ? resolveDeletionTarget(workspace, rawPath)
        : resolveMutationTarget(workspace, rawPath)
  } catch (err) {
    return { action: 'deny', reason: (err as Error).message || '路径无法解析' }
  }

  const protectedReason = protectedPathReason(target.abs)
  if (protectedReason !== null) {
    return { action: 'deny', reason: `受保护路径，不能写入/删除：${protectedReason}` }
  }

  // 删除目标是工作区的祖先：会连工作区一起删掉
  if (toolName === 'delete_path' && isAncestor(target.abs, workspace)) {
    return { action: 'deny', reason: '不能删除包含当前工作区的上级目录' }
  }
  // 删除工作区根本身
  if (toolName === 'delete_path' && target.abs === workspace) {
    return { action: 'deny', reason: '不能删除工作区根目录' }
  }

  if (target.insideWorkspace) return { action: 'allow' }
  if (mode === 'full') return { action: 'allow' }
  return {
    action: 'confirm',
    dangerous: false,
    reason: '目标在工作区外，确认后才执行'
  }
}

function decideBash(
  mode: ExecutionMode,
  command: string,
  args: Record<string, unknown>,
  sandbox: SandboxState
): PolicyDecision {
  const risk = classifyBashCommand(command)
  // 版本库提交/合并/推送类（svn commit / git push…）：即使全自动也确认一次（2026-12-30，
  // 踩坑：用户只说「先看 LibDataManage.pro」模型直接改文件并 svn commit）
  const publishReason = risk.publishes
    ? '版本库提交/合并类命令（svn commit/merge、git commit/push 等）属于对外操作，确认后才执行'
    : undefined
  if (mode === 'standard') {
    // 标准模式：命令无法可靠界定范围，一律确认；危险命令标红
    return {
      action: 'confirm',
      dangerous: risk.dangerous,
      reason: risk.dangerous
        ? `危险命令：${risk.labels.join('、')}`
        : publishReason
    }
  }
  if (mode === 'full') {
    // 全自动（完全信任）：不弹卡；危险命令直接拒绝（返回原因让模型换方案）
    if (risk.dangerous) {
      return {
        action: 'deny',
        reason: `全自动模式仍禁止危险命令：${risk.labels.join('、')}。请换安全方案。`
      }
    }
    if (publishReason) {
      return { action: 'confirm', dangerous: false, reason: publishReason }
    }
    return { action: 'allow' }
  }
  // 自动：致命命令仍确认（标红）；提权（联网/出沙箱）确认；提交类确认；其余放行
  if (risk.dangerous) {
    return {
      action: 'confirm',
      dangerous: true,
      reason: `自动模式仍拦截致命命令：${risk.labels.join('、')}`
    }
  }
  if (publishReason) {
    return { action: 'confirm', dangerous: false, reason: publishReason }
  }
  const elevation = { network: args.network === true, outside: args.outside === true }
  if (requestsElevation(elevation, sandbox)) {
    return {
      action: 'confirm',
      dangerous: false,
      reason: elevation.outside
        ? '命令请求在沙箱外执行，确认后才执行（执行位置：沙箱外）'
        : '命令请求在沙箱内联网，确认后才放行（执行位置：沙箱内 · 联网）'
    }
  }
  return { action: 'allow' }
}

function isAncestor(candidate: string, target: string): boolean {
  const rel = relative(candidate, target)
  return rel !== '' && !rel.startsWith('..')
}
