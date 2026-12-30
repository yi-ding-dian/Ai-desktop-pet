/**
 * 任务模式「已发送消息」历史（2026-10-25）。
 *
 * 数据直接来自任务状态，不新增存储：
 *  - 初始任务：``state.task`` + ``state.startedAt``；定位目标是消息流顶部的任务起始行；
 *  - 后续追问：``steps`` 里 ``kind === 'round'`` 的步骤（title/startedAt）；定位目标是该轮气泡。
 * 只收用户消息，助手回复/工具步骤不进历史；顺序按发送顺序，最旧在前、最新在后。
 */
import type { AgentState } from '../../../../electron/ipc/channels'
import type { ComposerHistoryItem } from '../../input/chat-history'
import { isBeforeCompactRound } from '../../shared/compact-round'

/** 初始任务在消息流里的锚点 id（AgentFlow 的起始行） */
export const TASK_START_ID = 'task-start'

export interface TaskHistoryItem extends ComposerHistoryItem {
  kind: 'start' | 'round'
}

/** 从当前任务状态派生历史；无任务/空态返回空数组。 */
export function buildTaskHistory(state: AgentState | null | undefined): TaskHistoryItem[] {
  if (!state || !state.id) return []

  const items: TaskHistoryItem[] = []
  const attachmentNames = (list: unknown): string => {
    if (!Array.isArray(list)) return ''
    return list
      .map((item) => (item && typeof item === 'object' ? String((item as { name?: unknown }).name ?? '').trim() : ''))
      .filter(Boolean)
      .join('、')
  }
  const boundary = state.compactBoundaryRound
  // 第 1 轮 = 首轮任务原话（保留原样）；纯附件无文字时显示附件名（2026-12-30）
  const rawTask = state.task ?? ''
  const taskText = rawTask.trim() ? rawTask : attachmentNames(state.attachments)
  if (taskText) {
    items.push({
      id: TASK_START_ID,
      text: taskText,
      at: typeof state.startedAt === 'number' ? state.startedAt : null,
      kind: 'start',
      round: 1,
      ...(isBeforeCompactRound(1, boundary) ? { beforeCompact: true } : {})
    })
  }

  // 轮次号按步骤原始顺序计（含被跳过的空轮次也占号，与文件页轮次口径一致）
  let roundNo = 1
  const rounds = state.steps
    .map((step, index) => {
      if (step.kind !== 'round') return null
      roundNo += 1
      const title = (step.title ?? '').trim()
      const text = title || attachmentNames(step.attachments)
      if (!text) return null
      return {
        index,
        item: {
          id: step.id,
          text,
          at: typeof step.startedAt === 'number' ? step.startedAt : null,
          kind: 'round' as const,
          round: roundNo,
          ...(isBeforeCompactRound(roundNo, boundary) ? { beforeCompact: true } : {})
        }
      }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    // 步骤本身按发送顺序追加；时间都有效时再按时间排一次，缺失时间时保持原顺序。
    .sort((a, b) => {
      const atA = a.item.at
      const atB = b.item.at
      if (atA !== null && atB !== null && atA !== atB) return atA - atB
      return a.index - b.index
    })
    .map((entry) => entry.item)

  return [...items, ...rounds]
}
