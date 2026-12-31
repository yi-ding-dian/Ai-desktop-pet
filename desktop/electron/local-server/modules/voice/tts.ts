/**
 * Edge TTS 实现（对齐 Python 端 modules/voice/tts/edge.py）：
 * 免费零配置在线合成，输出 audio-24khz-48kbitrate-mono-mp3（与协议头 sample_rate 一致）。
 * 非官方接口，失败统一翻译成业务化 TtsError，上层只做降级处理。
 */
import { Communicate } from 'edge-tts-universal'

export const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural'

export class TtsError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface TTSProvider {
  synthesize(text: string, signal?: AbortSignal): Promise<Buffer>
}

export interface EdgeTTSOptions {
  voice?: string
  rate?: string
  volume?: string
  pitch?: string
  connectionTimeoutMs?: number
}

function isAborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted)
}

export class EdgeTTSProvider implements TTSProvider {
  private readonly voice: string
  private readonly rate: string
  private readonly volume: string
  private readonly pitch: string
  private readonly connectionTimeoutMs: number

  constructor(options: EdgeTTSOptions = {}) {
    this.voice = options.voice || DEFAULT_VOICE
    this.rate = options.rate ?? '+0%'
    this.volume = options.volume ?? '+0%'
    this.pitch = options.pitch ?? '+0Hz'
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 10_000
  }

  async synthesize(text: string, signal?: AbortSignal): Promise<Buffer> {
    const parts: Buffer[] = []
    try {
      const communicate = new Communicate(text, {
        voice: this.voice,
        rate: this.rate,
        volume: this.volume,
        pitch: this.pitch,
        connectionTimeout: this.connectionTimeoutMs
      })
      for await (const chunk of communicate.stream()) {
        if (isAborted(signal)) {
          const err = new Error('aborted')
          err.name = 'AbortError'
          throw err
        }
        if (chunk.type === 'audio' && chunk.data) {
          parts.push(Buffer.from(chunk.data))
        }
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err
      const name = (err as Error)?.name || 'Error'
      throw new TtsError('TTS_NETWORK', `Edge TTS 合成失败（${name}），请检查网络后重试`)
    }
    if (parts.length === 0) {
      throw new TtsError('TTS_EMPTY', 'Edge TTS 返回空音频')
    }
    return Buffer.concat(parts)
  }
}

export function createTtsProvider(provider: string, voice?: string): TTSProvider {
  if (provider === 'edge') {
    return new EdgeTTSProvider({ voice: voice || DEFAULT_VOICE })
  }
  throw new Error(`未知的 TTS provider：${JSON.stringify(provider)}（可选：edge）`)
}
