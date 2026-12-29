/**
 * 轮次输入提示（2026-12-29）：标签显示「第 N 轮 · 16 字摘要」，悬浮显示该轮完整用户输入。
 *
 * 也支持「已处理批次」：传 entries（批次内的多轮）时浮层逐段显示每轮的完整输入。
 *
 * 浮层 portal 到 .work-root（绕开正文层 CSS zoom 对 fixed 的二次缩放），
 * 用触发元素的视口坐标定位并夹在窗口内；浮层可滚动显示长输入，鼠标移入浮层保持显示。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { clampMenuPosition, menuPortalHost } from './menu-position'

/** 浮层宽度与窗口留白 */
const TIP_WIDTH = 360
const TIP_OFFSET = 6
const TIP_MAX_HEIGHT = 300

function clockTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export interface RoundInputEntry {
  round: number
  input: string
  startedAt?: number
}

export interface RoundInputTipProps {
  /** 单轮模式：轮次号 */
  round?: number
  /** 单轮模式：该轮用户完整输入 */
  input?: string
  /** 单轮模式：该轮开始时间（ms；显示在浮层标题） */
  startedAt?: number
  /** 批次模式：多轮（按轮次顺序）逐段显示 */
  entries?: RoundInputEntry[]
  /** 触发元素内容（缺省仅显示信息用；正常由调用方传标签） */
  children?: ReactNode
  className?: string
  style?: CSSProperties
  /** 浮层额外提示（如附件名） */
  extra?: string
}

export default function RoundInputTip({
  round,
  input,
  startedAt,
  entries,
  children,
  className,
  style,
  extra
}: RoundInputTipProps): ReactElement {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ left: 0, top: 0, placement: 'below' as 'below' | 'above' })
  const closeTimerRef = useRef(0)

  const clearCloseTimer = useCallback((): void => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = 0
    }
  }, [])

  const show = useCallback((): void => {
    clearCloseTimer()
    setOpen(true)
  }, [clearCloseTimer])

  const hideSoon = useCallback((): void => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 160)
  }, [clearCloseTimer])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current
    const tip = tipRef.current
    if (!anchor || !tip) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(TIP_WIDTH, Math.max(240, window.innerWidth - 16))
    const height = Math.min(tip.offsetHeight, TIP_MAX_HEIGHT)
    const below = rect.bottom + TIP_OFFSET
    const placeAbove = below + height > window.innerHeight - 6 && rect.top - TIP_OFFSET - height >= 6
    const x = rect.left
    const y = placeAbove ? rect.top - TIP_OFFSET - height : below
    const clamped = clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight)
    setPos({
      left: clamped.left,
      top: clamped.top,
      placement: placeAbove ? 'above' : 'below'
    })
  }, [open, input, round, entries])

  const time = clockTime(startedAt)
  const host = menuPortalHost()
  const tip = open
    ? createPortal(
        <div
          ref={tipRef}
          className="work-round-tip"
          role="tooltip"
          style={{
            left: pos.left,
            top: pos.top,
            width: Math.min(TIP_WIDTH, Math.max(240, window.innerWidth - 16))
          }}
          onMouseEnter={show}
          onMouseLeave={hideSoon}
        >
          {entries && entries.length > 0 ? (
            entries.map((entry) => {
              const entryTime = clockTime(entry.startedAt)
              return (
                <div className="work-round-tip-entry" key={entry.round}>
                  <div className="work-round-tip-head">
                    第 {entry.round} 轮
                    {entryTime ? <span className="work-round-tip-time"> · {entryTime}</span> : null}
                  </div>
                  <div className="work-round-tip-input pui-scroll">
                    {entry.input || '（没有文字输入）'}
                  </div>
                </div>
              )
            })
          ) : (
            <>
              <div className="work-round-tip-head">
                第 {round ?? ''} 轮
                {time ? <span className="work-round-tip-time"> · {time}</span> : null}
              </div>
              <div className="work-round-tip-input pui-scroll">{input || '（没有文字输入）'}</div>
            </>
          )}
          {extra ? <div className="work-round-tip-extra">{extra}</div> : null}
        </div>,
        host
      )
    : null

  return (
    <>
      <span
        ref={anchorRef}
        className={className}
        style={style}
        onMouseEnter={show}
        onMouseLeave={hideSoon}
        onFocus={show}
        onBlur={hideSoon}
      >
        {children}
      </span>
      {tip}
    </>
  )
}
