/**
 * 提醒领域：时间校验、重复规则、用户可读格式化与 SQLite 存储
 * （对齐 Python 端 modules/reminders/store.py）。
 */
import { randomUUID } from 'node:crypto'
import type { LocalDatabase } from '../../shared/db'

export const REPEAT_RULES = ['none', 'daily', 'weekdays', 'weekly'] as const
export type RepeatRule = (typeof REPEAT_RULES)[number]
export const MIN_LEAD_MS = 10_000
export const MAX_LEAD_MS = 5 * 365 * 86_400_000
export const MAX_TEXT_CHARS = 200
const WEEKDAY_NAMES = '一二三四五六日'

export class ReminderError extends Error {}

export interface Reminder {
  id: string
  text: string
  due_at: string
  repeat_rule: string | null
  status: string
  created_at: string
  fired_at: string | null
  session_id: string | null
}

export interface ReminderEvent {
  id: string
  reminder_id: string
  batch_id: string
  text: string
  due_at: string
  fired_at: string
  acknowledged_at: string | null
  late: boolean
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 本地时区 ISO 字符串（秒精度，带偏移，如 2026-10-18T09:00:00+08:00）。 */
export function toLocalIso(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  )
}

function validCalendar(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const probe = new Date(year, month - 1, day)
  return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i

function parseIsoLike(text: string): Date | null {
  const match = ISO_RE.exec(text)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = match[4] ? Number(match[4]) : 0
  const minute = match[5] ? Number(match[5]) : 0
  const second = match[6] ? Number(match[6]) : 0
  const millis = match[7] ? Number(match[7].padEnd(3, '0').slice(0, 3)) : 0
  const tzRaw = match[8]
  if (!validCalendar(year, month, day) || hour > 23 || minute > 59 || second > 59) return null
  if (tzRaw) {
    let tz = tzRaw.toUpperCase()
    if (tz !== 'Z' && tz.length === 5) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`
    const frac = match[7] ? `.${match[7]}` : ''
    const time = Date.parse(
      `${match[1]}-${match[2]}-${match[3]}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${frac}${tz}`
    )
    if (!Number.isFinite(time)) return null
    return new Date(time)
  }
  return new Date(year, month - 1, day, hour, minute, second, millis)
}

export function parseDueAt(raw: string, now?: Date): Date {
  const current = now ?? new Date()
  const text = (raw || '').trim()
  if (!text) throw new ReminderError('提醒时间不能为空')
  const normalized = /[zZ]$/.test(text) ? `${text.slice(0, -1)}+00:00` : text
  const due = parseIsoLike(normalized)
  if (!due) {
    throw new ReminderError('提醒时间格式看不懂（需要 ISO 时间，如 2026-10-18T09:00:00+08:00）')
  }
  if (due.getTime() < current.getTime() + MIN_LEAD_MS) {
    throw new ReminderError('提醒时间必须晚于现在（至少 10 秒后）')
  }
  if (due.getTime() > current.getTime() + MAX_LEAD_MS) {
    throw new ReminderError('提醒时间太远了（最多 5 年内）')
  }
  return due
}

export function normalizeRepeat(raw?: string | null): string {
  const text = (raw ?? 'none').trim().toLowerCase()
  if (['', 'none', 'once', '一次', '不重复'].includes(text)) return 'none'
  if (!(REPEAT_RULES as readonly string[]).includes(text)) {
    throw new ReminderError('重复规则只支持：none / daily / weekdays / weekly')
  }
  return text
}

function addLocalDays(due: Date, days: number): Date {
  return new Date(
    due.getFullYear(),
    due.getMonth(),
    due.getDate() + days,
    due.getHours(),
    due.getMinutes(),
    due.getSeconds(),
    due.getMilliseconds()
  )
}

export function nextOccurrence(due: Date, rule?: string | null): Date | null {
  if (rule === null || rule === undefined || rule === '' || rule === 'none') return null
  if (rule === 'daily') return addLocalDays(due, 1)
  if (rule === 'weekly') return addLocalDays(due, 7)
  if (rule === 'weekdays') {
    let candidate = addLocalDays(due, 1)
    while (candidate.getDay() === 0 || candidate.getDay() === 6) {
      candidate = addLocalDays(candidate, 1)
    }
    return candidate
  }
  throw new ReminderError(`未知重复规则：${rule}`)
}

export function advancePast(due: Date, rule: string | null, now: Date): Date {
  let candidate = due
  for (let i = 0; i < 10_000; i += 1) {
    const next = nextOccurrence(candidate, rule)
    if (next === null) throw new ReminderError('一次性提醒没有下一次')
    candidate = next
    if (candidate.getTime() > now.getTime()) return candidate
  }
  throw new ReminderError('重复规则滚动次数异常（请检查 due_at / repeat）')
}

function calendarDayDiff(later: Date, earlier: Date): number {
  const a = Date.UTC(later.getFullYear(), later.getMonth(), later.getDate())
  const b = Date.UTC(earlier.getFullYear(), earlier.getMonth(), earlier.getDate())
  return Math.round((a - b) / 86_400_000)
}

export function formatDue(due: Date, now?: Date): string {
  const current = now ?? new Date()
  const deltaDays = calendarDayDiff(due, current)
  let day: string
  if (deltaDays === 0) day = '今天'
  else if (deltaDays === 1) day = '明天'
  else if (deltaDays === 2) day = '后天'
  else if (due.getFullYear() === current.getFullYear()) {
    const weekdayIndex = (due.getDay() + 6) % 7
    day = `${due.getMonth() + 1}月${due.getDate()}日（周${WEEKDAY_NAMES[weekdayIndex]}）`
  } else day = `${due.getFullYear()}年${due.getMonth() + 1}月${due.getDate()}日`
  return `${day} ${pad2(due.getHours())}:${pad2(due.getMinutes())}`
}

export function describeRepeat(rule?: string | null): string {
  const map: Record<string, string> = { daily: '（每天）', weekdays: '（工作日）', weekly: '（每周）' }
  return map[rule || 'none'] ?? ''
}

export function formatConfirmation(reminder: Reminder, now?: Date): string {
  const current = now ?? new Date()
  return (
    `已设置提醒 · ${formatDue(new Date(reminder.due_at), current)}` +
    `${describeRepeat(reminder.repeat_rule)} · ${reminder.text}`
  )
}

export function formatListItem(reminder: Reminder, now?: Date): string {
  const current = now ?? new Date()
  return (
    `${formatDue(new Date(reminder.due_at), current)}` +
    `${describeRepeat(reminder.repeat_rule)} ${reminder.text}`
  )
}

interface ReminderRow {
  id: string
  text: string
  due_at: string
  repeat_rule: string | null
  status: string
  created_at: string
  fired_at: string | null
  session_id: string | null
}

interface EventRow {
  id: string
  reminder_id: string
  batch_id: string
  text: string
  due_at: string
  fired_at: string
  acknowledged_at: string | null
  late: number
}

function toReminder(row: ReminderRow): Reminder {
  return {
    id: String(row.id),
    text: String(row.text),
    due_at: String(row.due_at),
    repeat_rule: row.repeat_rule === null || row.repeat_rule === undefined ? null : String(row.repeat_rule),
    status: String(row.status),
    created_at: String(row.created_at),
    fired_at: row.fired_at === null || row.fired_at === undefined ? null : String(row.fired_at),
    session_id:
      row.session_id === null || row.session_id === undefined ? null : String(row.session_id)
  }
}

function toEvent(row: EventRow): ReminderEvent {
  return {
    id: String(row.id),
    reminder_id: String(row.reminder_id),
    batch_id: String(row.batch_id),
    text: String(row.text),
    due_at: String(row.due_at),
    fired_at: String(row.fired_at),
    acknowledged_at:
      row.acknowledged_at === null || row.acknowledged_at === undefined
        ? null
        : String(row.acknowledged_at),
    late: Boolean(row.late)
  }
}

export class ReminderStore {
  constructor(private readonly db: LocalDatabase) {}

  static newEventId(): string {
    return `e_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  }

  async create(
    input: { text: string; due_at: string; repeat_rule?: string | null; session_id?: string | null },
    now?: Date
  ): Promise<Reminder> {
    const current = now ?? new Date()
    const content = (input.text || '').trim()
    if (!content) throw new ReminderError('提醒内容不能为空')
    if (content.length > MAX_TEXT_CHARS) {
      throw new ReminderError(`提醒内容太长了（最多 ${MAX_TEXT_CHARS} 字）`)
    }
    const due = parseDueAt(input.due_at, current)
    const rule = normalizeRepeat(input.repeat_rule)
    const id = `r_${randomUUID().replace(/-/g, '').slice(0, 10)}`
    await this.db.run(
      `INSERT INTO reminders
        (id, text, due_at, repeat_rule, status, created_at, fired_at, session_id)
       VALUES (?, ?, ?, ?, 'scheduled', ?, NULL, ?)`,
      [id, content, toLocalIso(due), rule, toLocalIso(current), input.session_id ?? null]
    )
    const reminder = await this.get(id)
    if (!reminder) throw new ReminderError('提醒保存失败（写入后读取不到）')
    return reminder
  }

  async markFired(reminderId: string, now?: Date): Promise<void> {
    await this.db.run("UPDATE reminders SET status='fired', fired_at=? WHERE id=?", [
      toLocalIso(now ?? new Date()),
      reminderId
    ])
  }

  async reschedule(reminderId: string, dueAt: Date): Promise<void> {
    await this.db.run('UPDATE reminders SET due_at=? WHERE id=?', [
      toLocalIso(dueAt),
      reminderId
    ])
  }

  async deleteReminder(reminderId: string): Promise<boolean> {
    const result = await this.db.run('DELETE FROM reminders WHERE id=?', [reminderId])
    return result.changes > 0
  }

  async cancel(key: string, now?: Date): Promise<Reminder | null> {
    void now
    const text = (key || '').trim()
    if (!text) return null
    let reminder = await this.get(text)
    if (!reminder || reminder.status !== 'scheduled') {
      const candidates = (await this.scheduled()).filter(
        (item) => item.status === 'scheduled' && item.text.includes(text)
      )
      candidates.sort(
        (a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime()
      )
      reminder = candidates[0] ?? null
    }
    if (!reminder) return null
    await this.db.run("UPDATE reminders SET status='cancelled' WHERE id=?", [reminder.id])
    return this.get(reminder.id)
  }

  async get(reminderId: string): Promise<Reminder | null> {
    const row = await this.db.get<ReminderRow>('SELECT * FROM reminders WHERE id=?', [
      reminderId
    ])
    return row ? toReminder(row) : null
  }

  async scheduled(): Promise<Reminder[]> {
    const rows = await this.db.all<ReminderRow>(
      "SELECT * FROM reminders WHERE status='scheduled'"
    )
    return rows.map(toReminder)
  }

  async listActive(limit = 20): Promise<Reminder[]> {
    const items = await this.scheduled()
    items.sort((a, b) => new Date(a.due_at).getTime() - new Date(b.due_at).getTime())
    return items.slice(0, Math.max(1, limit))
  }

  async recordEvent(
    reminder: Reminder,
    input: { event_id: string; batch_id: string; fired_at: Date; late: boolean }
  ): Promise<ReminderEvent> {
    await this.db.run(
      `INSERT INTO reminder_events
        (id, reminder_id, batch_id, text, due_at, fired_at, acknowledged_at, late)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        input.event_id,
        reminder.id,
        input.batch_id,
        reminder.text,
        reminder.due_at,
        toLocalIso(input.fired_at),
        input.late ? 1 : 0
      ]
    )
    const event = await this.getEvent(input.event_id)
    if (!event) throw new ReminderError('提醒事件保存失败（写入后读取不到）')
    return event
  }

  async deleteEvent(eventId: string): Promise<boolean> {
    const result = await this.db.run('DELETE FROM reminder_events WHERE id=?', [eventId])
    return result.changes > 0
  }

  async getEvent(eventId: string): Promise<ReminderEvent | null> {
    const row = await this.db.get<EventRow>('SELECT * FROM reminder_events WHERE id=?', [
      eventId
    ])
    return row ? toEvent(row) : null
  }

  async listUnread(limit = 50): Promise<ReminderEvent[]> {
    const rows = await this.db.all<EventRow>(
      'SELECT * FROM reminder_events WHERE acknowledged_at IS NULL ' +
        'ORDER BY fired_at DESC, id DESC LIMIT ?',
      [Math.max(1, limit)]
    )
    return rows.map(toEvent)
  }

  async countUnread(): Promise<number> {
    const row = await this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM reminder_events WHERE acknowledged_at IS NULL'
    )
    return Number(row?.n ?? 0)
  }

  async listForDay(day: Date, now?: Date): Promise<ReminderEvent[]> {
    const current = now ?? new Date()
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate())
    const end = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1)
    const rows = await this.db.all<EventRow>(
      'SELECT * FROM reminder_events WHERE fired_at >= ? AND fired_at < ? ' +
        'ORDER BY fired_at ASC, id ASC',
      [toLocalIso(start), toLocalIso(end)]
    )
    return rows
      .map(toEvent)
      .filter((event) => {
        const fired = new Date(event.fired_at)
        return (
          fired.getFullYear() === day.getFullYear() &&
          fired.getMonth() === day.getMonth() &&
          fired.getDate() === day.getDate()
        )
      })
      .filter(() => {
        void current
        return true
      })
  }

  async acknowledge(ids?: string[] | null, options: { all?: boolean; now?: Date } = {}): Promise<number> {
    const stamp = toLocalIso(options.now ?? new Date())
    if (options.all) {
      const result = await this.db.run(
        'UPDATE reminder_events SET acknowledged_at=? WHERE acknowledged_at IS NULL',
        [stamp]
      )
      return result.changes
    }
    const cleaned = (ids ?? []).map((item) => String(item)).filter((item) => item.trim())
    if (cleaned.length === 0) return 0
    const placeholders = cleaned.map(() => '?').join(',')
    const result = await this.db.run(
      `UPDATE reminder_events SET acknowledged_at=? WHERE acknowledged_at IS NULL AND id IN (${placeholders})`,
      [stamp, ...cleaned]
    )
    return result.changes
  }
}
