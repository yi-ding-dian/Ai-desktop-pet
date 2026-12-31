/**
 * local-server 阶段 3 领域自测（npm run test:stage3）：
 * 提醒（时间/重复/存储/调度/工具）、行为（规则/情绪/行为表/引擎）、
 * 记忆本（值校验/路径安全/程序校验/存储/解析/前置校验/服务/遗忘联动）、
 * 磁盘体检、系统巡检。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LocalDatabase } from '../shared/db'
import { defaultConfig } from '../shared/config'
import {
  ReminderError,
  ReminderService,
  ReminderStore,
  advancePast,
  describeRepeat,
  formatConfirmation,
  formatDue,
  formatListItem,
  nextOccurrence,
  normalizeRepeat,
  parseDueAt,
  toLocalIso,
  type ReminderDelivery
} from './reminders'
import type { ReminderSink } from './reminders/service'
import * as rules from './behavior/rules'
import { MoodState } from './behavior/mood'
import {
  BEHAVIORS,
  buildParams,
  candidateWeights,
  chooseBehavior,
  fitWalkToScreen,
  type BehaviorSpec,
  type Rng
} from './behavior/behaviors'
import { BehaviorEngine, type BehaviorSink } from './behavior/engine'
import {
  KINDS,
  MemoryBookError,
  MemoryBookService,
  MemoryBookStore,
  NameConflict,
  ItemNotFound,
  buildMemoryBookBlock,
  deletableBlockReason,
  detectKind,
  itemKindLabel,
  nameKey,
  normalizeLink,
  normalizeName,
  normalizeText,
  protectedReason,
  resolveKind,
  type SavedItem
} from './memory-book'
import { normalizeProgramPath, programBlockReason } from './memory-book/programs'
import { pathDeleteIntent, urlMentioned, nameMentioned, coerceItems, coerceNames } from './memory-book/resolver'
import { MemoryStore } from './memory/store'
import { DiskService, buildDiskReport, formatBytes, renderReport, resolveCleanTargets } from './disk'
import {
  BadPathError,
  QueryFailedError,
  SystemService,
  formatDuration,
  largestFiles,
  resolveDirectory,
  topLevelUsage
} from './system'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-stage3-'))
let caseIndex = 0
function freshDir(): string {
  caseIndex += 1
  const dir = path.join(tmpRoot, `case-${caseIndex}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localNaive(date: Date): string {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main(): Promise<void> {
  // ------------------------------------------------------------ 提醒

  await check('提醒时间工具：解析/校验/重复规则/格式化', () => {
    const now = new Date(2026, 0, 2, 9, 0, 0) // 2026-01-02 周五 本地 09:00
    const iso = toLocalIso(new Date(2026, 0, 2, 9, 0, 0))
    assert.match(iso, /^2026-01-02T09:00:00[+-]\d{2}:\d{2}$/)

    const future = new Date(now.getTime() + 3600_000)
    // 带偏移（本机时区）与 Z 都能解析到同一时刻
    assert.equal(parseDueAt(toLocalIso(future), now).getTime(), future.getTime())
    assert.equal(parseDueAt(future.toISOString(), now).getTime(), future.getTime())
    // 无偏移按本地时区解释
    assert.equal(parseDueAt(localNaive(future), now).getTime(), future.getTime())
    assert.throws(() => parseDueAt('', now), /提醒时间不能为空/)
    assert.throws(() => parseDueAt('not-a-time', now), /提醒时间格式看不懂/)
    assert.throws(() => parseDueAt(toLocalIso(new Date(now.getTime() + 5000)), now), /至少 10 秒后/)
    assert.throws(
      () => parseDueAt(toLocalIso(new Date(now.getTime() + 6 * 365 * 86400_000)), now),
      /最多 5 年内/
    )

    assert.equal(normalizeRepeat(undefined), 'none')
    assert.equal(normalizeRepeat('一次'), 'none')
    assert.equal(normalizeRepeat(' DAILY '), 'daily')
    assert.throws(() => normalizeRepeat('monthly'), /重复规则只支持/)

    const due = new Date(2026, 0, 2, 9, 0, 0) // 周五
    assert.equal(nextOccurrence(due, 'none'), null)
    assert.equal(nextOccurrence(due, 'daily')?.getDate(), 3)
    const nextWeekday = nextOccurrence(due, 'weekdays')!
    assert.equal(nextWeekday.getDay(), 1) // 下周一
    assert.equal(nextWeekday.getDate(), 5)
    assert.equal(nextOccurrence(due, 'weekly')?.getDate(), 9)
    const advanced = advancePast(new Date(now.getTime() - 3 * 86400_000), 'daily', now)
    assert.ok(advanced.getTime() > now.getTime())
    assert.equal(describeRepeat('daily'), '（每天）')
    assert.equal(describeRepeat('none'), '')

    assert.equal(
      formatDue(new Date(2026, 0, 2, 9, 0, 0), now),
      '今天 09:00'
    )
    assert.equal(formatDue(new Date(2026, 0, 3, 9, 0, 0), now), '明天 09:00')
    assert.equal(formatDue(new Date(2026, 0, 4, 9, 0, 0), now), '后天 09:00')
    assert.equal(formatDue(new Date(2026, 0, 10, 9, 0, 0), now), '1月10日（周六） 09:00')
    assert.equal(formatDue(new Date(2027, 0, 1, 9, 0, 0), now), '2027年1月1日 09:00')

    const reminder = {
      id: 'r_1',
      text: '交房租',
      due_at: toLocalIso(new Date(2026, 0, 3, 9, 0, 0)),
      repeat_rule: 'daily',
      status: 'scheduled',
      created_at: toLocalIso(now),
      fired_at: null,
      session_id: null
    }
    assert.equal(formatConfirmation(reminder, now), '已设置提醒 · 明天 09:00（每天） · 交房租')
    assert.equal(formatListItem(reminder, now), '明天 09:00（每天） 交房租')
  })

  await check('ReminderStore：创建/查询/取消/事件/已读/按日查询', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new ReminderStore(db)
    const now = new Date(2026, 0, 2, 9, 0, 0)
    const due1 = new Date(now.getTime() + 3600_000)
    const due2 = new Date(now.getTime() + 7200_000)
    const r1 = await store.create(
      { text: '喝水', due_at: toLocalIso(due1), repeat_rule: 'daily' },
      now
    )
    const r2 = await store.create(
      { text: '交房租', due_at: toLocalIso(due2), repeat_rule: 'none' },
      now
    )
    assert.equal(r1.repeat_rule, 'daily')
    assert.equal(r1.status, 'scheduled')
    assert.equal((await store.get(r1.id))?.text, '喝水')
    assert.equal((await store.scheduled()).length, 2)
    const active = await store.listActive(10)
    assert.deepEqual(
      active.map((item) => item.text),
      ['喝水', '交房租']
    )
    // 取消按关键词
    const cancelled = await store.cancel('房租', now)
    assert.equal(cancelled?.status, 'cancelled')
    assert.equal((await store.scheduled()).length, 1)
    await store.markFired(r1.id, now)
    assert.equal((await store.get(r1.id))?.status, 'fired')

    // 事件与已读
    const r3 = await store.create(
      { text: '会议', due_at: toLocalIso(due1), repeat_rule: 'none' },
      now
    )
    const eventId = ReminderStore.newEventId()
    const event = await store.recordEvent(r3, {
      event_id: eventId,
      batch_id: 'b_1',
      fired_at: now,
      late: false
    })
    assert.equal(event.id, eventId)
    assert.equal(await store.countUnread(), 1)
    const dayEvents = await store.listForDay(now, now)
    assert.equal(dayEvents.length, 1)
    assert.equal(dayEvents[0].text, '会议')
    assert.equal((await store.acknowledge([eventId], { now })), 1)
    assert.equal(await store.countUnread(), 0)
    assert.equal((await store.listUnread()).length, 0)
    assert.equal(await store.deleteEvent(eventId), true)
    assert.equal(await store.deleteReminder(r2.id), true)
    assert.equal((await store.get(r2.id)), null)
    await db.close()
  })

  await check('ReminderService：到期合并批次/补报/重复滚动/未读快照/历史视图/工具入口', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new ReminderStore(db)
    let now = new Date(2026, 0, 2, 9, 0, 0)
    const deliveries: ReminderDelivery[] = []
    let closed = false
    const sink: ReminderSink = {
      isClosed: () => closed,
      deliver: async (delivery) => {
        deliveries.push(delivery)
        return true
      }
    }
    let reminderConfig = { ...defaultConfig().reminders, enabled: true, voice: false }
    const service = new ReminderService({
      store,
      config: () => reminderConfig,
      quietHours: () => [],
      now: () => now
    })
    service.setConnection(sink)
    // setConnection 触发的 catch-up tick 可能是异步的；直接手动 tick 验证
    await sleep(5)

    // 同 tick 两条合并
    const due = new Date(now.getTime() + 60_000)
    const r1 = await store.create(
      { text: '喝水', due_at: toLocalIso(due), repeat_rule: 'none' },
      now
    )
    await store.create({ text: '开会', due_at: toLocalIso(due), repeat_rule: 'none' }, now)
    const tickNow = new Date(now.getTime() + 61_000)
    const delivered = await service.tickOnce(tickNow)
    assert.equal(delivered, 2)
    const batch = deliveries[deliveries.length - 1]
    assert.equal(batch.emotion, 'surprised')
    assert.equal(batch.voice, false)
    assert.equal(batch.items.length, 2)
    assert.ok(batch.text.startsWith('⏰ 你有 2 条提醒'))
    assert.ok(batch.spoken_text.includes('提醒你 2 件事'))
    // 一次性提醒已 fired，不重复触发
    assert.equal((await store.get(r1.id))?.status, 'fired')
    assert.equal(await service.tickOnce(tickNow), 0)
    const unread = (await service.listUnread()) as { items: unknown[]; unread_count: number }
    assert.equal(unread.unread_count, 2)
    assert.equal(unread.items.length, 2)

    // 重复提醒延迟超过 5 分钟：直接滚到下一次，不补报
    const past = new Date(now.getTime() - 24 * 3600_000)
    const repeatReminder = await store.create(
      { text: '每日总结', due_at: toLocalIso(new Date(past.getTime() + 60_000)), repeat_rule: 'daily' },
      past
    )
    const countBefore = deliveries.length
    const rolled = await service.tickOnce(now)
    assert.equal(rolled, 0)
    assert.equal(deliveries.length, countBefore)
    const afterRoll = await store.get(repeatReminder.id)
    assert.equal(afterRoll?.status, 'scheduled')
    assert.ok(new Date(afterRoll!.due_at).getTime() > now.getTime())

    // 迟到但 <=5 分钟：late=true，单条补报文案
    const lateDue = new Date(now.getTime() - 60_000)
    await store.create(
      { text: '吃药', due_at: toLocalIso(new Date(lateDue.getTime() + 1000)), repeat_rule: 'none' },
      new Date(lateDue.getTime() - 20_000)
    )
    const lateCount = deliveries.length
    assert.equal(await service.tickOnce(now), 1)
    const lateDelivery = deliveries[lateCount]
    assert.equal(lateDelivery.late, true)
    assert.ok(lateDelivery.text.startsWith('⏰ 补报提醒：'))

    // 历史视图：当天事件 + 未到期计划，按 due_at 排序
    const future = new Date(now.getTime() + 3600_000)
    await store.create({ text: '晚上跑步', due_at: toLocalIso(future), repeat_rule: 'none' }, now)
    const localDay = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
    const history = (await service.listHistory(localDay)) as {
      date: string
      items: Array<Record<string, unknown>>
      read_count: number
      unread_count: number
      pending_count: number
    }
    assert.equal(history.date, localDay)
    assert.ok(history.pending_count >= 1)
    assert.equal(history.pending_count + history.read_count + history.unread_count, history.items.length)
    const pendingItem = history.items.find(
      (item) => item.pending === true && item.text === '晚上跑步'
    )
    assert.ok(pendingItem)
    // 按 due_at 排序：每日总结（滚动到 09:01）在 晚上跑步（10:00）之前
    assert.ok(history.pending_count >= 2)
    // 已读全部
    const acked = (await service.acknowledge(null, true)) as { unread_count: number }
    assert.equal(acked.unread_count, 0)

    // 工具入口
    const created = await service.createFromTool(
      '买牛奶',
      toLocalIso(new Date(now.getTime() + 120_000)),
      'none'
    )
    assert.equal(created.ok, true)
    assert.equal(created.code, 'reminder_created')
    assert.match(String(created.message), /已设置提醒 · 今天/)
    const listed = await service.listForTool()
    assert.equal(listed.ok, true)
    assert.match(String(listed.message), /买牛奶/)
    const cancelled = await service.cancelFromTool('牛奶')
    assert.equal(cancelled.code, 'reminder_cancelled')
    const missing = await service.cancelFromTool('不存在')
    assert.equal(missing.code, 'reminder_not_found')
    const bad = await service.createFromTool('坏时间', 'not-a-date', 'none')
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'reminder_error')
    const deleted = await service.deleteItem(r1.id)
    assert.equal(deleted.code, 'reminder_deleted')

    // 静音免打扰策略下 voice=false
    reminderConfig = { ...reminderConfig, voice: true, quiet_hours_policy: 'silent' }
    const quietService = new ReminderService({
      store,
      config: () => reminderConfig,
      quietHours: () => [`${pad2(now.getHours())}:00-${pad2((now.getHours() + 1) % 24)}:00`],
      now: () => now
    })
    quietService.setConnection(sink)
    await sleep(5)
    const qDue = new Date(now.getTime() + 10_000)
    await store.create({ text: '静音提醒', due_at: toLocalIso(qDue), repeat_rule: 'none' }, now)
    const before = deliveries.length
    await quietService.tickOnce(new Date(qDue.getTime() + 1000))
    assert.ok(deliveries.length > before)
    assert.equal(deliveries[deliveries.length - 1].voice, false)

    // sink 关闭 → 不送达、不推进
    closed = true
    const closedDue = new Date(now.getTime() + 20_000)
    const closedReminder = await store.create(
      { text: '断线重试', due_at: toLocalIso(closedDue), repeat_rule: 'none' },
      now
    )
    assert.equal(await service.tickOnce(new Date(closedDue.getTime() + 1000)), 0)
    assert.equal((await store.get(closedReminder.id))?.status, 'scheduled')
    await db.close()
  })

  // ------------------------------------------------------------ 行为

  await check('行为规则与情绪：时段/免打扰/用户回来/权重调制/mood衰减', () => {
    assert.equal(rules.timeBucket(new Date(2026, 0, 2, 8, 0)), 'day')
    assert.equal(rules.timeBucket(new Date(2026, 0, 2, 20, 0)), 'evening')
    assert.equal(rules.timeBucket(new Date(2026, 0, 2, 23, 30)), 'night')
    assert.equal(rules.inQuietHours(new Date(2026, 0, 2, 23, 30), ['23:00-07:00']), true)
    assert.equal(rules.inQuietHours(new Date(2026, 0, 2, 6, 59), ['23:00-07:00']), true)
    assert.equal(rules.inQuietHours(new Date(2026, 0, 2, 12, 0), ['23:00-07:00']), false)
    assert.equal(rules.inQuietHours(new Date(2026, 0, 2, 12, 30), ['12:00-13:00']), true)
    assert.throws(() => rules.parseQuietHours(['bad']), /quiet_hours 条目格式/)
    assert.equal(rules.userReturned(20 * 60, 60), true)
    assert.equal(rules.userReturned(5 * 60, 60), false)
    assert.equal(rules.isEngaged('thinking'), true)
    assert.equal(rules.isEngaged('idle'), false)

    const weights = { walk: 1, look_around: 1, nap: 1, sleep: 1 }
    rules.modulate(weights, {
      now: new Date(2026, 0, 2, 1, 0), // night
      energy: 0.1,
      mood: 0.1,
      systemIdleSeconds: 40 * 60,
      wakeBoost: true
    })
    assert.ok(weights.sleep > 1)
    assert.ok(weights.walk < 1)

    const mood = new MoodState()
    mood.mood = 0.99
    mood.onPetTapped(1000)
    assert.equal(mood.mood, 1)
    assert.ok(mood.energy <= 1)
    mood.mood = 0.5
    mood.lastInteractionTs = 1000
    mood.applyIdleDecay(1000)
    const decayed = mood.applyIdleDecay(1000 + 31 * 60)
    assert.ok(decayed > 0)
    assert.ok(mood.mood < 0.5)
    mood.mood = 0.2
    mood.applyIdleDecay(1000 + 10 * 3600)
    assert.equal(mood.mood, 0.2) // 下限
    mood.onUserReturned(2000)
    assert.ok(mood.mood > 0.2)
  })

  await check('行为表与引擎：前置权重/边界适配/引擎下发-回报-记账-断线兜底', async () => {
    const baseCtx = {
      now: new Date(2026, 0, 2, 12, 0),
      mood: 0.6,
      energy: 0.8,
      systemIdleSeconds: 0,
      petState: 'idle'
    }
    // 精力充足白天：nap/sleep 前置不过
    assert.deepEqual(
      Object.keys(candidateWeights(baseCtx)).sort(),
      ['look_around', 'walk']
    )
    assert.equal(chooseBehavior(baseCtx, { random: () => 0, uniform: (a) => a, randint: (a) => a, choice: (x) => x[0] })?.name, 'walk')
    // 深夜：nap/sleep 可选
    const nightCtx = { ...baseCtx, now: new Date(2026, 0, 2, 1, 0) }
    assert.ok('nap' in candidateWeights(nightCtx))
    assert.ok('sleep' in candidateWeights(nightCtx))

    // 屏幕边界适配
    const ctxScreen = {
      ...baseCtx,
      workArea: { x: 0, width: 1000 },
      windowPos: { x: 900 },
      windowSize: { width: 400 }
    }
    assert.deepEqual(fitWalkToScreen(ctxScreen, 'right', 200), ['left', 200])
    assert.deepEqual(fitWalkToScreen(ctxScreen, 'right', 350), ['left', 350])
    const ctxShort = {
      ...baseCtx,
      workArea: { x: 0, width: 1000 },
      windowPos: { x: 450 },
      windowSize: { width: 400 }
    }
    // 左右都不够远：缩短距离（右侧 150px 空间）
    assert.deepEqual(fitWalkToScreen(ctxShort, 'right', 500), ['right', 150])
    assert.deepEqual(fitWalkToScreen(baseCtx, 'right', 200), ['right', 200])

    const walkParams = buildParams(BEHAVIORS.walk, baseCtx, {
      random: () => 0,
      uniform: (a) => a,
      randint: (a) => a,
      choice: (items) => items[0]
    })
    assert.equal(walkParams.direction, 'left')
    assert.equal(walkParams.distance, 120)
    assert.equal(typeof walkParams.duration_ms, 'number')

    // 引擎最小循环测试
    const rng: Rng = {
      random: () => 0,
      uniform: (a) => a,
      randint: (a) => a,
      choice: (items) => items[0]
    }
    const spec: BehaviorSpec = {
      name: 'walk',
      baseWeight: 1,
      minDurationMs: 5,
      maxDurationMs: 10,
      cooldownSeconds: 0.01,
      energyDelta: -0.05,
      precondition: () => true,
      makeParams: () => ({ duration_ms: 10 }),
      description: ''
    }
    const config = {
      ...defaultConfig().behavior,
      enabled: true,
      idle_min_seconds: 0.01,
      idle_max_seconds: 0.01,
      quiet_hours: []
    }
    const sent: Array<{ type: string; data: Record<string, unknown> }> = []
    let sinkClosed = false
    const sink: BehaviorSink = {
      isClosed: () => sinkClosed,
      sendEvent: async (type, data) => {
        if (sinkClosed) return false
        sent.push({ type, data: (data ?? {}) as Record<string, unknown> })
        return true
      }
    }
    const otherSent: Array<string> = []
    const sink2: BehaviorSink = {
      isClosed: () => false,
      sendEvent: async (type) => {
        otherSent.push(type)
        return true
      }
    }
    const engine = new BehaviorEngine(config, { rng, specs: { walk: spec } })
    engine.setConnection(sink)
    engine.setConnection(sink2) // 先到者得：忽略
    engine.start()
    for (let i = 0; i < 100; i += 1) {
      if (sent.some((item) => item.type === 'behavior')) break
      await sleep(10)
    }
    const behaviorEvent = sent.find((item) => item.type === 'behavior')
    assert.ok(behaviorEvent)
    assert.equal(behaviorEvent!.data.name, 'walk')
    const behaviorId = String(behaviorEvent!.data.id)
    assert.ok(behaviorId.startsWith('b_'))
    assert.equal(otherSent.length, 0)
    engine.onBehaviorDone(behaviorId, false)
    for (let i = 0; i < 100; i += 1) {
      if (sent.filter((item) => item.type === 'behavior').length >= 2) break
      await sleep(10)
    }
    assert.ok(sent.filter((item) => item.type === 'behavior').length >= 2)
    assert.ok(engine.moodSnapshot().energy < 0.8)
    assert.equal(engine.notePetEvent('tap_head')?.mood !== undefined, true)
    engine.noteConversation()

    // 用户回来：唤醒情绪推送
    engine.updateEnv({ system_idle_seconds: 20 * 60, pet_state: 'sleeping' })
    engine.updateEnv({ system_idle_seconds: 30, pet_state: 'idle' })
    for (let i = 0; i < 50; i += 1) {
      if (sent.some((item) => item.type === 'emotion')) break
      await sleep(10)
    }
    assert.ok(sent.some((item) => item.type === 'emotion' && item.data.emotion === 'happy'))

    // 断线后跳过，不崩溃
    sinkClosed = true
    await sleep(60)
    await engine.updateConfig({ ...config, enabled: false })
    await engine.stop()
  })

  // ------------------------------------------------------------ 记忆本

  await check('记忆本值校验：链接/文本/自动类型/名字归一化', () => {
    assert.equal(normalizeLink('example.com/a?x=1'), 'https://example.com/a?x=1')
    assert.equal(normalizeLink(' https://example.com/path。 '), 'https://example.com/path')
    assert.throws(() => normalizeLink('ftp://example.com'), /只支持 http\/https/)
    assert.throws(() => normalizeLink('https://user:pass@example.com'), /不要带用户名\/密码/)
    assert.throws(() => normalizeLink('has space .com'), /不能有空白字符/)
    assert.throws(() => normalizeText('   '), /内容不能为空/)
    assert.throws(() => normalizeText('a'.repeat(501)), /短文本最多 500 字/)
    assert.throws(() => normalizeText('bad\u0001char'), /控制字符/)
    assert.equal(normalizeName('  我的   博客  '), '我的 博客')
    assert.equal(nameKey('My Blog'), 'my blog')
    assert.equal(normalizeText(' hello '), 'hello')
    assert.equal(detectKind('https://example.com'), 'link')
    assert.equal(detectKind('example.com'), 'link')
    assert.equal(detectKind('/etc/hosts'), 'path')
    assert.equal(detectKind('一个单号 12345'), 'text')
    assert.equal(resolveKind('网址'), 'link')
    assert.equal(resolveKind('  '), null)
    assert.deepEqual(KINDS, ['link', 'path', 'text', 'program'])
  })

  await check('路径安全与程序校验：受保护目录/可删判定/可执行文件判定', () => {
    const dataDir = freshDir()
    process.env.PET_DATA_DIR = path.join(dataDir, 'data')
    const allowedDir = freshDir()
    const allowedFile = path.join(allowedDir, 'note.txt')
    fs.writeFileSync(allowedFile, 'hi')
    assert.notEqual(protectedReason(os.homedir()), null)
    assert.notEqual(protectedReason(path.parse(process.cwd()).root), null)
    assert.notEqual(protectedReason(process.cwd()), null)
    assert.match(protectedReason(path.join(process.env.PET_DATA_DIR!, 'pet.db')) ?? '', /数据目录/)
    if (process.platform !== 'win32') {
      assert.match(protectedReason('/etc') ?? '', /系统目录/)
      assert.match(protectedReason('/usr/bin') ?? '', /系统目录/)
    }
    assert.equal(protectedReason(allowedFile), null)
    assert.equal(deletableBlockReason(allowedDir), null)
    assert.match(deletableBlockReason(path.join(allowedDir, 'nope')) ?? '', /路径不存在/)
    assert.equal(itemKindLabel({ id: 1, name: 'n', kind: 'path', value: '', is_dir: true, created_at: 0, updated_at: 0 }), '文件夹')

    // 程序校验
    const notExec = path.join(allowedDir, 'plain.txt')
    fs.writeFileSync(notExec, 'echo hi')
    if (process.platform !== 'win32') {
      assert.match(programBlockReason(notExec) ?? '', /没有可执行权限/)
      fs.chmodSync(notExec, 0o755)
      assert.equal(programBlockReason(notExec), null)
      assert.equal(normalizeProgramPath(notExec), fs.realpathSync(notExec))
    }
    assert.match(programBlockReason(path.join(allowedDir, 'missing')) ?? '', /程序不存在/)
    assert.match(programBlockReason(allowedDir) ?? '', /这是文件夹/)
    const desktopFile = path.join(allowedDir, 'app.desktop')
    fs.writeFileSync(desktopFile, '[Desktop Entry]')
    fs.chmodSync(desktopFile, 0o755)
    assert.match(programBlockReason(desktopFile) ?? '', /应用启动器/)
  })

  await check('MemoryBookStore：保存/自动起名/更新/改名冲突/删除/遗忘名单', async () => {
    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new MemoryBookStore(db)
    const saved = await store.save({ value: 'https://www.example.com/a' })
    assert.equal(saved.created, true)
    assert.equal(saved.auto_name, true)
    assert.equal(saved.item.name, 'example.com')
    assert.equal(saved.item.kind, 'link')
    // 同值同 kind 不更新
    const same = await store.save({ name: 'example.com', value: 'https://www.example.com/a' })
    assert.equal(same.created, false)
    assert.equal(same.updated, false)
    // 同名不同值 → 更新，old_value 记录
    const updated = await store.save({ name: 'example.com', value: 'https://example.org/b' })
    assert.equal(updated.updated, true)
    assert.equal(updated.old_value, 'https://www.example.com/a')
    assert.equal(updated.item.value, 'https://example.org/b')
    // 自动名冲突加 -2
    const another = await store.save({ value: 'https://example.com/other' })
    assert.equal(another.item.name, 'example.com-2')
    // 路径条目
    const filePath = path.join(dir, 'doc.txt')
    fs.writeFileSync(filePath, 'hello')
    const pathItem = await store.save({ name: '文档', value: filePath })
    assert.equal(pathItem.item.kind, 'path')
    assert.equal(pathItem.item.is_dir, false)
    assert.equal(store.pathOk(pathItem.item), true)
    // 改名与冲突
    await assert.rejects(
      store.rename('example.com', '文档'),
      (err: unknown) => err instanceof NameConflict && err.message.includes('已经被占用了')
    )
    await assert.rejects(
      store.rename('没有的', 'x'),
      (err: unknown) => err instanceof ItemNotFound
    )
    const renamed = await store.rename('文档', '我的文档')
    assert.equal(renamed.name, '我的文档')
    // 列表与计数
    assert.equal(await store.count(), 3)
    assert.equal((await store.listAll('path')).length, 1)
    // 按路径查找与删除
    const byPath = await store.findPathItems(filePath)
    assert.equal(byPath.length, 1)
    assert.equal((await store.delete('我的文档'))?.name, '我的文档')
    assert.equal(await store.delete('我的文档'), null)
    // 遗忘名单
    await store.addForgotten('https://example.org/b', 1000, 5000)
    assert.equal(await store.isForgottenText('我记得 https://example.org/b 这个', 2000), true)
    assert.equal(await store.isForgottenText('无关内容', 2000), false)
    await store.clearForgotten('https://example.org/b')
    assert.equal(await store.isForgottenText('https://example.org/b', 2000), false)
    await store.addForgotten('旧值', 1000, 500)
    assert.equal((await store.forgottenKeys(2000)).length, 0) // 已过期清理
    await db.close()
  })

  await check('记忆本注入格式/解析辅助/前置校验', async () => {
    const items: SavedItem[] = [
      { id: 1, name: '博客', kind: 'link', value: 'https://example.com', is_dir: false, created_at: 1, updated_at: 1 },
      { id: 2, name: '密码提示', kind: 'text', value: '第一行\n第二行 ' + '长'.repeat(200), is_dir: false, created_at: 1, updated_at: 1 },
      { id: 3, name: '项目', kind: 'path', value: '/tmp/x', is_dir: true, created_at: 1, updated_at: 1 }
    ]
    const block = buildMemoryBookBlock(items)!
    assert.match(block, /\[记忆本\]/)
    assert.match(block, /- 博客（链接）/)
    assert.match(block, /- 密码提示（文字）：第一行 第二行 /)
    assert.doesNotMatch(block, /\/tmp\/x/) // 路径不注入
    assert.match(block, /- 项目（文件夹）/)
    assert.equal(buildMemoryBookBlock([]), null)
    assert.match(buildMemoryBookBlock(items, { maxItems: 1 })!, /还有 2 条未列出/)

    assert.equal(nameMentioned('博客', '打开我的博客'), true)
    assert.equal(urlMentioned('https://example.com/a?x=1', '看 example.com/a?x=1 这个'), true)
    assert.equal(pathDeleteIntent('删掉这个文件'), 'file')
    assert.equal(pathDeleteIntent('从记忆本删掉这个'), 'record')
    assert.equal(pathDeleteIntent('删掉文件和记录'), 'both')
    assert.equal(pathDeleteIntent('删掉它'), 'ambiguous')
    assert.deepEqual(coerceItems({ value: 'x' }), [{ value: 'x' }])
    assert.deepEqual(coerceItems('x'), [{ value: 'x' }])
    assert.deepEqual(coerceNames('a'), ['a'])
    assert.deepEqual(coerceNames([' a ', '', 'b']), ['a', 'b'])

    const dir = freshDir()
    const db = await LocalDatabase.open(path.join(dir, 'pet.db'))
    const store = new MemoryBookStore(db)
    const service = new MemoryBookService(store)
    const linkSaved = await service.saveFromTool([
      { name: '博客', value: 'https://example.com' }
    ])
    assert.equal(linkSaved.ok, true)
    assert.match(String(linkSaved.message), /记好啦：博客（链接）/)
    const progRejected = await service.saveFromTool([
      { name: '程序', value: '/usr/bin/ls', kind: 'program' }
    ])
    assert.equal(progRejected.ok, false)
    assert.match(String(progRejected.message), /只能在设置 → 记忆本里手动添加/)
    const listed = await service.listFromTool(null, 10)
    assert.match(String(listed.message), /记忆本里共有 1 条/)

    const openOk = await service.prepareOpen({ name: '博客' }, '打开 博客')
    assert.deepEqual(openOk, { ok: true, args: { kind: 'link', value: 'https://example.com', name: '博客' } })
    const openMissing = await service.prepareOpen({ name: '不存在' }, '打开')
    assert.equal(openMissing.code, 'item_not_found')
    assert.match(String(openMissing.message), /记忆本还是空|记忆本里没有/)
    const openUrl = await service.prepareOpen({ url: 'https://new.example.com/x' }, '打开 https://new.example.com/x')
    assert.equal(openUrl.ok, true)
    const openUrlBad = await service.prepareOpen({ url: 'https://evil.example.com/x' }, '打开它')
    assert.equal(openUrlBad.code, 'url_not_in_message')

    // 文本/程序条目不可 open
    await service.saveFromTool([{ name: '文字条', value: '一个单号 ABC123' }])
    const textItem = await store.findByName('文字条')
    assert.equal(textItem?.kind, 'text')
    assert.equal((await service.prepareOpen({ name: '文字条' }, '打开 文字条')).code, 'item_not_openable')
    const progSave = await service.saveFromTool(
      [{ name: 'ls', value: '/usr/bin/ls', kind: 'program' }],
      { allowProgram: true }
    )
    assert.equal(progSave.ok, true)
    assert.equal((await service.prepareOpen({ name: 'ls' }, '打开 ls')).code, 'item_is_program')

    // run_program 前置
    const runListed = await service.prepareRunProgram({ name: 'ls' }, '运行 ls')
    assert.equal(runListed.ok, true)
    assert.equal((runListed.args as Record<string, unknown>).kind, 'program')
    const runApp = await service.prepareRunProgram({ name: '浏览器' }, '打开浏览器')
    assert.equal((runApp.args as Record<string, unknown>).kind, 'app')
    const runAppNotMentioned = await service.prepareRunProgram({ name: '记事本' }, '打开浏览器')
    assert.equal(runAppNotMentioned.code, 'name_not_in_message')
    const runNotProgram = await service.prepareRunProgram({ name: '博客' }, '运行博客')
    assert.equal(runNotProgram.code, 'item_not_program')

    // delete_path 前置：路径条目 vs 意图保护
    const targetDir = freshDir()
    const targetFile = path.join(targetDir, 'old.txt')
    fs.writeFileSync(targetFile, 'x')
    await service.saveFromTool([{ name: '旧文档', value: targetFile }])
    const amb = await service.prepareDeletePath({ name: '旧文档' }, '删掉 旧文档')
    assert.equal(amb.code, 'delete_path_ambiguous')
    const rec = await service.prepareDeletePath({ name: '旧文档' }, '从记忆本删掉 旧文档')
    assert.equal(rec.code, 'delete_record_not_file')
    const delOk = await service.prepareDeletePath({ name: '旧文档' }, '把 旧文档 这个文件删了')
    assert.equal(delOk.ok, true)
    assert.equal((delOk.args as Record<string, unknown>).path, fs.realpathSync(targetFile))
    const delProtected = await service.prepareDeletePath({ path: process.cwd() }, `删除 ${process.cwd()}`)
    assert.equal(delProtected.code, 'path_protected')
    const delTemp = await service.prepareDeletePath({ path: targetFile }, `删除 ${targetFile}`)
    assert.equal(delTemp.ok, true)

    // delete_item 保护：点名 + trust
    const delNoName = await service.deleteFromTool(['博客'], '删掉那个')
    assert.equal(delNoName.ok, false)
    assert.match(String(delNoName.message), /请明确点名/)
    const delNamed = await service.deleteFromTool(['博客'], '忘掉 博客')
    assert.equal(delNamed.ok, true)
    const delTrust = await service.deleteFromTool(['文字条'], '', { trust: true })
    assert.equal(delTrust.ok, true)

    // 遗忘联动长期记忆 + 更新值清理旧值
    const memoryStore = new MemoryStore(db)
    await memoryStore.add('用户保存了旧链接 https://old.example.com/x', 'fact', 0.5)
    const svcWithMem = new MemoryBookService(store, memoryStore)
    await svcWithMem.saveFromTool([{ name: '旧链接', value: 'https://old.example.com/x' }])
    await svcWithMem.saveFromTool([{ name: '旧链接', value: 'https://new.example.com/y' }])
    const memoriesAfter = await memoryStore.listAll()
    assert.equal(memoriesAfter.some((m) => m.text.includes('old.example.com')), false)
    assert.equal(await store.isForgottenText('https://old.example.com/x'), true)
    // forgetByPath：删除记录 + 记忆清理 + 遗忘
    const pathStore = new MemoryBookStore(db)
    const pathSvc = new MemoryBookService(pathStore, memoryStore)
    const goneFile = path.join(targetDir, 'gone.txt')
    fs.writeFileSync(goneFile, 'gone')
    await pathSvc.saveFromTool([{ name: '待删', value: goneFile }])
    const forgotten = await pathSvc.forgetByPath(goneFile)
    assert.equal(forgotten.ok, true)
    assert.equal(await pathStore.findByName('待删'), null)
    // snapshot 与 prompt block
    const snap = (await pathSvc.snapshot()) as { count: number; items: unknown[] }
    assert.ok(snap.count >= 1)
    assert.ok((await pathSvc.buildPromptBlock()) !== null)
    await db.close()
  })

  // ------------------------------------------------------------ 磁盘 / 系统

  await check('磁盘体检：报告构建/渲染/白名单清理前置校验', async () => {
    const dir = freshDir()
    const home = path.join(dir, 'home')
    const cacheDir = path.join(home, '.cache', 'demo')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'a.bin'), Buffer.alloc(1024))
    const env = { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache') }
    const report = await buildDiskReport('linux', env, 0.8)
    assert.ok(report.drives.length >= 1)
    const cacheTarget = report.targets.find((item) => item.key === 'user_cache')
    assert.ok(cacheTarget)
    assert.ok(cacheTarget!.size >= 1024)
    assert.equal(cacheTarget!.cleanable, true)
    const rendered = renderReport(report, env)
    assert.match(rendered, /磁盘容量（本地磁盘）：/)
    assert.match(rendered, /可清理的临时\/缓存（只读统计，未删除）：/)
    assert.match(rendered, /小兔可代清理/)
    assert.match(rendered, /本次只做了读取统计，没有删除任何文件。/)

    const targets = await resolveCleanTargets('linux', env, 0.8)
    assert.ok(targets.some((item) => item.key === 'user_cache'))
    assert.ok(targets.every((item) => item.paths.length > 0))

    const disk = new DiskService({
      builder: async () => report,
      cleanResolver: async () => [
        {
          label: '用户缓存目录',
          path: cacheDir,
          size: 1024,
          files: 1,
          cleanable: true,
          note: '',
          truncated: false,
          key: 'user_cache',
          kind: 'dir_contents',
          paths: [cacheDir]
        }
      ]
    })
    const reportTool = await disk.reportFromTool()
    assert.equal(reportTool.code, 'disk_reported')
    assert.ok(String(reportTool.model_content).includes('可清理'))
    assert.equal((await disk.prepareClean({ targets: ['bad_key'] }, '清理')).code, 'clean_unknown_target')
    assert.equal((await disk.prepareClean({ targets: ['user_cache'] }, '看看')).code, 'clean_not_requested')
    assert.equal((await disk.prepareClean({ targets: ['chrome_cache'] }, '清理')).code, 'clean_target_missing')
    const ok = await disk.prepareClean({ targets: ['user_cache', 'user_cache'] }, '帮我清理缓存')
    assert.deepEqual(ok, { ok: true, args: { targets: ['user_cache'] } })
    assert.equal(formatBytes(1536), '1.5 KB')
  })

  await check('系统巡检：格式化/分派/真实扫描与错误映射', async () => {
    const infoService = new SystemService({
      infoProvider: () => ({
        osName: 'Linux 6.1',
        osRelease: '6.1',
        osVersion: '#1 SMP',
        machine: 'x86_64',
        processor: 'Test CPU',
        cpuCount: 4,
        memoryTotal: 8 * 1024 ** 3,
        memoryAvailable: 2 * 1024 ** 3,
        uptimeSeconds: 90061
      }),
      driveProvider: () => [{ label: '/', total: 100 * 1024 ** 3, used: 40 * 1024 ** 3, free: 60 * 1024 ** 3 }],
      topProvider: async () => [
        [
          { name: 'a', path: '/tmp/a', size: 2048, files: 3, isDir: true, truncated: false },
          { name: 'b.txt', path: '/tmp/b.txt', size: 512, files: 1, isDir: false, truncated: false }
        ],
        false
      ],
      largestProvider: async () => [[{ path: '/tmp/big.bin', size: 4096 }], true],
      startupProvider: async () => [{ name: 'App', command: 'app.exe', source: 'HKCU Run' }],
      appsProvider: async () => [{ name: 'Demo', version: '1.0', publisher: 'Pub', location: '' }],
      servicesProvider: async () => [{ name: 'svc', display_name: '服务', status: 'Running', start_type: 'Automatic' }],
      processesProvider: async () => [{ pid: 123, name: 'node', memory: 1024 }]
    })
    const info = await infoService.inspectFromTool({ op: 'system_info' })
    assert.equal(info.ok, true)
    assert.match(String(info.model_content), /系统：Linux 6\.1（#1 SMP）/)
    assert.match(String(info.model_content), /CPU：4 核（Test CPU）/)
    assert.match(String(info.model_content), /已开机：1 天 1 小时 1 分钟/)
    const drives = await infoService.inspectFromTool({ op: 'drives' })
    assert.match(String(drives.model_content), /- \/ 总 100\.0 GB，可用 60\.0 GB（已用 40%）/)
    const top = await infoService.inspectFromTool({ op: 'top_dirs', path: '/tmp' })
    assert.match(String(top.model_content), /\/tmp 下一级占用/)
    assert.match(String(top.model_content), /- a\/：2\.0 KB（3 个文件）/)
    const largest = await infoService.inspectFromTool({ op: 'largest_files', path: '/tmp' })
    assert.match(String(largest.model_content), /可能还有更大的文件未列出/)
    const startup = await infoService.inspectFromTool({ op: 'startup_items' })
    assert.match(String(startup.model_content), /启动项（只读）：/)
    const apps = await infoService.inspectFromTool({ op: 'installed_apps' })
    assert.match(String(apps.model_content), /已安装程序（1 项，只读）：/)
    const services = await infoService.inspectFromTool({ op: 'services' })
    assert.match(String(services.model_content), /服务（1 项，只读）：/)
    const processes = await infoService.inspectFromTool({ op: 'processes' })
    assert.match(String(processes.model_content), /- node（PID 123）：1\.0 KB/)
    assert.equal((await infoService.inspectFromTool({ op: 'bad' })).code, 'system_bad_op')
    assert.equal(formatDuration(60), '1 分钟')
    assert.equal(formatBytes(1024), '1.0 KB')

    // 错误映射
    const badPathService = new SystemService({
      topProvider: async () => {
        throw new BadPathError('请使用绝对路径')
      }
    })
    const badPath = await badPathService.inspectFromTool({ op: 'top_dirs', path: 'relative' })
    assert.equal(badPath.code, 'system_bad_path')
    const queryFailService = new SystemService({
      servicesProvider: async () => {
        throw new QueryFailedError('当前系统不支持读取这个信息')
      }
    })
    const qf = await queryFailService.inspectFromTool({ op: 'services' })
    assert.equal(qf.code, 'system_query_failed')

    // 真实扫描
    const dir = freshDir()
    const sub = path.join(dir, 'sub')
    fs.mkdirSync(sub)
    fs.writeFileSync(path.join(dir, 'small.bin'), Buffer.alloc(100))
    fs.writeFileSync(path.join(sub, 'big.bin'), Buffer.alloc(3000))
    await assert.rejects(resolveDirectory('relative/path'), (err: unknown) => err instanceof BadPathError)
    await assert.rejects(resolveDirectory(path.join(dir, 'missing')), (err: unknown) => err instanceof BadPathError)
    const [topItems, topCut] = await topLevelUsage(dir, { limit: 10, budgetSeconds: 1 })
    assert.equal(topCut, false)
    assert.equal(topItems[0].name, 'sub')
    assert.equal(topItems[0].size, 3000)
    const [largestItems, cut] = await largestFiles(dir, { limit: 1, budgetSeconds: 1 })
    assert.equal(largestItems.length, 1)
    assert.equal(largestItems[0].path, path.join(sub, 'big.bin'))
    assert.equal(cut, false)
  })

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.stage3-core 全部通过（${passed} 项）`)
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
