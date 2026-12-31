/**
 * v1 行为表（对齐 Python 端 modules/behavior/behaviors.py）：
 * walk / look_around / nap / sleep 的权重、前置条件、参数工厂与屏幕边界适配。
 */
import * as rules from './rules'

export const WALK_SPEED_PX_PER_SECOND = 140.0
export const WALK_DISTANCE_RANGE: [number, number] = [120, 320]
export const MIN_WALK_DISTANCE = 40
export const MIN_WALK_DURATION_MS = 400
export const DEFAULT_WINDOW_WIDTH = 400
export const NAP_DURATION_RANGE: [number, number] = [20_000, 45_000]
export const SLEEP_DURATION_RANGE: [number, number] = [60_000, 150_000]
export const LOOK_AROUND_DURATION_RANGE: [number, number] = [2_500, 5_000]
export const NAP_ENERGY_THRESHOLD = 0.55
export const SLEEP_ENERGY_THRESHOLD = 0.3

export interface Rng {
  random(): number
  uniform(min: number, max: number): number
  randint(min: number, max: number): number
  choice<T>(items: readonly T[]): T
}

export function createDefaultRng(): Rng {
  return {
    random: () => Math.random(),
    uniform: (min, max) => min + Math.random() * (max - min),
    randint: (min, max) => Math.floor(min + Math.random() * (max - min + 1)),
    choice: <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)]
  }
}

export interface BehaviorContext {
  now: Date
  mood: number
  energy: number
  systemIdleSeconds?: number | null
  petState?: string | null
  workArea?: Record<string, unknown> | null
  windowPos?: Record<string, unknown> | null
  windowSize?: Record<string, unknown> | null
  userJustReturned?: boolean
}

export interface BehaviorSpec {
  name: string
  baseWeight: number
  minDurationMs: number
  maxDurationMs: number
  cooldownSeconds: number
  energyDelta: number
  precondition: (ctx: BehaviorContext) => boolean
  makeParams: (ctx: BehaviorContext, rng: Rng) => Record<string, unknown>
  description: string
}

export function maxDurationSeconds(spec: BehaviorSpec): number {
  return spec.maxDurationMs / 1000
}

function canNap(ctx: BehaviorContext): boolean {
  if (ctx.energy < NAP_ENERGY_THRESHOLD) return true
  if (rules.timeBucket(ctx.now) === 'night') return true
  return (
    ctx.systemIdleSeconds !== null &&
    ctx.systemIdleSeconds !== undefined &&
    ctx.systemIdleSeconds > rules.AWAY_THRESHOLD_SECONDS
  )
}

function canSleep(ctx: BehaviorContext): boolean {
  return ctx.energy < SLEEP_ENERGY_THRESHOLD || rules.timeBucket(ctx.now) === 'night'
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'boolean' || typeof value !== 'number' || !Number.isFinite(value)) {
    return null
  }
  return value
}

export function fitWalkToScreen(
  ctx: BehaviorContext,
  direction: string,
  distance: number
): [string, number] {
  const area = ctx.workArea ?? {}
  const pos = ctx.windowPos ?? {}
  const size = ctx.windowSize ?? {}
  const waX = asNumber(area.x)
  const waWidth = asNumber(area.width)
  const winX = asNumber(pos.x)
  const winWidth = asNumber(size.width) ?? DEFAULT_WINDOW_WIDTH
  if (waX === null || waWidth === null || winX === null) return [direction, distance]
  const leftSpace = winX - waX
  const rightSpace = waX + waWidth - (winX + winWidth)
  if (direction === 'right' && rightSpace < distance) {
    if (leftSpace >= distance) return ['left', distance]
    distance = Math.trunc(
      Math.max(MIN_WALK_DISTANCE, Math.min(rightSpace, Math.max(leftSpace, 0)))
    )
  } else if (direction === 'left' && leftSpace < distance) {
    if (rightSpace >= distance) return ['right', distance]
    distance = Math.trunc(
      Math.max(MIN_WALK_DISTANCE, Math.min(leftSpace, Math.max(rightSpace, 0)))
    )
  }
  return [direction, distance]
}

