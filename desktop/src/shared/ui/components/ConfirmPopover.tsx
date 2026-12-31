/**
 * 主题化确认浮层（2026-12-27）：替代 window.confirm 的轻量确认框。
 *
 * - 在触发元素 / 点击坐标旁边弹出（不居中、不带遮罩），空间不够自动上翻/夹回视口，带小尖角指向锚点；
 * - 样式全走主题变量（.pui-confirm-*，见 shared/ui/styles/modal.css），深浅主题自动适配；
 * - Esc / 点外部 → 取消；默认焦点在「取消」（防误点），Tab 在弹层内循环，关闭后还原焦点；
 * - 两种用法：
 *   1) 命令式 `await showConfirm({ anchor: event.currentTarget, title, message, detail, danger })`
 *      —— 自动在 body 挂宿主节点渲染，无需 Provider，任何窗口都能用；
 *   2) 声明式 `<ConfirmPopover open anchor … onConfirm onCancel />`。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { cx } from '../classnames'
import { useEscapeStack } from '../hooks/useEscapeStack'
import { useFocusTrap } from '../hooks/useFocusTrap'

export interface ConfirmAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface ConfirmAnchorPoint {
  x: number
  y: number
}

/** 锚点：触发元素（实时取 rect）、DOMRect、或鼠标点击坐标 */
export type ConfirmAnchor =
  | Element
  | ConfirmAnchorRect
  | DOMRect
  | ConfirmAnchorPoint
  | null
  | undefined

function snapshotAnchor(anchor: ConfirmAnchor): ConfirmAnchorRect | ConfirmAnchorPoint | null {
  if (!anchor) return null
  if (typeof Element !== 'undefined' && anchor instanceof Element) {
    const r = anchor.getBoundingClientRect()
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
  }
  if (typeof (anchor as ConfirmAnchorRect).left === 'number') {
    const r = anchor as ConfirmAnchorRect
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
  }
  const p = anchor as ConfirmAnchorPoint
  if (typeof p.x === 'number' && typeof p.y === 'number') return { x: p.x, y: p.y }
  return null
}

function isPoint(a: ConfirmAnchorRect | ConfirmAnchorPoint): a is ConfirmAnchorPoint {
  return typeof (a as ConfirmAnchorRect).left !== 'number'
}

export interface ConfirmPopoverProps {
  open: boolean
  /** 锚点：元素 / rect / {x,y} 点击坐标；null 时在视口中央兜底 */
  anchor?: ConfirmAnchor
  title: ReactNode
  message?: ReactNode
  /** 明细块（如占用数字、导出格式），使用等宽数字的浅底色小卡片 */
  detail?: ReactNode
  confirmText?: string
  cancelText?: string
  /** 危险操作：确认按钮用危险色，标题带警告标记 */
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

interface Pos {
  left: number
  top: number
  placement: 'top' | 'bottom'
  arrowLeft: number | null
}

const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 8

export function ConfirmPopover({
  open,
  anchor,
  title,
  message,
  detail,
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
  onConfirm,
  onCancel
}: ConfirmPopoverProps): ReactElement | null {
  const popRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const [pos, setPos] = useState<Pos | null>(null)
  const anchorRef = useRef(anchor)
  anchorRef.current = anchor

  useEscapeStack(open, onCancel)
  useFocusTrap(popRef, open, cancelRef)

  const place = useCallback(() => {
    const el = popRef.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    const a = snapshotAnchor(anchorRef.current)
    let left: number
    let top: number
    let placement: Pos['placement'] = 'bottom'
    let anchorX: number | null = null
    if (!a || isPoint(a)) {
      // 点击坐标 / 无锚点兜底：以坐标为中心在下方弹出，放不下上翻
      const px = a ? a.x : vw / 2
      const py = a ? a.y : vh / 2
      left = Math.min(Math.max(px - w / 2, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN))
      top = py + ANCHOR_GAP
      if (top + h > vh - VIEWPORT_MARGIN && py - h - ANCHOR_GAP >= VIEWPORT_MARGIN) {
        top = py - h - ANCHOR_GAP
        placement = 'top'
      } else if (top + h > vh - VIEWPORT_MARGIN) {
        top = Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN)
      }
      anchorX = px - left
    } else {
      // 元素锚点：默认与元素左缘对齐在下方，右边放不下改右对齐；下方放不下上翻
      left = a.left
      if (left + w > vw - VIEWPORT_MARGIN) left = a.right - w
      left = Math.min(Math.max(left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN))
      top = a.bottom + ANCHOR_GAP
      if (top + h > vh - VIEWPORT_MARGIN && a.top - h - ANCHOR_GAP >= VIEWPORT_MARGIN) {
        top = a.top - h - ANCHOR_GAP
        placement = 'top'
      } else if (top + h > vh - VIEWPORT_MARGIN) {
        top = Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN)
      }
      anchorX = a.left + a.width / 2 - left
    }
    const arrowLeft =
      anchorX !== null && anchorX >= 14 && anchorX <= w - 14 ? Math.round(anchorX) : null
    setPos({ left: Math.round(left), top: Math.round(top), placement, arrowLeft })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    place()
    const onViewportChange = (): void => place()
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [open, anchor, place, title, message, detail])

