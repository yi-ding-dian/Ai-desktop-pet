/**
 * 语音出站编排（对齐 Python 端 application/voice.py）：
 * - VoiceOut：连接级（跨轮）——持有 TTS provider 工厂与连续失败降级状态；
 * - ReplyVoice：一轮回复级——句子队列串行合成，按序推送二进制音频帧。
 */
import { makeAudioHeader, packAudioFrame } from '../../protocol'
import { TtsError, type TTSProvider } from './tts'

export const SYNTH_TIMEOUT_MS = 10_000
export const FAIL_THRESHOLD = 3
const LOG_EXCERPT = 16

export interface VoiceSink {
  error(code: string, message: string): Promise<void>
  sendBinary(frame: Buffer): Promise<void>
}

function excerpt(text: string, limit = LOG_EXCERPT): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

function makeAbortError(): Error {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

export class VoiceOut {
  private readonly providerFactory: () => TTSProvider
  private readonly synthTimeoutMs: number
  private readonly failThreshold: number
  private readonly enabled?: () => boolean
  private failStreak = 0
  private disabledState = false

  constructor(options: {
    providerFactory: () => TTSProvider
    synthTimeoutMs?: number
    failThreshold?: number
    enabled?: () => boolean
  }) {
    this.providerFactory = options.providerFactory
    this.synthTimeoutMs = options.synthTimeoutMs ?? SYNTH_TIMEOUT_MS
    this.failThreshold = options.failThreshold ?? FAIL_THRESHOLD
    this.enabled = options.enabled
  }

  get available(): boolean {
    if (this.disabledState) return false
    return this.enabled ? this.enabled() : true
  }

  get disabled(): boolean {
    return this.disabledState
  }

  openReply(sink: VoiceSink, messageId: string): ReplyVoice {
    return new ReplyVoice(this, sink, messageId)
  }

  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw makeAbortError()
    let provider: TTSProvider
    try {
      provider = this.providerFactory()
    } catch (err) {
      throw new TtsError('TTS_NETWORK', `TTS 装配失败：${(err as Error).message}`)
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new TtsError(
              'TTS_TIMEOUT',
              `TTS 合成超时（>${Math.round(this.synthTimeoutMs / 1000)}s）`
            )
          )
        }, this.synthTimeoutMs)
      })
      return await Promise.race([provider.synthesize(text, signal), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  reportSuccess(): void {
    this.failStreak = 0
  }

  reportFailure(text: string, exc: unknown): boolean {
    this.failStreak += 1
    const name = (exc as Error)?.name || (exc as { constructor?: { name?: string } })?.constructor?.name || 'Error'
    console.warn(
      `[local-server] TTS 合成失败（连续第 ${this.failStreak} 次，${name}）：text=${JSON.stringify(excerpt(text))}`
    )
    if (this.failStreak >= this.failThreshold && !this.disabledState) {
      this.disabledState = true
      console.error(
        `[local-server] TTS 连续失败 ${this.failStreak} 次，本次连接内停用语音（对话不受影响）`
      )
      return true
    }
    return false
  }
}

export class ReplyVoice {
  private readonly out: VoiceOut
  private readonly sink: VoiceSink
  private readonly messageId: string
  private queue: Array<{ seq: number; text: string }> = []
  private worker: Promise<void> | null = null
  private wake: (() => void) | null = null
  private finalSeq = -1
  private closed = false
  private cancelled = false

  constructor(out: VoiceOut, sink: VoiceSink, messageId: string) {
    this.out = out
    this.sink = sink
    this.messageId = messageId
  }

  get enabled(): boolean {
    return this.out.available
  }

  push(seq: number, text: string): void {
    if (this.closed || !this.enabled) return
    this.queue.push({ seq, text })
    if (!this.worker) {
      // 延后一个微任务启动 worker：让流水线同拍的 markFinal 先生效（对齐 Python asyncio.create_task 的调度时机）
      this.worker = Promise.resolve().then(() => this.run())
    }
    this.wake?.()
  }

  markFinal(seq: number): void {
    this.finalSeq = seq
  }

  async finish(): Promise<void> {
    this.closed = true
    this.wake?.()
    const worker = this.worker
    if (!worker) return
    await worker
    this.worker = null
  }

  async cancel(): Promise<void> {
    this.closed = true
    this.cancelled = true
    this.queue = []
    this.wake?.()
    const worker = this.worker
    this.worker = null
    if (worker) {
      // 不等待在途合成（最多超时时间）；后台任务在合成返回后会因 cancelled 丢弃结果
      void worker.catch(() => undefined)
    }
  }

  private async run(): Promise<void> {
    while (true) {
      if (this.cancelled) break
      const item = this.queue.shift()
      if (!item) {
        if (this.closed) break
        await new Promise<void>((resolve) => {
          this.wake = resolve
        })
        this.wake = null
        if (this.cancelled) break
        continue
      }
      try {
        await this.synthesizeAndSend(item.seq, item.text)
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') break
        console.error(`[local-server] TTS 任务内部异常（已跳过该句）：${(err as Error)?.message}`)
      }
    }
  }

  private async synthesizeAndSend(seq: number, text: string): Promise<void> {
    if (!this.out.available) return
    let audio: Buffer
    try {
      audio = await this.out.synthesize(text)
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || this.cancelled) return
      const justDisabled = this.out.reportFailure(text, err)
      if (justDisabled) {
        await this.sink.error(
          'TTS_FAILED',
          '语音合成连续失败，本次会话已暂停语音播报（对话不受影响）'
        )
      }
      return
    }
    if (this.cancelled) return
    this.out.reportSuccess()
    // 发送前再判定 final：让流水线在 flush 后同拍调用的 markFinal 生效（对齐 Python 语义）
    const final = seq === this.finalSeq
    const frame = packAudioFrame(makeAudioHeader(this.messageId, seq, final), audio)
    await this.sink.sendBinary(frame)
  }
}
