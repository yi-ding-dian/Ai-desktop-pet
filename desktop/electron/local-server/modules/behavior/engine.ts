/**
 * 自主行为引擎（对齐 Python 端 modules/behavior/engine.py）：
 * 空闲计时 → 权重掷骰 × 情境调制 → 下发 behavior 指令 → 等待 behavior_done（超时/断线兜底）→ 记账冷却。
 */
import { randomUUID } from 'node:crypto'
import * as rules from './rules'
import { MoodState } from './mood'
import {
  BEHAVIORS,
  buildParams,
  chooseBehavior,
  createDefaultRng,
  maxDurationSeconds,
  type BehaviorSpec,
  type Rng
} from './behaviors'
import type { BehaviorConfigData } from '../../shared/config'

export const CONNECTION_POLL_SECONDS = 1.0
export const DONE_TIMEOUT_BUFFER_SECONDS = 5.0
export const WAKE_BOOST_WINDOW_SECONDS = 5 * 60
export const LIGHT_GREETING_EMOTION = 'happy'

export interface BehaviorSink {
  sendEvent(msgType: string, data?: unknown): Promise<boolean>
  isClosed(): boolean
}

interface EnvSnapshot {
  systemIdleSeconds: number | null
  petState: string | null
  workArea: Record<string, unknown> | null
  windowPos: Record<string, unknown> | null
  windowSize: Record<string, unknown> | null
}

function logInfo(message: string): void {
  console.log(`[local-server] ${message}`)
}

export class BehaviorEngine {
  private config: BehaviorConfigData
  private readonly rng: Rng
  private readonly specs?: Record<string, BehaviorSpec>
  private readonly mood = new MoodState()
  private env: EnvSnapshot = {
    systemIdleSeconds: null,
    petState: null,
    workArea: null,
    windowPos: null,
    windowSize: null
  }
  private sink: BehaviorSink | null = null
  private pending: { id: string; resolve: (interrupted: boolean | null) => void } | null = null
  private waitingSpec: BehaviorSpec | null = null
  private wakeTs = 0
  private running = false
  private task: Promise<void> | null = null
  private wakeDelay: (() => void) | null = null
  private cancelDelay: ((early: boolean) => void) | null = null

  constructor(
    config: BehaviorConfigData,
    options: { rng?: Rng; specs?: Record<string, BehaviorSpec> } = {}
  ) {
    this.config = config
    this.rng = options.rng ?? createDefaultRng()
    this.specs = options.specs
  }

  // ---------------------------------------------------------------- 装配

  setConnection(sink: BehaviorSink | null): void {
    if (sink === null) {
      this.sink = null
      return
    }
    if (this.connectionAlive()) {
      logInfo('行为引擎：已有存活连接，忽略后到连接（先到者得，避免设置/向导窗抢走行为通道）')
      return
    }
    this.sink = sink
    logInfo('行为引擎已绑定连接')
  }

  private connectionAlive(): boolean {
    return this.sink !== null && !this.sink.isClosed()
  }

  private clearConnection(): void {
    if (this.sink !== null) logInfo('行为引擎：连接断开，清理连接状态')
    this.sink = null
  }

  // ---------------------------------------------------------------- 生命周期

  start(): void {
    if (this.task !== null) return
    if (!this.config.enabled) {
      logInfo('自主行为引擎未启用（config [behavior].enabled=false）')
      return
    }
    this.running = true
    this.task = this.runLoop()
    logInfo(
      `行为引擎启动：空闲间隔 ${this.config.idle_min_seconds.toFixed(0)}–${this.config.idle_max_seconds.toFixed(0)}s，` +
        `免打扰=${this.config.quiet_hours.length > 0 ? JSON.stringify(this.config.quiet_hours) : '无'}`
    )
  }

  async stop(): Promise<void> {
    this.running = false
    this.wakeDelay?.()
    this.cancelDelay?.(true)
    const task = this.task
    this.task = null
    if (task) await task.catch(() => undefined)
    if (this.pending) {
      const pending = this.pending
      this.pending = null
      pending.resolve(null)
    }
  }

  async updateConfig(config: BehaviorConfigData): Promise<void> {
    this.config = config
    if (!config.enabled) {
      await this.stop()
      logInfo('行为引擎配置更新：已停用')
      return
    }
    if (this.task === null) {
      this.start()
      return
    }
    logInfo(
      `行为引擎配置更新生效：空闲间隔 ${config.idle_min_seconds.toFixed(0)}–${config.idle_max_seconds.toFixed(0)}s，` +
        `免打扰=${config.quiet_hours.length > 0 ? JSON.stringify(config.quiet_hours) : '无'}`
    )
  }

