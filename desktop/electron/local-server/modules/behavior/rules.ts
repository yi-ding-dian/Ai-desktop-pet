/**
 * 行为引擎情境调制规则（对齐 Python 端 modules/behavior/rules.py）：纯函数。
 */

export type TimeBucket = 'day' | 'evening' | 'night'

export const DAY_START_HOUR = 7
export const NIGHT_START_HOUR = 23
export const AWAY_THRESHOLD_SECONDS = 15 * 60
export const BACK_THRESHOLD_SECONDS = 2 * 60
const ENGAGED_STATES = new Set(['thinking', 'speaking', 'dragging'])

export function timeBucket(now: Date): TimeBucket {
  const hour = now.getHours()
  if (hour >= DAY_START_HOUR && hour < NIGHT_START_HOUR - 4) return 'day'
  if (hour >= NIGHT_START_HOUR - 4 && hour < NIGHT_START_HOUR) return 'evening'
  return 'night'
}

function parseHhmm(text: string): number {
  const pieces = text.trim().split(':')
  if (pieces.length !== 2 || !pieces.every((piece) => /^\d+$/.test(piece))) {
    throw new Error(`时间格式应为 'HH:MM'：${JSON.stringify(text)}`)
  }
  const hour = Number(pieces[0])
  const minute = Number(pieces[1])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`时间越界：${JSON.stringify(text)}`)
  }
  return hour * 60 + minute
}

export function parseQuietHours(specs: readonly string[]): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  for (const spec of specs) {
    const text = spec.trim()
    if (!text) continue
    const parts = text.split('-')
    if (parts.length !== 2) {
      throw new Error(`quiet_hours 条目格式应为 'HH:MM-HH:MM'：${JSON.stringify(spec)}`)
    }
    spans.push([parseHhmm(parts[0]), parseHhmm(parts[1])])
  }
  return spans
}

export function inQuietHours(now: Date, specs: readonly string[]): boolean {
  if (!specs || specs.length === 0) return false
  const minute = now.getHours() * 60 + now.getMinutes()
  for (const [start, end] of parseQuietHours(specs)) {
    if (start === end) continue
    if (start < end) {
      if (minute >= start && minute < end) return true
    } else if (minute >= start || minute < end) {
      return true
    }
  }
  return false
}

export function userReturned(prevIdleSeconds: number, curIdleSeconds: number): boolean {
  return prevIdleSeconds > AWAY_THRESHOLD_SECONDS && curIdleSeconds < BACK_THRESHOLD_SECONDS
}

export function isEngaged(petState: string | null | undefined): boolean {
  return petState !== null && petState !== undefined && ENGAGED_STATES.has(petState)
}

const TIME_FACTORS: Record<TimeBucket, Record<string, number>> = {
  day: { walk: 1.3, look_around: 1.2 },
  evening: {},
  night: { walk: 0.35, look_around: 0.5, nap: 1.6, sleep: 2.2 }
}
const LOW_ENERGY_THRESHOLD = 0.35
const HIGH_ENERGY_THRESHOLD = 0.75
const LOW_ENERGY_FACTORS: Record<string, number> = { nap: 1.8, sleep: 1.6, walk: 0.6 }
const HIGH_ENERGY_FACTORS: Record<string, number> = { walk: 1.15 }
const LOW_MOOD_THRESHOLD = 0.35
const HIGH_MOOD_THRESHOLD = 0.7
const LOW_MOOD_FACTORS: Record<string, number> = { walk: 0.75, nap: 1.15 }
const HIGH_MOOD_FACTORS: Record<string, number> = { walk: 1.2, look_around: 1.15 }
const AWAY_IDLE_SECONDS = AWAY_THRESHOLD_SECONDS
const AWAY_FACTORS: Record<string, number> = { nap: 1.5, sleep: 1.8, look_around: 0.6, walk: 0.7 }
const LONG_AWAY_IDLE_SECONDS = 30 * 60
const LONG_AWAY_FACTORS: Record<string, number> = { sleep: 1.4 }
const WAKE_BOOST_FACTORS: Record<string, number> = { walk: 1.8, look_around: 1.6, nap: 0.4 }

function applyFactors(weights: Record<string, number>, factors: Record<string, number>): void {
  for (const [name, factor] of Object.entries(factors)) {
    if (name in weights) weights[name] *= factor
  }
}

export function applyTimeOfDay(weights: Record<string, number>, bucket: TimeBucket): void {
  applyFactors(weights, TIME_FACTORS[bucket])
}

export function applyEnergy(weights: Record<string, number>, energy: number): void {
  if (energy < LOW_ENERGY_THRESHOLD) applyFactors(weights, LOW_ENERGY_FACTORS)
  else if (energy > HIGH_ENERGY_THRESHOLD) applyFactors(weights, HIGH_ENERGY_FACTORS)
}

export function applyMood(weights: Record<string, number>, mood: number): void {
  if (mood > HIGH_MOOD_THRESHOLD) applyFactors(weights, HIGH_MOOD_FACTORS)
  else if (mood < LOW_MOOD_THRESHOLD) applyFactors(weights, LOW_MOOD_FACTORS)
}

export function applySystemIdle(
  weights: Record<string, number>,
  systemIdleSeconds: number | null | undefined
): void {
  if (systemIdleSeconds === null || systemIdleSeconds === undefined) return
  if (systemIdleSeconds > AWAY_IDLE_SECONDS) applyFactors(weights, AWAY_FACTORS)
  if (systemIdleSeconds > LONG_AWAY_IDLE_SECONDS) applyFactors(weights, LONG_AWAY_FACTORS)
}

export function applyWakeBoost(weights: Record<string, number>): void {
  applyFactors(weights, WAKE_BOOST_FACTORS)
}

export function modulate(
  weights: Record<string, number>,
  options: {
    now: Date
    energy: number
    mood: number
    systemIdleSeconds: number | null | undefined
    wakeBoost?: boolean
  }
): Record<string, number> {
  applyTimeOfDay(weights, timeBucket(options.now))
  applyEnergy(weights, options.energy)
  applyMood(weights, options.mood)
  applySystemIdle(weights, options.systemIdleSeconds)
  if (options.wakeBoost) applyWakeBoost(weights)
  return weights
}
