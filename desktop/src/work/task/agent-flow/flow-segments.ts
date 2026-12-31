/**
 * 任务步骤流分段（2026-12-25）：自动分组折叠 + 摘要文案（纯函数，离线自测）。
 *
 * 规则（精简模式，detail=false）：
 *  - 只有过程类步骤（thinking/tool/notice）可折叠；text（助手回复）、round（用户消息）、
 *    stats（本轮统计）、error/todo 等关键步骤永远单独显示；pinned（如压缩切段提示）常显不折叠；
 *  - 运行中（active）：只展开当前这一轮（最后一个 turn）；更早的 turn 折叠；
 *    没有 turn 的历史过程步骤折叠；正在运行的步骤（status=running）永不折叠；
 *  - 非运行中（完成/失败/中止）：所有过程步骤折叠（用户可手动展开或被“过程：完整”覆盖）；
 *  - 连续的可折叠步骤合并为一个组，组 key 取组内第一个步骤 id（追加新步骤时保持稳定）。
 */
import type { AgentStep } from '../../../../electron/ipc/channels'

// stats（本轮统计）每次用户轮只有一条且含费用/上下文信息，保留显示不折叠；notice 可折叠进摘要组
export const FOLDABLE_STEP_KINDS = new Set(['thinking', 'tool', 'notice'])

export type FlowSegment =
  | { type: 'step'; step: AgentStep }
  | { type: 'group'; key: string; steps: AgentStep[] }

/** 最后一个带 turn 的步骤的 turn（当前正在进行的模型调用轮次）；没有返回 null */
export function lastTurnOf(flow: readonly AgentStep[]): number | null {
  for (let i = flow.length - 1; i >= 0; i -= 1) {
    const turn = flow[i].turn
    if (typeof turn === 'number') return turn
  }
  return null
}

/** 是否可折叠（仅“精简模式”下有意义） */
export function isFoldableStep(
  step: AgentStep,
  active: boolean,
  activeTurn: number | null
): boolean {
  if (!FOLDABLE_STEP_KINDS.has(step.kind)) return false
  // 常显步骤（如压缩切段提示 pinned）：精简模式下不折叠（2026-12-30）；
  // 兼容已落盘的旧压缩提示（没有 pinned 字段，按标题识别）
  if (step.pinned) return false
  if (step.kind === 'notice') {
    const title = step.title ?? ''
    // 兼容已落盘的旧/新压缩提示（无 pinned 字段或旧标题「上文已压缩，进入第 N 段」）
    if (title.startsWith('上下文已压缩') || title.startsWith('上文已压缩')) return false
  }
  // 带文件修改 diff 的编辑/写入步骤始终单独显示：让用户直接看到改了什么（对齐 Claude Code 的 Update diff）
  if (step.diff) return false
  if (step.status === 'running') return false
  if (!active || activeTurn === null) return true
  if (typeof step.turn === 'number') return step.turn < activeTurn
  return true
}

/** 把步骤流切成「单步 / 折叠组」交替的渲染片段 */
export function buildFlowSegments(
  flow: readonly AgentStep[],
  options: { detail: boolean; active: boolean; activeTurn: number | null }
): FlowSegment[] {
  if (options.detail) return flow.map((step) => ({ type: 'step', step }))
  const segments: FlowSegment[] = []
  let pending: AgentStep[] = []
  const flush = (): void => {
    if (pending.length === 0) return
    segments.push({ type: 'group', key: `group-${pending[0].id}`, steps: pending })
    pending = []
  }
  for (const step of flow) {
    if (isFoldableStep(step, options.active, options.activeTurn)) {
      pending.push(step)
    } else {
      flush()
      segments.push({ type: 'step', step })
    }
  }
  flush()
  return segments
}

/** 折叠组摘要文案（如「执行过程已折叠 132 步：命令 112 · 编辑 12 · 读取 6 · 思考 135」） */
export function summarizeFlowGroup(steps: readonly AgentStep[]): string {
  let commands = 0
  let edits = 0
  let reads = 0
  let otherTools = 0
  let thinking = 0
  let stats = 0
  let notices = 0
  for (const step of steps) {
    if (step.kind === 'thinking') {
      thinking += 1
    } else if (step.kind === 'stats') {
      stats += 1
    } else if (step.kind === 'notice') {
      notices += 1
    } else if (step.kind === 'tool') {
      const title = step.title ?? ''
      if (step.command !== undefined || title.startsWith('执行命令')) commands += 1
      else if (
        title.startsWith('修改文件') ||
        title.startsWith('写入文件') ||
        title.startsWith('删除')
      ) {
        edits += 1
      } else if (
        title.startsWith('读取文件') ||
        title.startsWith('列目录') ||
        title.startsWith('列出') ||
        title.startsWith('搜索') ||
        title.startsWith('磁盘占用') ||
        title.startsWith('统计')
      ) {
        reads += 1
      } else {
        otherTools += 1
      }
    }
  }
  const parts: string[] = []
  if (commands > 0) parts.push(`命令 ${commands}`)
  if (edits > 0) parts.push(`编辑 ${edits}`)
  if (reads > 0) parts.push(`读取 ${reads}`)
  if (otherTools > 0) parts.push(`其他工具 ${otherTools}`)
  if (thinking > 0) parts.push(`思考 ${thinking}`)
  if (stats > 0) parts.push(`统计 ${stats}`)
  if (notices > 0) parts.push(`提示 ${notices}`)
  return `执行过程已折叠 ${steps.length} 步${parts.length > 0 ? `：${parts.join(' · ')}` : ''}`
}