  // ---------------------------------------------------------------- 外部事件入口

  updateEnv(data: Record<string, unknown>): void {
    const prevIdle = this.env.systemIdleSeconds
    const idleRaw = data.system_idle_seconds
    this.env.systemIdleSeconds =
      typeof idleRaw === 'number' && Number.isFinite(idleRaw) ? idleRaw : null
    this.env.petState = typeof data.pet_state === 'string' ? data.pet_state : null
    this.env.workArea =
      data.work_area && typeof data.work_area === 'object' && !Array.isArray(data.work_area)
        ? (data.work_area as Record<string, unknown>)
        : null
    this.env.windowPos =
      data.window_pos && typeof data.window_pos === 'object' && !Array.isArray(data.window_pos)
        ? (data.window_pos as Record<string, unknown>)
        : null
    this.env.windowSize =
      data.window_size && typeof data.window_size === 'object' && !Array.isArray(data.window_size)
        ? (data.window_size as Record<string, unknown>)
        : null
    const curIdle = this.env.systemIdleSeconds
    if (
      prevIdle !== null &&
      curIdle !== null &&
      rules.userReturned(prevIdle, curIdle)
    ) {
      this.onUserReturned(prevIdle, curIdle)
    }
  }

  private onUserReturned(prevIdle: number, curIdle: number): void {
    this.wakeTs = Date.now()
    this.mood.onUserReturned()
    logInfo(
      `检测到用户回来（idle ${prevIdle.toFixed(0)}s → ${curIdle.toFixed(0)}s）：mood 回升、下一轮偏活跃`
    )
    if (this.connectionAlive()) void this.pushWake()
  }

  private async pushWake(): Promise<void> {
    const sink = this.sink
    if (!sink || sink.isClosed()) return
    const waiting = this.waitingSpec
    if (waiting && (waiting.name === 'nap' || waiting.name === 'sleep')) {
      await sink.sendEvent('state', { state: 'idle' })
      logInfo(`用户回来：唤醒睡眠（${waiting.name} 进行中，推 state:idle）`)
    }
    await sink.sendEvent('emotion', {
      message_id: '',
      emotion: LIGHT_GREETING_EMOTION,
      intensity: 0.9
    })
  }

  onBehaviorDone(behaviorId: string, interrupted: boolean): void {
    const pending = this.pending
    if (!pending || pending.id !== behaviorId) {
      logInfo(
        `收到未知/迟到的 behavior_done id=${behaviorId}（当前等待 ${pending?.id ?? 'null'}），已忽略`
      )
      return
    }
    pending.resolve(interrupted)
  }

  notePetEvent(kind: string): { mood: number; energy: number } | null {
    if (kind === 'tap_head') {
      this.mood.onPetTapped()
      const snapshot = this.mood.snapshot()
      logInfo(`被摸头：mood=${snapshot.mood.toFixed(2)} energy=${snapshot.energy.toFixed(2)}`)
      return snapshot
    }
    return null
  }

  noteConversation(): void {
    this.mood.onConversation()
  }

  moodSnapshot(): { mood: number; energy: number } {
    return this.mood.snapshot()
  }

  // ---------------------------------------------------------------- 主循环

  private async runLoop(): Promise<void> {
    logInfo('行为引擎主循环进入')
    try {
      while (this.running) {
        const delaySeconds = this.rng.uniform(
          this.config.idle_min_seconds,
          this.config.idle_max_seconds
        )
        await this.delay(Math.max(0, delaySeconds * 1000))
        if (!this.running) break
        this.mood.applyIdleDecay()
        const reason = this.skipReason()
        if (reason !== null) {
          console.debug(`[local-server] 跳过本轮行为：${reason}`)
          continue
        }
        const spec = chooseBehavior(this.context(), this.rng, this.specs)
        if (!spec) continue
        await this.runBehavior(spec)
      }
    } finally {
      logInfo('行为引擎主循环退出')
    }
  }

