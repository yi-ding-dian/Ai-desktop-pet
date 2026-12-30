/**
 * 手动压缩上下文的渲染层小工具（2026-12-30）：
 * - 阈值与主进程 electron/agent/core/compact.ts 同口径：max(20k, 模型窗口 × 5%)；
 * - 记住上次选择的压缩方式与保留轮数（localStorage）。
 */
import type { AgentCompactMode } from '../../../electron/ipc/channels'
import { formatTokens } from '../shared/format-value'

export const COMPACT_MIN_CONTEXT_TOKENS = 20_000
export const COMPACT_MIN_CONTEXT_RATIO = 0.05
/** 可选的保留最近原文轮数（默认 2；0 = 全部进摘要，不保留原文） */
export const COMPACT_KEEP_TURN_OPTIONS = [0, 1, 2, 3, 5] as const
export const COMPACT_KEEP_TURNS_DEFAULT = 2

export interface CompactPrefs {
  mode: AgentCompactMode
  keepTurns: number
}

const PREFS_KEY = 'pet.work.compact-prefs'

/** 手动压缩最小上下文阈值（20k 或窗口的 5%，取大者） */
export function minCompactContextTokens(window?: number): number {
  const byRatio =
    typeof window === 'number' && Number.isFinite(window) && window > 0
      ? Math.ceil(window * COMPACT_MIN_CONTEXT_RATIO)
      : 0
  return Math.max(COMPACT_MIN_CONTEXT_TOKENS, byRatio)
}

/** 上下文太短不让压：返回提示文案；可压返回 null（文案与主进程 compactTooShortReason 一致） */
export function compactTooShortReason(used?: number, window?: number): string | null {
  const min = minCompactContextTokens(window)
  if (typeof used !== 'number' || !Number.isFinite(used) || used <= 0) {
    return `上下文较短（不足 ${formatTokens(min)}），无需压缩`
  }
  if (used < min) {
    return `上下文较短（${formatTokens(used)} < ${formatTokens(min)}），无需压缩`
  }
  return null
}

/** 读取上次选择（压缩方式 + 保留轮数）；缺失/损坏回落默认值 */
export function loadCompactPrefs(): CompactPrefs {
  const fallback: CompactPrefs = { mode: 'structured', keepTurns: COMPACT_KEEP_TURNS_DEFAULT }
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<CompactPrefs>
    const mode: AgentCompactMode =
      parsed.mode === 'brief' || parsed.mode === 'structured' ? parsed.mode : 'structured'
    const keepTurns =
      typeof parsed.keepTurns === 'number' &&
      (COMPACT_KEEP_TURN_OPTIONS as readonly number[]).includes(parsed.keepTurns)
        ? parsed.keepTurns
        : COMPACT_KEEP_TURNS_DEFAULT
    return { mode, keepTurns }
  } catch {
    return fallback
  }
}

export function saveCompactPrefs(prefs: CompactPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* 存储不可用：忽略（不记住选择而已） */
  }
}
