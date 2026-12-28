/**
 * 最大化窗口开始拖动时的缩小规则（2026-12-28）：拖动意味着要移动位置，
 * 窗口先退出最大化并缩小到便于移动的尺寸——以最大化前矩形为基准，
 * 超过当前工作区 75% 宽/高时等比缩到 75% 以内，否则沿用原尺寸；不小于最小尺寸。
 */
import type { Rect } from '../window'

export const WORK_DRAG_SHRINK_RATIO = 0.75
export const WORK_DRAG_MIN_WIDTH = 560
export const WORK_DRAG_MIN_HEIGHT = 520

export function shrinkWorkRectForDrag(rect: Rect, workArea: Rect): Rect {
  const maxWidth = Math.max(
    WORK_DRAG_MIN_WIDTH,
    Math.floor(workArea.width * WORK_DRAG_SHRINK_RATIO)
  )
  const maxHeight = Math.max(
    WORK_DRAG_MIN_HEIGHT,
    Math.floor(workArea.height * WORK_DRAG_SHRINK_RATIO)
  )
  if (rect.width <= maxWidth && rect.height <= maxHeight) return { ...rect }
  const scale = Math.min(maxWidth / rect.width, maxHeight / rect.height)
  return {
    x: rect.x,
    y: rect.y,
    width: Math.min(maxWidth, Math.max(WORK_DRAG_MIN_WIDTH, Math.round(rect.width * scale))),
    height: Math.min(maxHeight, Math.max(WORK_DRAG_MIN_HEIGHT, Math.round(rect.height * scale)))
  }
}
