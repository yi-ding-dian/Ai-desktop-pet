/**
 * 流式情绪标签解析器（对齐 Python 端 modules/chat/emotion.py）：
 * 剥离流式输出中的 <emo:xxx> 标签（含跨片段与宽容 HTML 变体），按出现顺序返回文本/情绪片段。
 */

export const EMOTION_VALUES = new Set([
  'neutral',
  'happy',
  'sad',
  'angry',
  'surprised',
  'shy',
  'thinking',
  'sleepy'
])

const EMO_OPEN = '<emo:'
const EMO_TAG_RE = /^<emo:([a-z_]+)>/
const EMO_TAIL_RE = /^[a-z_]*$/
const EMO_LOOSE_RE = /^<\/?emo\s*\/?>/i
const LOOSE_TAILS = ['/emo>', '/emo/>', '/emo >', '/emo />', 'emo>', 'emo/>', 'emo >', 'emo />']

export interface TextPart {
  kind: 'text'
  text: string
}

export interface EmotionPart {
  kind: 'emotion'
  emotion: string
}

export type Part = TextPart | EmotionPart

export function textPart(text: string): TextPart {
  return { kind: 'text', text }
}

export function emotionPart(emotion: string): EmotionPart {
  return { kind: 'emotion', emotion }
}

function isPossibleTagPrefix(s: string): boolean {
  if (s.length <= EMO_OPEN.length) {
    if (EMO_OPEN.startsWith(s)) return true
  } else {
    const tail = s.slice(EMO_OPEN.length)
    if (!tail.includes('>') && EMO_TAIL_RE.test(tail)) return true
  }
  const t = s.slice(1).toLowerCase().trimEnd()
  if (!t) return true
  return LOOSE_TAILS.some((tail) => tail.startsWith(t))
}

export class EmotionTagParser {
  private buf = ''

  feed(chunk: string): Part[] {
    if (chunk) this.buf += chunk
    return this.drain()
  }

  flush(): Part[] {
    const parts = this.drain()
    if (this.buf) {
      parts.push(textPart(this.buf))
      this.buf = ''
    }
    return parts
  }

  private drain(): Part[] {
    const parts: Part[] = []
    while (this.buf.length > 0) {
      const lt = this.buf.indexOf('<')
      if (lt === -1) {
        parts.push(textPart(this.buf))
        this.buf = ''
        break
      }
      if (lt > 0) {
        parts.push(textPart(this.buf.slice(0, lt)))
        this.buf = this.buf.slice(lt)
      }
      const match = EMO_TAG_RE.exec(this.buf)
      if (match) {
        parts.push(emotionPart(match[1]))
        this.buf = this.buf.slice(match[0].length)
        continue
      }
      const loose = EMO_LOOSE_RE.exec(this.buf)
      if (loose) {
        this.buf = this.buf.slice(loose[0].length)
        continue
      }
      if (isPossibleTagPrefix(this.buf)) break
      parts.push(textPart('<'))
      this.buf = this.buf.slice(1)
    }
    return parts
  }
}
