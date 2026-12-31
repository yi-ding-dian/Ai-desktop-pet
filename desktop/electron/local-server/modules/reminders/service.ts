/**
 * 提醒调度服务（对齐 Python 端 application/reminder_service.py）：
 * 周期 tick 检查到期提醒 → 合并批次 proactive 下行（+ 可选 TTS）→ 落事件并推进/滚动重复规则。
 */
import { randomUUID } from 'node:crypto'
import type { RemindersConfigData } from '../../shared/config'
import * as rules from '../behavior/rules'
import {
  ReminderError,
  ReminderStore,
  advancePast,
  formatConfirmation,
  formatDue,
  formatListItem,
  type Reminder,
  type ReminderEvent
} from './store'

export const TICK_SECONDS = 10.0
export const LATE_THRESHOLD_MS = 30_000
export const REPEAT_MISS_GRACE_MS = 5 * 60 * 1000

export interface ReminderDeliveryItem {
  event_id: string
  reminder_id: string
  text: string
  due_at: string
  late: boolean
}

export interface ReminderDelivery {
  message_id: string
  batch_id: string
  text: string
  spoken_text: string
  emotion: string
  late: boolean
  voice: boolean
  items: ReminderDeliveryItem[]
}

export interface ReminderSink {
  isClosed(): boolean
  deliver(delivery: ReminderDelivery): Promise<boolean>
}

export interface ReminderServiceOptions {
  store: ReminderStore
  config?: () => RemindersConfigData
  quietHours?: () => string[]
  tickSeconds?: number
  now?: () => Date
}

const DEFAULT_REMINDER_CONFIG: RemindersConfigData = {
  enabled: true,
  voice: false,
  quiet_hours_policy: 'normal',
  max_catchup: 10,
  os_notification_when_hidden: true,
  snooze_minutes: 10
}

function logInfo(message: string): void {
  console.log(`[local-server] ${message}`)
}

export class ReminderService {
  readonly store: ReminderStore
  private staticConfig: RemindersConfigData = DEFAULT_REMINDER_CONFIG
  private readonly configFn: () => RemindersConfigData
  private readonly quietHoursFn: () => string[]
  private readonly tickSeconds: number
  private readonly nowFn: () => Date
  private sink: ReminderSink | null = null
  private running = false
  private loopPromise: Promise<void> | null = null
  private wakeSleep: (() => void) | null = null
  private tickLock: Promise<void> = Promise.resolve()

  constructor(options: ReminderServiceOptions) {
    this.store = options.store
    this.configFn = options.config ?? (() => this.staticConfig)
    this.quietHoursFn = options.quietHours ?? (() => [])
    this.tickSeconds = options.tickSeconds ?? TICK_SECONDS
    this.nowFn = options.now ?? (() => new Date())
  }

  setConnection(sink: ReminderSink | null): void {
    this.sink = sink
    if (sink) void this.tickSafe()
  }

  start(): void {
    if (this.loopPromise !== null) return
    if (!this.configFn().enabled) {
      logInfo('提醒服务未启用（config [reminders].enabled=false）')
      return
    }
    this.running = true
    this.loopPromise = this.runLoop()
    logInfo(`提醒服务启动：检查周期 ${this.tickSeconds.toFixed(0)}s`)
  }

  async stop(): Promise<void> {
    this.running = false
    this.wakeSleep?.()
    const loop = this.loopPromise
    this.loopPromise = null
    if (loop) await loop.catch(() => undefined)
  }

  async updateConfig(config: RemindersConfigData): Promise<void> {
    this.staticConfig = config
    if (!config.enabled) {
      await this.stop()
      logInfo('提醒服务配置更新：已停用')
      return
    }
    if (this.loopPromise === null) this.start()
  }

  // ---------------------------------------------------------------- 工具入口

