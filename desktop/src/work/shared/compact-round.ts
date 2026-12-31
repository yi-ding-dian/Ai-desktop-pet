/**
 * 压缩分段轮次（2026-12-30）：
 * 同一任务按压缩切段，每段轮次各自从第 1 轮起。
 *  - 段 1：第 1 轮 = 首轮任务原话（占 1），之后每个追问 +1；
 *  - 段≥2（压缩切出的新段）：没有首轮任务，第 1 个追问就是第 1 轮。
 */
export function roundBaseOf(state: { segmentIndex?: number } | null | undefined): number {
  return state && typeof state.segmentIndex === 'number' && state.segmentIndex > 1 ? 0 : 1
}