function walkParams(ctx: BehaviorContext, rng: Rng): Record<string, unknown> {
  let direction = rng.choice(['left', 'right'])
  let distance = rng.randint(WALK_DISTANCE_RANGE[0], WALK_DISTANCE_RANGE[1])
  ;[direction, distance] = fitWalkToScreen(ctx, direction, distance)
  const duration = Math.max(
    MIN_WALK_DURATION_MS,
    Math.round((distance / WALK_SPEED_PX_PER_SECOND) * 1000)
  )
  return { direction, distance, duration_ms: duration }
}

function durationOnly(range: [number, number]): (ctx: BehaviorContext, rng: Rng) => Record<string, unknown> {
  return (_ctx, rng) => ({ duration_ms: rng.randint(range[0], range[1]) })
}

export const BEHAVIORS: Record<string, BehaviorSpec> = {
  walk: {
    name: 'walk',
    baseWeight: 1.0,
    minDurationMs: 800,
    maxDurationMs: 3_000,
    cooldownSeconds: 6.0,
    energyDelta: -0.02,
    precondition: () => true,
    makeParams: walkParams,
    description: '左/右短移动（窗口缓动 + 行走动画）'
  },
  look_around: {
    name: 'look_around',
    baseWeight: 0.8,
    minDurationMs: LOOK_AROUND_DURATION_RANGE[0],
    maxDurationMs: LOOK_AROUND_DURATION_RANGE[1],
    cooldownSeconds: 4.0,
    energyDelta: -0.01,
    precondition: () => true,
    makeParams: durationOnly(LOOK_AROUND_DURATION_RANGE),
    description: '原地张望（头部/视线扫视）'
  },
  nap: {
    name: 'nap',
    baseWeight: 0.5,
    minDurationMs: NAP_DURATION_RANGE[0],
    maxDurationMs: NAP_DURATION_RANGE[1],
    cooldownSeconds: 20.0,
    energyDelta: 0.15,
    precondition: canNap,
    makeParams: durationOnly(NAP_DURATION_RANGE),
    description: '打盹短睡（恢复少量精力）'
  },
  sleep: {
    name: 'sleep',
    baseWeight: 0.25,
    minDurationMs: SLEEP_DURATION_RANGE[0],
    maxDurationMs: SLEEP_DURATION_RANGE[1],
    cooldownSeconds: 60.0,
    energyDelta: 0.35,
    precondition: canSleep,
    makeParams: durationOnly(SLEEP_DURATION_RANGE),
    description: '深睡（仅精力很低或深夜；恢复大量精力）'
  }
}

export function candidateWeights(
  ctx: BehaviorContext,
  specs?: Record<string, BehaviorSpec>
): Record<string, number> {
  const table = specs ?? BEHAVIORS
  const weights: Record<string, number> = {}
  for (const [name, spec] of Object.entries(table)) {
    if (spec.precondition(ctx)) weights[name] = spec.baseWeight
  }
  rules.modulate(weights, {
    now: ctx.now,
    energy: ctx.energy,
    mood: ctx.mood,
    systemIdleSeconds: ctx.systemIdleSeconds,
    wakeBoost: ctx.userJustReturned
  })
  for (const name of Object.keys(weights)) {
    if (weights[name] <= 0) delete weights[name]
  }
  return weights
}

export function chooseBehavior(
  ctx: BehaviorContext,
  rng: Rng,
  specs?: Record<string, BehaviorSpec>
): BehaviorSpec | null {
  const table = specs ?? BEHAVIORS
  const weights = candidateWeights(ctx, table)
  const names = Object.keys(weights)
  if (names.length === 0) return null
  let total = 0
  for (const name of names) total += weights[name]
  let target = rng.random() * total
  let chosen = names[names.length - 1]
  for (const name of names) {
    target -= weights[name]
    if (target < 0) {
      chosen = name
      break
    }
  }
  return table[chosen]
}

export function buildParams(
  spec: BehaviorSpec,
  ctx: BehaviorContext,
  rng: Rng
): Record<string, unknown> {
  return spec.makeParams(ctx, rng)
}
