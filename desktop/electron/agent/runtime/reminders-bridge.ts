/**
 * 防绕路提醒桥（2026-12-28 从 service.ts 抽出）：
 * 消费轨迹记录 → PathReminderTracker 状态机 → 追加 reminder 轨迹 + 注入尾部 user 提醒。
 */
import { PathReminderTracker, type ReminderEvent, type ReminderRecord } from '../core/reminders'
import { INJECTED_NOTICE_PREFIX } from '../core/compact'
import type { Session } from '../core/session'
import type { AgentTraceRecord } from '../types'

export interface ReminderBridgeDeps {
  getSession: (taskId: string) => Session | undefined
  appendTrace: (taskId: string, record: AgentTraceRecord) => void
  audit: (event: string, data: Record<string, unknown>) => void
  now?: () => number
}

/** 系统提醒的文本前缀（以 user 消息注入，模型能区分不是用户说的；与 compact 切轮口径共用） */
const NOTICE_PREFIX = INJECTED_NOTICE_PREFIX

/**
 * 向模型注入一条尾部提醒（不进步骤流）。
 *
 * 用 user 角色而不是 system（2026-12-29）：deepseek-flash 的 pi-ai 定义没开
 * supportsMidConvoSystemMessages，中途 system 消息会被折叠拼接到请求开头的
 * system prompt，导致 DeepSeek 前缀缓存整体失效（轨迹实测：每次提醒后下一轮
 * 全量 miss，只剩公共前缀 ~1.5k 命中）。追加在对话尾部的 user 消息不改动
 * 已有前缀，只 miss 提醒本身。
 */
export function injectUserNotice(session: Session, content: string, now = Date.now()): void {
  const agent = session.agent
  if (!agent) return
  const message = { role: 'user' as const, content: `${NOTICE_PREFIX}${content}`, timestamp: now }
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
      injectUserNotice(session, event.text, now)
      this.deps.audit('reminder', { id: taskId, kind: event.kind })
    }
    return events
  }

  /** 任务删除时清理状态机 */
  clear(taskId: string): void {
    this.trackers.delete(taskId)
  }
}
