/**
 * 对话模式费用估算与模型上下文窗口（对齐 Python 端 chat_pipeline/pricing.py）。
 * 高峰 = UTC 周一至周五 01:00–04:00、06:00–10:00；其余时段与周末按高峰价 50%。
 */

export interface TokenPrice {
  input: number
  cache_read: number
  output: number
}

const FLASH: TokenPrice = { input: 2.0, cache_read: 0.04, output: 8.0 }
const PRO: TokenPrice = { input: 9.0, cache_read: 0.3, output: 27.0 }

const MODEL_PRICES: Record<string, TokenPrice> = {
  'deepseek-flash': FLASH,
  'deepseek-v4-flash': FLASH,
  'deepseek-v4-flash-vision-exp': FLASH,
  'deepseek-chat': FLASH,
  'deepseek-reasoner': FLASH,
  'deepseek-v4-pro': PRO
}

const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  'deepseek-flash': 1_000_000,
  'deepseek-v4-pro': 1_000_000
}

export function priceForModel(modelId: string): TokenPrice | null {
  return MODEL_PRICES[(modelId || '').trim().toLowerCase()] ?? null
}

export function contextWindowForModel(modelId: string): number {
  return MODEL_CONTEXT_WINDOWS[(modelId || '').trim().toLowerCase()] ?? 0
}

export function isPeakTime(at: Date = new Date()): boolean {
  const day = at.getUTCDay()
  if (day === 0 || day === 6) return false
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes()
  return (minutes >= 60 && minutes < 240) || (minutes >= 360 && minutes < 600)
}

export function estimateCost(
  price: TokenPrice,
  options: { input: number; cache_read: number; output: number; at?: Date }
): number {
  const factor = (isPeakTime(options.at ?? new Date()) ? 1.0 : 0.5) / 1_000_000
  return (
    (Math.max(0, options.input) * price.input +
      Math.max(0, options.cache_read) * price.cache_read +
      Math.max(0, options.output) * price.output) *
    factor
  )
}