  async createFromTool(text: string, due_at: string, repeat = 'none'): Promise<Record<string, unknown>> {
    const now = this.nowFn()
    try {
      const reminder = await this.store.create({ text, due_at, repeat_rule: repeat }, now)
      const message = formatConfirmation(reminder, now)
      logInfo(`已创建提醒 id=${reminder.id} due=${reminder.due_at} repeat=${reminder.repeat_rule}`)
      return { ok: true, code: 'reminder_created', message, reminder_id: reminder.id }
    } catch (err) {
      if (err instanceof ReminderError) {
        logInfo(`创建提醒被拒：${err.message}`)
        return { ok: false, code: 'reminder_error', message: `提醒没设上：${err.message}` }
      }
      console.error('[local-server] 创建提醒失败（存储异常）：', (err as Error).message)
      return {
        ok: false,
        code: 'reminder_error',
        message: '提醒没设上：保存时出了点问题，再试一次好吗？'
      }
    }
  }

  async listForTool(limit = 20): Promise<Record<string, unknown>> {
    const now = this.nowFn()
    const items = await this.store.listActive(limit)
    if (items.length === 0) {
      return { ok: true, code: 'reminders_listed', message: '现在还没有待触发的提醒～' }
    }
    const shown = items
      .map((item, index) => `${index + 1}. ${formatListItem(item, now)}`)
      .join('；')
    return {
      ok: true,
      code: 'reminders_listed',
      message: `你有 ${items.length} 条提醒：${shown}`
    }
  }

  async cancelFromTool(key: string): Promise<Record<string, unknown>> {
    const now = this.nowFn()
    try {
      const reminder = await this.store.cancel(key, now)
      if (!reminder) {
        return {
          ok: false,
          code: 'reminder_not_found',
          message: '没有找到这条提醒～ 可以说说提醒内容里的关键词吗？'
        }
      }
      return {
        ok: true,
        code: 'reminder_cancelled',
        message: `已取消提醒 · ${formatDue(new Date(reminder.due_at), now)} · ${reminder.text}`,
        reminder_id: reminder.id
      }
    } catch (err) {
      console.error('[local-server] 取消提醒失败（存储异常）：', (err as Error).message)
      return {
        ok: false,
        code: 'reminder_error',
        message: '取消提醒时出了点问题，再试一次好吗？'
      }
    }
  }

  async deleteItem(itemId: string): Promise<Record<string, unknown>> {
    const key = (itemId || '').trim()
    if (!key) return { ok: false, code: 'reminder_not_found', message: '这条提醒已经不在了' }
    if ((await this.store.getEvent(key)) !== null) {
      await this.store.deleteEvent(key)
      logInfo(`提醒事件已删除 id=${key}`)
      return { ok: true, code: 'reminder_event_deleted', message: '已删除这条提醒记录' }
    }
    if ((await this.store.get(key)) !== null) {
      await this.store.deleteReminder(key)
      logInfo(`提醒计划已删除 id=${key}`)
      return { ok: true, code: 'reminder_deleted', message: '已删除这条提醒' }
    }
    return { ok: false, code: 'reminder_not_found', message: '这条提醒已经不在了' }
  }

  // ---------------------------------------------------------------- WS 快照

  async listUnread(limit = 50): Promise<Record<string, unknown>> {
    const now = this.nowFn()
    const events = await this.store.listUnread(Math.max(1, Math.min(100, limit)))
    const pending = await this.pendingReminders(now)
    return {
      items: events.map((event) => this.eventPayload(event, now)),
      unread_count: await this.store.countUnread(),
      pending: pending.map((reminder) => this.pendingPayload(reminder, now)),
      pending_count: pending.length
    }
  }

  async acknowledge(ids?: string[] | null, all = false): Promise<Record<string, unknown>> {
    const count = await this.store.acknowledge(ids, { all, now: this.nowFn() })
    logInfo(`提醒已读：${count} 条（all=${all}）`)
    return this.listUnread()
  }

