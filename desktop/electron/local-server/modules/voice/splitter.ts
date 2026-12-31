/**
 * 流式分句器（对齐 Python 端 modules/voice/splitter.py）：
 * 把任意切分的流式文本累积为完整句子（强/弱边界、收尾符吸收、小数点保护）。
 */

const STRONG = new Set([...'。！？；…', ...'.!?;', '\n'])
const WEAK = new Set([...'，,、：:'])
const CLOSING = new Set([...'"\'”’）)]}」』】》〉'])
const ABSORB = new Set([...STRONG, ...CLOSING])

export class SentenceSplitter {
  static readonly MIN_SENTENCE_LEN = 6
  private buf = ''
  private cut: number | null = null

  feed(chunk: string): string[] {
    if (chunk) this.buf += chunk
    return this.drain(false)
  }

  flush(): string[] {
    const out = this.drain(true)
    const rest = this.buf.trim()
    if (rest) out.push(rest)
    this.buf = ''
    this.cut = null
    return out
  }

  private drain(final: boolean): string[] {
    const out: string[] = []
    while (true) {
      if (this.cut === null) {
        const cut = this.firstCut(this.buf)
        if (cut === null) break
        this.cut = cut
      }
      const end = this.absorb(this.cut)
      if (end >= this.buf.length && !final) {
        this.cut = end
        break
      }
      const sentence = this.buf.slice(0, end).trim()
      if (sentence) out.push(sentence)
      this.buf = this.buf.slice(end)
      this.cut = null
    }
    return out
  }

  private firstCut(buf: string): number | null {
    for (let i = 0; i < buf.length; i += 1) {
      const ch = buf[i]
      if (STRONG.has(ch)) {
        if (ch === '.' && i > 0 && /[0-9]/.test(buf[i - 1])) continue
        return i + 1
      }
      if (WEAK.has(ch) && buf.slice(0, i + 1).trim().length >= SentenceSplitter.MIN_SENTENCE_LEN) {
        return i + 1
      }
    }
    return null
  }

  private absorb(pos: number): number {
    let index = pos
    while (index < this.buf.length && ABSORB.has(this.buf[index])) index += 1
    return index
  }
}
