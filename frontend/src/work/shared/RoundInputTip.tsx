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
  /** 该轮附加说明（如「改动 3 个文件」；2026-12-30） */
  note?: string
  /** 属于最近一次压缩之前的轮次（2026-12-30；标题带「压缩前」前缀） */
  beforeCompact?: boolean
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
  /** 浮层顶部小标题（如「本轮次改动来自 2 轮」；2026-12-30） */
  title?: string
  /** 触发元素内容（缺省仅显示信息用；正常由调用方传标签） */
  children?: ReactNode
  className?: string
  style?: CSSProperties
  /** 浮层额外提示（如附件名） */
  extra?: string
  /** 浮层优先方位（2026-12-30）：'below' 默认下方/上方；'right' 优先显示在触发元素右侧（轮次菜单里用，避免挡住下面的菜单项） */
  prefer?: 'below' | 'right'
  /** 点击某个轮次条目（entries 模式；如定位到该轮用户提问；2026-12-30） */
  onEntryClick?: (entry: RoundInputEntry) => void
  /** 单轮模式：该轮属于压缩前轮次（标题带「压缩前」前缀；2026-12-30） */
  beforeCompact?: boolean
  /** entries 为空时的替代提示文本（如「全部进摘要」；2026-12-30） */
  hint?: string
  /** 浮层挂载宿主：work = .work-root（默认，绕开正文缩放）；body = document.body（2026-12-30） */
  portalHost?: 'work' | 'body'
  /** 鼠标移入后延迟多少毫秒才显示（默认 0 = 立即；防快速划过误弹；2026-12-30） */
  openDelayMs?: number
}

export default function RoundInputTip({
  round,
  input,
  startedAt,
  entries,
  title,
  children,
  className,
  style,
  extra,
  prefer = 'below',
  onEntryClick,
  beforeCompact = false,
  hint,
  portalHost = 'work',
  openDelayMs = 0
}: RoundInputTipProps): ReactElement {
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const tipRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ left: 0, top: 0, placement: 'below' as 'below' | 'above' })
  const closeTimerRef = useRef(0)
  const openTimerRef = useRef(0)

  const clearCloseTimer = useCallback((): void => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = 0
    }
  }, [])

  const clearOpenTimer = useCallback((): void => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = 0
    }
  }, [])

  const show = useCallback((): void => {
    clearCloseTimer()
    if (openDelayMs <= 0) {
      clearOpenTimer()
      setOpen(true)
      return
    }
    // 已显示或已在等待延迟：保持（鼠标移入浮层触发 show 时不重新计时）
    if (open || openTimerRef.current) return
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = 0
      setOpen(true)
    }, openDelayMs)
  }, [clearCloseTimer, clearOpenTimer, openDelayMs, open])

  const hideSoon = useCallback((): void => {
    clearOpenTimer()
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 160)
  }, [clearCloseTimer, clearOpenTimer])

  useEffect(
    () => () => {
      clearCloseTimer()
      clearOpenTimer()
    },
    [clearCloseTimer, clearOpenTimer]
  )

  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current
    const tip = tipRef.current
    if (!anchor || !tip) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(TIP_WIDTH, Math.max(240, window.innerWidth - 16))
    const height = Math.min(tip.offsetHeight, TIP_MAX_HEIGHT)
    if (prefer === 'right') {
      const rightX = rect.right + TIP_OFFSET
      if (rightX + width <= window.innerWidth - 6) {
        const clamped = clampMenuPosition(
          rightX,
          rect.top,
          width,
          height,
          window.innerWidth,
          window.innerHeight
        )
        setPos({ left: clamped.left, top: clamped.top, placement: 'below' })
        return
      }
      // 右侧放不下：退回下方/上方定位
    }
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
  }, [open, input, round, entries, title, prefer, hint, beforeCompact])

  const time = clockTime(startedAt)
  const host = portalHost === 'body' ? document.body : menuPortalHost()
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
          {/* 内容区整体可滚：最多露出约 5 轮高度，轮次再多就滚动查看（2026-12-30） */}
          <div className="work-round-tip-body pui-scroll">
            {title ? <div className="work-round-tip-title">{title}</div> : null}
            {entries ? (
              entries.length > 0 ? (
                entries.map((entry) => {
                  const entryTime = clockTime(entry.startedAt)
                  return (
                    <div
                      className={`work-round-tip-entry${onEntryClick ? ' is-clickable' : ''}`}
                      key={entry.round}
                      title={onEntryClick ? '点击定位到这一轮用户提问' : undefined}
                      onClick={
                        onEntryClick
                          ? () => {
                              // 点击只定位，不关闭浮层（2026-12-30 用户要求）
                              onEntryClick(entry)
                            }
                          : undefined
                      }
                    >
                      <div className="work-round-tip-head">
                        {entry.beforeCompact ? '压缩前 · ' : ''}第 {entry.round} 轮
                        {entryTime ? (
                          <span className="work-round-tip-time"> · {entryTime}</span>
                        ) : null}
                        {entry.note ? (
                          <span className="work-round-tip-time"> · {entry.note}</span>
                        ) : null}
                      </div>
                      <div className="work-round-tip-input">{entry.input || '（没有文字输入）'}</div>
                    </div>
                  )
                })
              ) : hint ? (
                <div className="work-round-tip-input">{hint}</div>
              ) : null
            ) : (
              <>
                <div className="work-round-tip-head">
                  {beforeCompact ? '压缩前 · ' : ''}第 {round ?? ''} 轮
                  {time ? <span className="work-round-tip-time"> · {time}</span> : null}
                </div>
                <div className="work-round-tip-input">{input || '（没有文字输入）'}</div>
              </>
            )}
          </div>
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
