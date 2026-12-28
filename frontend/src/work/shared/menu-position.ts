/**
 * 右键菜单定位与挂载（2026-12-28）。
 *
 * 工作窗正文层（.work-task-layer / .work-files-layer / .work-chat-layer）有内联 CSS zoom
 * （Ctrl+滚轮缩放），zoom 层内 position: fixed 的 left/top 会被再次缩放，菜单会偏离鼠标位置；
 * 且菜单本身也跟着正文放大变小。菜单统一 portal 到 .work-root（zoom 层外、主题变量来自 :root），
 * 再用真实视口坐标测量自身尺寸并夹在窗口可见范围内。
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'

/** 菜单与窗口边的留白（px） */
const MENU_VIEWPORT_MARGIN = 6

export function menuPortalHost(): Element {
  return document.querySelector('.work-root') ?? document.body
}

/** 按菜单实际尺寸把视口坐标夹在窗口范围内（右下角自动贴边而非溢出） */
export function clampMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = MENU_VIEWPORT_MARGIN
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - width - margin)
  const maxTop = Math.max(margin, viewportHeight - height - margin)
  return {
    left: Math.min(Math.max(margin, x), maxLeft),
    top: Math.min(Math.max(margin, y), maxTop)
  }
}

export function useMenuPosition(x: number, y: number): {
  ref: RefObject<HTMLDivElement>
  style: CSSProperties
} {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const adjust = (): void => {
      const el = ref.current
      if (!el) return
      const next = clampMenuPosition(
        x,
        y,
        el.offsetWidth,
        el.offsetHeight,
        window.innerWidth,
        window.innerHeight
      )
      setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next))
    }
    adjust()
    window.addEventListener('resize', adjust)
    return () => window.removeEventListener('resize', adjust)
  }, [x, y])

  return { ref, style: pos }
}
