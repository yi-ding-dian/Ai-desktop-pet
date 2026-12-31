/**
 * 出站事件收口（对齐 Python 端 chat_pipeline/emitter.py）：token/情绪推送与一次性提示。
 */
import { EMOTION_VALUES, type Part } from './emotion'
import type { ReplySink } from './types'

export async function sendNotice(
  sink: ReplySink,
  code: string,
  message: string,
  level = 'info'
): Promise<void> {
  if (!sink.notice) return
  try {
    await sink.notice(code, message, level)
  } catch {
    /* 提示是旁路信息，失败忽略 */
  }
}

export async function sendToolStep(
  sink: ReplySink,
  messageId: string,
  step: Record<string, unknown>
): Promise<void> {
  if (!sink.toolStep) return
  try {
    await sink.toolStep(messageId, step)
  } catch {
    /* 步骤是旁路信息，失败忽略 */
  }
}

export async function emitParts(
  sink: ReplySink,
  messageId: string,
  parts: Part[],
  cleanParts: string[],
  onCleanText?: (text: string) => Promise<void>
): Promise<string | null> {
  let lastEmotion: string | null = null
  for (const part of parts) {
    if (part.kind === 'text') {
      cleanParts.push(part.text)
      await sink.token(messageId, part.text)
      if (onCleanText) await onCleanText(part.text)
    } else if (part.kind === 'emotion') {
      if (EMOTION_VALUES.has(part.emotion)) {
        lastEmotion = part.emotion
        await sink.emotion(messageId, part.emotion, 1.0)
      } else {
        console.warn(`[local-server] 忽略 v1 情绪集合外的标签：<emo:${part.emotion}>`)
      }
    }
  }
  return lastEmotion
}
