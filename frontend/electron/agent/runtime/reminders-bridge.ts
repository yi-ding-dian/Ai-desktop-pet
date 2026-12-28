/**
 * 防绕路提醒桥（2026-12-28 从 service.ts 抽出）：
 * 消费轨迹记录 → PathReminderTracker 状态机 → 追加 reminder 轨迹 + 注入 system 提醒。
 */
import { PathReminderTracker, type ReminderEvent, type ReminderRecord } from '../core/reminders'
import type { Session } from '../core/session'
import type { AgentTraceRecord } from '../types'

export interface ReminderBridgeDeps {
  getSession: (taskId: string) => Session | undefined
  appendTrace: (taskId: string, record: AgentTraceRecord) => void
  audit: (event: string, data: Record<string, unknown>) => void
  now?: () => number
}

/** 向模型注入一条 system 提示（不进步骤流；复用模式切换的注入方式） */
export function injectSystemNotice(session: Session, content: string, now = Date.now()): void {
  const agent = session.agent
  if (!agent) return
  const message = { role: 'system' as const, content, timestamp: now }
  try {
    if (session.running || session.state.status === 'waiting') agent.steer(message)
    else agent.state.messages = [...agent.state.messages, message]
  } catch (err) {
    console.warn('[agent] 提醒注入失败：', (err as Error).message)
  }
}

export class ReminderBridge {
  private readonly trackers = new Map<string, PathReminderTracker>()

  constructor(private readonly deps: ReminderBridgeDeps) {}

  /** 喂入一条轨迹记录（tool_call/tool_result）；命中提醒时写记录并注入模型 */
  handleRecord(taskId: string, record: AgentTraceRecord): ReminderEvent[] {
    if (record.type !== 'tool_call' && record.type !== 'tool_result') return []
    let tracker = this.trackers.get(taskId)
    if (!tracker) {
      tracker = new PathReminderTracker()
      this.trackers.set(taskId, tracker)
    }
    const events = tracker.onRecord(record as unknown as ReminderRecord)
    if (events.length === 0) return events
    const session = this.deps.getSession(taskId)
    if (!session?.agent) return events
    const now = this.deps.now?.() ?? Date.now()
    for (const event of events) {
      this.deps.appendTrace(taskId, {
        type: 'reminder',
        at: now,
        round: session.round,
        kind: event.kind,
        text: event.text
      })
      injectSystemNotice(session, event.text, now)
      this.deps.audit('reminder', { id: taskId, kind: event.kind })
    }
    return events
  }

  /** 任务删除时清理状态机 */
  clear(taskId: string): void {
    this.trackers.delete(taskId)
  }
}
