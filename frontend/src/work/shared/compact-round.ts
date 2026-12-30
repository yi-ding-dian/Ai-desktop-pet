/**
 * 压缩分界轮次工具（2026-12-30）：
 * 最近一次压缩前的最后一轮记在任务 state.compactBoundaryRound（用户可见轮次 1 起）；
 * ≤ 该值的轮次标为「压缩前轮次」，之后的新轮次像新一段对话。
 */
export function isBeforeCompactRound(
  round: number | undefined,
  boundaryRound: number | undefined
): boolean {
  return (
    typeof round === 'number' &&
    typeof boundaryRound === 'number' &&
    boundaryRound > 0 &&
    round <= boundaryRound
  )
}

/** 轮次文字前缀：「压缩前 · 」或空串 */
export function compactRoundPrefix(
  round: number | undefined,
  boundaryRound: number | undefined
): string {
  return isBeforeCompactRound(round, boundaryRound) ? '压缩前 · ' : ''
}