  private skipReason(): string | null {
    if (this.config.enabled === false) return '自主行为已禁用'
    if (!this.connectionAlive()) {
      this.clearConnection()
      return '无活跃连接'
    }
    const now = new Date()
    if (rules.inQuietHours(now, this.config.quiet_hours)) {
      return `免打扰时段（${JSON.stringify(this.config.quiet_hours)}）`
    }
    if (rules.isEngaged(this.env.petState)) {
      return `用户交互中（pet_state=${this.env.petState}）`
    }
    if (this.env.petState === 'sleeping') return '睡眠中（不主动抢占）'
    return null
  }

  private context() {
    const wakeBoost =
      this.wakeTs > 0 && Date.now() / 1000 - this.wakeTs / 1000 < WAKE_BOOST_WINDOW_SECONDS
    return {
      now: new Date(),
      mood: this.mood.mood,
      energy: this.mood.energy,
      systemIdleSeconds: this.env.systemIdleSeconds,
      petState: this.env.petState,
      workArea: this.env.workArea,
      windowPos: this.env.windowPos,
      windowSize: this.env.windowSize,
      userJustReturned: wakeBoost
    }
  }

  private async runBehavior(spec: BehaviorSpec): Promise<void> {
    const sink = this.sink
    if (!sink || sink.isClosed()) {
      this.clearConnection()
      return
    }
    const ctx = this.context()
    const behaviorId = `b_${randomUUID().replace(/-/g, '').slice(0, 8)}`
    const params = buildParams(spec, ctx, this.rng)
    this.waitingSpec = spec
    let interrupted: boolean | null = null
    try {
      const delivered = await sink.sendEvent('behavior', {
        id: behaviorId,
        name: spec.name,
        params
      })
      if (!delivered) {
        console.warn(`[local-server] 行为 ${behaviorId} 下发失败（连接已关闭），本轮放弃`)
        return
      }
      logInfo(
        `下发行为 ${behaviorId} ${spec.name} params=${JSON.stringify(params)}` +
          `（mood=${ctx.mood.toFixed(2)} energy=${ctx.energy.toFixed(2)}）`
      )
      interrupted = await this.waitDone(
        behaviorId,
        maxDurationSeconds(spec) + DONE_TIMEOUT_BUFFER_SECONDS
      )
    } finally {
      this.waitingSpec = null
    }
    if (interrupted === null) {
      console.warn(
        `[local-server] 行为 ${behaviorId}（${spec.name}）等待完成后未收到回报（超时/断线），按兜底继续`
      )
    } else {
      logInfo(`行为 ${behaviorId}（${spec.name}）结束：interrupted=${interrupted}`)
    }
    this.settleEnergy(spec, interrupted)
    await this.delay(spec.cooldownSeconds * 1000)
  }

  private waitDone(behaviorId: string, timeoutSeconds: number): Promise<boolean | null> {
    return new Promise<boolean | null>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      let poll: NodeJS.Timeout | undefined
      const finish = (value: boolean | null): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (poll) clearInterval(poll)
        if (this.pending?.id === behaviorId) this.pending = null
        this.cancelDelay = null
        resolve(value)
      }
      this.pending = { id: behaviorId, resolve: finish }
      this.cancelDelay = (early) => {
        if (early) finish(null)
      }
      timer = setTimeout(() => finish(null), timeoutSeconds * 1000)
      poll = setInterval(() => {
        if (!this.connectionAlive()) {
          this.clearConnection()
          logInfo(`行为 ${behaviorId} 等待中止：连接已断开`)
          finish(null)
        }
      }, CONNECTION_POLL_SECONDS * 1000)
    })
  }

  private settleEnergy(spec: BehaviorSpec, interrupted: boolean | null): void {
    let delta = spec.energyDelta
    if (delta > 0 && interrupted !== false) delta *= 0.5
    this.mood.applyEnergyDelta(delta)
    const snapshot = this.mood.snapshot()
    logInfo(
      `行为 ${spec.name} 记账 energy ${delta >= 0 ? '+' : ''}${delta.toFixed(3)}` +
        `（原始 ${spec.energyDelta >= 0 ? '+' : ''}${spec.energyDelta.toFixed(3)}）` +
        `→ mood=${snapshot.mood.toFixed(2)} energy=${snapshot.energy.toFixed(2)}`
    )
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0 || !this.running) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (this.wakeDelay === finish) this.wakeDelay = null
        resolve()
      }
      const timer = setTimeout(finish, ms)
      this.wakeDelay = finish
    })
  }
}

export { BEHAVIORS }