  // 点外部 = 取消（捕获阶段；点在弹层内除外）
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const root = popRef.current
      if (root && root.contains(event.target as Node)) return
      onCancel()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open, onCancel])

  if (!open) return null

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-modal="false"
      aria-label={typeof title === 'string' ? title : undefined}
      className={cx(
        'pui-confirm',
        danger && 'pui-confirm-danger',
        `pui-confirm-placement-${pos?.placement ?? 'bottom'}`
      )}
      style={{
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        visibility: pos ? 'visible' : 'hidden'
      }}
    >
      {pos?.arrowLeft !== null && pos?.arrowLeft !== undefined ? (
        <span className="pui-confirm-arrow" style={{ left: pos.arrowLeft - 4 }} aria-hidden="true" />
      ) : null}
      <div className="pui-confirm-head">
        {danger ? (
          <span className="pui-confirm-icon" aria-hidden="true">
            ⚠
          </span>
        ) : null}
        <span className="pui-confirm-title">{title}</span>
      </div>
      {message ? <div className="pui-confirm-msg">{message}</div> : null}
      {detail ? <div className="pui-confirm-detail">{detail}</div> : null}
      <div className="pui-confirm-actions">
        <button
          ref={cancelRef}
          type="button"
          className="pui-confirm-btn"
          onClick={onCancel}
        >
          {cancelText}
        </button>
        <button
          type="button"
          className={cx('pui-confirm-btn', danger ? 'pui-confirm-btn-danger' : 'pui-confirm-btn-primary')}
          onClick={onConfirm}
        >
          {confirmText}
        </button>
      </div>
    </div>,
    document.body
  )
}

export type ShowConfirmOptions = Omit<ConfirmPopoverProps, 'open' | 'onConfirm' | 'onCancel'>

let activeCancel: (() => void) | null = null

/**
 * 命令式确认：在锚点旁弹出主题化确认浮层，返回用户是否确认。
 * 同时只存在一个确认浮层；新的调用会先取消上一个（resolve false）。
 */
export function showConfirm(options: ShowConfirmOptions): Promise<boolean> {
  activeCancel?.()
  // 立即快照锚点几何：右键菜单/按钮可能在浮层渲染前就卸载或移位
  const anchorSnapshot = snapshotAnchor(options.anchor)
  return new Promise<boolean>((resolve) => {
    const container = document.createElement('div')
    container.className = 'pui-confirm-host'
    document.body.appendChild(container)
    const root = createRoot(container)
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      if (activeCancel === cancel) activeCancel = null
      root.unmount()
      container.remove()
      resolve(value)
    }
    const cancel = (): void => finish(false)
    activeCancel = cancel
    root.render(
      <ConfirmPopover
        {...options}
        anchor={anchorSnapshot}
        open
        onConfirm={() => finish(true)}
        onCancel={cancel}
      />
    )
  })
}