  async listHistory(day?: string | null, limit = 200): Promise<Record<string, unknown>> {
    const now = this.nowFn()
    let dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    if (day) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim())
      if (match) {
        const candidate = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
        if (
          candidate.getFullYear() === Number(match[1]) &&
          candidate.getMonth() === Number(match[2]) - 1 &&
          candidate.getDate() === Number(match[3])
        ) {
          dayDate = candidate
        } else {
          logInfo(`提醒历史日期格式非法（${day}），回退为今天`)
        }
      } else {
        logInfo(`提醒历史日期格式非法（${day}），回退为今天`)
      }
    }
    const cap = Math.max(1, Math.min(500, limit))
    const events = await this.store.listForDay(dayDate, now)
    const pending = await this.pendingReminders(now)
    const items: Array<Record<string, unknown>> = [
      ...events.map((event) => this.eventPayload(event, now)),
      ...pending.map((reminder) => this.pendingPayload(reminder, now))
    ]
    items.sort(
      (a, b) => new Date(String(a.due_at)).getTime() - new Date(String(b.due_at)).getTime()
    )
    const sliced = items.slice(0, cap)
    const readCount = sliced.filter((item) => !item.pending && item.acknowledged).length
    const pendingCount = sliced.filter((item) => item.pending).length
    const pad = (value: number): string => String(value).padStart(2, '0')
    return {
      date: `${dayDate.getFullYear()}-${pad(dayDate.getMonth() + 1)}-${pad(dayDate.getDate())}`,
      items: sliced,
      read_count: readCount,
      unread_count: sliced.length - readCount - pendingCount,
      pending_count: pendingCount
    }
  }

  private async pendingReminders(now: Date, limit = 500): Promise<Reminder[]> {
    const pending = (await this.store.scheduled()).filter(
      (reminder) => new Date(reminder.due_at).getTime() > now.getTime()
    )
    pending.sort((a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime())
    return pending.slice(0, Math.max(1, limit))
  }

  private pendingPayload(reminder: Reminder, now: Date): Record<string, unknown> {
    return {
      id: reminder.id,
      reminder_id: reminder.id,
      text: reminder.text,
      due_at: reminder.due_at,
      fired_at: '',
      late: false,
      acknowledged: false,
      pending: true,
      time_text: formatDue(new Date(reminder.due_at), now)
    }
  }

  private eventPayload(event: ReminderEvent, now: Date): Record<string, unknown> {
    return {
      id: event.id,
      reminder_id: event.reminder_id,
      text: event.text,
      due_at: event.due_at,
      fired_at: event.fired_at,
      late: event.late,
      acknowledged: event.acknowledged_at !== null,
      pending: false,
      time_text: formatDue(new Date(event.due_at), now)
    }
  }

  // ---------------------------------------------------------------- 调度

  async tickOnce(now?: Date): Promise<number> {
    const previous = this.tickLock
    let release!: () => void
    this.tickLock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await this.tickLocked(now)
    } finally {
      release()
    }
  }

  private async tickLocked(nowInput?: Date): Promise<number> {
    const config = this.configFn()
    if (!config.enabled) return 0
    const sink = this.sink
    if (!sink || sink.isClosed()) return 0
    const now = nowInput ?? this.nowFn()
    const due = (await this.store.scheduled()).filter(
      (item) => new Date(item.due_at).getTime() <= now.getTime()
    )
    due.sort((a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime())
    const batch: Array<{ reminder: Reminder; late: boolean }> = []
    for (const reminder of due.slice(0, Math.max(1, config.max_catchup))) {
      const overdue = now.getTime() - new Date(reminder.due_at).getTime()
      if (this.isRepeating(reminder) && overdue > REPEAT_MISS_GRACE_MS) {
        const nextDue = advancePast(new Date(reminder.due_at), reminder.repeat_rule, now)
        await this.store.reschedule(reminder.id, nextDue)
        logInfo(
          `重复提醒错过太久，已滚到下一次：id=${reminder.id} ${reminder.due_at}=>${nextDue.toISOString()}`
        )
        continue
      }
      batch.push({ reminder, late: overdue > LATE_THRESHOLD_MS })
    }
    if (batch.length === 0) return 0

    const batchId = `b_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const items: ReminderDeliveryItem[] = batch.map(({ reminder, late }) => ({
      event_id: ReminderStore.newEventId(),
      reminder_id: reminder.id,
      text: reminder.text,
      due_at: reminder.due_at,
      late
    }))
    const delivery = this.buildDelivery(items, now, config, batchId)
    const ok = await sink.deliver(delivery)
    if (!ok) {
      console.warn(`[local-server] 提醒批次送达失败（连接已断开？），下轮重试：batch=${batchId}`)
      return 0
    }
    for (let index = 0; index < batch.length; index += 1) {
      const { reminder, late } = batch[index]
      const item = items[index]
      try {
        await this.store.recordEvent(reminder, {
          event_id: item.event_id,
          batch_id: batchId,
          fired_at: now,
          late
        })
      } catch (err) {
        console.error(
          `[local-server] 提醒事件落库失败（提醒仍按已处理推进）：id=${reminder.id} ${(err as Error).message}`
        )
      }
      if (this.isRepeating(reminder)) {
        const nextDue = advancePast(new Date(reminder.due_at), reminder.repeat_rule, now)
        await this.store.reschedule(reminder.id, nextDue)
      } else {
        await this.store.markFired(reminder.id, now)
      }
    }
    logInfo(
      `提醒批次已送达 batch=${batchId} 条数=${batch.length} late=${delivery.late} voice=${delivery.voice}`
    )
    return batch.length
  }

  private buildDelivery(
    items: ReminderDeliveryItem[],
    now: Date,
    config: RemindersConfigData,
    batchId: string
  ): ReminderDelivery {
    let text: string
    let spoken: string
    if (items.length === 1) {
      const item = items[0]
      text = (item.late ? '⏰ 补报提醒：' : '⏰ 提醒：') + item.text
      spoken = `提醒你：${item.text}`
    } else {
      const lines = [`⏰ 你有 ${items.length} 条提醒`]
      items.forEach((item, index) => {
        const suffix = item.late ? '（补报）' : ''
        lines.push(
          `${index + 1}. ${formatDue(new Date(item.due_at), now)} ${item.text}${suffix}`
        )
      })
      text = lines.join('\n')
      spoken = `提醒你 ${items.length} 件事：` + items.map((item) => item.text).join('、')
    }
    const voice =
      config.voice &&
      !(config.quiet_hours_policy === 'silent' && this.inQuietHours(now))
    return {
      message_id: `r_${batchId}`,
      batch_id: batchId,
      text,
      spoken_text: spoken,
      emotion: 'surprised',
      late: items.some((item) => item.late),
      voice,
      items
    }
  }

  private inQuietHours(now: Date): boolean {
    try {
      return rules.inQuietHours(now, this.quietHoursFn())
    } catch {
      logInfo('免打扰时段解析失败，按非免打扰处理')
      return false
    }
  }

  private isRepeating(reminder: Reminder): boolean {
    return reminder.repeat_rule !== null && reminder.repeat_rule !== '' && reminder.repeat_rule !== 'none'
  }

  private async runLoop(): Promise<void> {
    logInfo('提醒服务循环进入')
    try {
      while (this.running) {
        await this.tickSafe()
        await this.sleep(this.tickSeconds * 1000)
      }
    } finally {
      logInfo('提醒服务循环退出')
    }
  }

  private sleep(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (this.wakeSleep === finish) this.wakeSleep = null
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.wakeSleep = finish
    })
  }

  private async tickSafe(): Promise<void> {
    try {
      await this.tickOnce()
    } catch (err) {
      console.error('[local-server] 提醒检查失败（本轮跳过，下轮继续）：', (err as Error).message)
    }
  }
}
