/**
 * 任务计划悬浮卡（2026-12-26）：把 todo 清单固定在任务内容区右侧空白处。
 *
 * - 任务执行中（active）且鼠标不在卡片上时淡显（opacity .3），悬浮/键盘聚焦恢复不透明；
 *   鼠标移开后用较慢的过渡慢慢变淡，不抢视线；展开态同样遵循该规则。
 * - 宽屏（≥1500px，含 F11 全屏）默认展开；窄窗口默认收起为小胶囊，点击展开。
 * - 标题栏可拖动（自由移动），位置存 localStorage；双击标题栏复位默认右上角；拖动时强制不透明。
 * - 2026-12-28：展开宽 280px、步骤单行省略（悬停看全文）；四周/四角可拖动缩放，
 *   宽高与位置一并持久化，双击标题栏恢复默认位置和尺寸。
 * - 任务完成/待执行/失败后不再淡显，正常显示打钩清单。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react'
import type { AgentTodoItem } from '../../../../electron/ipc/channels'

const WIDE_QUERY = '(min-width: 1500px)'
const POS_KEY = 'pet.work.taskPlanPos'
const SIZE_KEY = 'pet.work.taskPlanSize'
const MIN_CARD_WIDTH = 210
const MAX_CARD_WIDTH = 460
const MIN_CARD_HEIGHT = 120
/** 卡片最大高度：容器高度减去底部留给输入条/上下文的空间（与原 CSS max-height 一致） */
const RESERVED_BOTTOM = 140
const EDGE_MARGIN = 8

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

interface PlanPos {
  x: number
  y: number
}

interface PlanSize {
  width: number
  height: number
}

function readSavedPos(): PlanPos | null {
  try {
    const raw = localStorage.getItem(POS_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<PlanPos>
    if (typeof v.x === 'number' && typeof v.y === 'number' && Number.isFinite(v.x) && Number.isFinite(v.y)) {
      return { x: v.x, y: v.y }
    }
  } catch {
    /* 存储不可用/内容损坏：回退默认位置 */
  }
  return null
}

function savePos(pos: PlanPos | null): void {
  try {
    if (pos) localStorage.setItem(POS_KEY, JSON.stringify(pos))
    else localStorage.removeItem(POS_KEY)
  } catch {
    /* 隐私模式：本次运行内生效 */
  }
}

function readSavedSize(): PlanSize | null {
  try {
    const raw = localStorage.getItem(SIZE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<PlanSize>
    if (
      typeof v.width === 'number' &&
      typeof v.height === 'number' &&
      Number.isFinite(v.width) &&
      Number.isFinite(v.height) &&
      v.width >= MIN_CARD_WIDTH &&
      v.height >= MIN_CARD_HEIGHT
    ) {
      return { width: Math.round(v.width), height: Math.round(v.height) }
    }
  } catch {
    /* 存储不可用/内容损坏：回退默认尺寸 */
  }
  return null
}

function saveSize(size: PlanSize | null): void {
  try {
    if (size) localStorage.setItem(SIZE_KEY, JSON.stringify(size))
    else localStorage.removeItem(SIZE_KEY)
  } catch {
    /* 隐私模式：本次运行内生效 */
  }
}

export default function TaskPlanCard({
  items,
  active,
  elapsedText = '',
  onClose
}: {
  items: AgentTodoItem[]
  /** 任务是否正在执行（running / waiting / preparing / queued） */
  active: boolean
  /** 当前任务累计执行时长 mm:ss（2026-12-28） */
  elapsedText?: string
  /** 关闭计划卡（2026-12-28：隐藏；由顶部「计划 N/M」按钮恢复） */
  onClose?: () => void
}): ReactElement | null {
  const [wide, setWide] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(WIDE_QUERY).matches
  })
  /** 用户手动展开/收起覆盖默认宽度策略；null = 跟随窗口宽度 */
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null)
  /** 保存的偏好位置（只有拖动松手/双击复位才改） */
  const [pos, setPos] = useState<PlanPos | null>(() => readSavedPos())
  /** 当前显示位置 = 偏好位置按当前容器大小夹取（resize 不改写偏好位置，窗口变回大小时能回原位） */
  const [displayPos, setDisplayPos] = useState<PlanPos | null>(() => readSavedPos())
  /** 展开态宽高（用户拖四周/四角调整；null = 默认宽 280 / 高度自适应内容） */
  const [size, setSize] = useState<PlanSize | null>(() => readSavedSize())
  const [layoutTick, setLayoutTick] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [resizing, setResizing] = useState(false)

  const elRef = useRef<HTMLElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    scale: number
    moved: boolean
  } | null>(null)
  const resizeRef = useRef<{
    pointerId: number
    dir: ResizeDir
    startX: number
    startY: number
    scale: number
    origin: { x: number; y: number; width: number; height: number }
    last: { x: number; y: number; width: number; height: number }
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)
  const clickTimerRef = useRef<number | null>(null)

  const done = items.filter((item) => item.status === 'done').length
  const total = items.length
  const pct = total > 0 ? Math.round((done / total) * 100) : 0
  const allDone = total > 0 && done === total
  const expanded = manualExpanded ?? wide

  /** 位置夹在 task-main 可见范围内（左右上下各留 8px），支持 zoom 缩放换算 */
  const clampPosition = useCallback((p: PlanPos): PlanPos => {
    const el = elRef.current
    const parent = el?.parentElement
    if (!el || !parent) return p
    const pr = parent.getBoundingClientRect()
    if (pr.width <= 0 || pr.height <= 0) return p
    const scale = parent.offsetWidth > 0 ? pr.width / parent.offsetWidth : 1
    const cardW = el.offsetWidth || 230
    const cardH = el.offsetHeight || 0
    const maxX = Math.max(8, parent.clientWidth - cardW - 8)
    const maxY = Math.max(8, parent.clientHeight - cardH - 8)
    return {
      x: Math.min(Math.max(8, p.x), maxX),
      y: Math.min(Math.max(8, p.y), maxY)
    }
  }, [])

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(WIDE_QUERY)
    const onChange = (): void => setWide(mq.matches)
    onChange()
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  // 显示位置按当前容器大小夹取（不改写偏好位置；2026-12-28 修缩小再放大回不到原位）
  useLayoutEffect(() => {
    if (!pos) {
      setDisplayPos(null)
      return
    }
    const clamped = clampPosition(pos)
    setDisplayPos((prev) =>
      prev && prev.x === clamped.x && prev.y === clamped.y ? prev : clamped
    )
  }, [pos, expanded, wide, items.length, layoutTick, size?.width, size?.height, clampPosition])

  // 容器尺寸变化（窗口缩放、侧栏拉宽/折叠、展开收起卡片尺寸变化）时重新夹取显示位置
  const hasItems = items.length > 0
  useEffect(() => {
    if (!hasItems) return
    const bump = (): void => setLayoutTick((value) => value + 1)
    const parent = elRef.current?.parentElement
    const ro = typeof ResizeObserver !== 'undefined' && parent ? new ResizeObserver(bump) : null
    if (ro && parent) ro.observe(parent)
    window.addEventListener('resize', bump)
    const raf = window.requestAnimationFrame(bump)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', bump)
      window.cancelAnimationFrame(raf)
    }
  }, [hasItems, expanded, wide])

  useEffect(() => {
    return () => {
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
    }
  }, [])

  if (items.length === 0) return null

  const beginDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    if (event.button !== 0) return
    const el = elRef.current
    const parent = el?.parentElement
    if (!el || !parent) return
    const pr = parent.getBoundingClientRect()
    const cr = el.getBoundingClientRect()
    const scale = parent.offsetWidth > 0 ? pr.width / parent.offsetWidth : 1
    const originX = displayPos?.x ?? Math.round((cr.left - pr.left) / scale)
    const originY = displayPos?.y ?? Math.round((cr.top - pr.top) / scale)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX,
      originY,
      scale,
      moved: false
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 指针捕获不可用：仍按普通事件处理 */
    }
  }

  const moveDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current
    if (!d || d.pointerId !== event.pointerId) return
    const dx = (event.clientX - d.startX) / d.scale
    const dy = (event.clientY - d.startY) / d.scale
    if (!d.moved && Math.hypot(dx, dy) < 4) return
    d.moved = true
    setDragging(true)
    setPos(clampPosition({ x: Math.round(d.originX + dx), y: Math.round(d.originY + dy) }))
  }

  const endDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current
    if (!d || d.pointerId !== event.pointerId) return
    const moved = d.moved
    dragRef.current = null
    setDragging(false)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    if (moved) {
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
      setPos((prev) => {
        if (!prev) return prev
        const clamped = clampPosition(prev)
        savePos(clamped)
        return clamped
      })
    }
  }

  /** 四周/四角拖动缩放（2026-12-28）：开拖时把当前卡片换算成任务区内的绝对矩形 */
  const beginResize =
    (dir: ResizeDir) =>
    (event: ReactPointerEvent<HTMLSpanElement>): void => {
      if (event.button !== 0) return
      const el = elRef.current
      const parent = el?.parentElement
      if (!el || !parent) return
      const pr = parent.getBoundingClientRect()
      const cr = el.getBoundingClientRect()
      const scale = parent.offsetWidth > 0 ? pr.width / parent.offsetWidth : 1
      const origin = {
        x:
          displayPos?.x ??
          Math.min(
            Math.max(EDGE_MARGIN, Math.round((cr.left - pr.left) / scale)),
            Math.max(EDGE_MARGIN, parent.clientWidth - el.offsetWidth - EDGE_MARGIN)
          ),
        y:
          displayPos?.y ??
          Math.min(
            Math.max(EDGE_MARGIN, Math.round((cr.top - pr.top) / scale)),
            Math.max(EDGE_MARGIN, parent.clientHeight - el.offsetHeight - EDGE_MARGIN)
          ),
        width: el.offsetWidth,
        height: el.offsetHeight
      }
      event.preventDefault()
      event.stopPropagation()
      resizeRef.current = {
        pointerId: event.pointerId,
        dir,
        startX: event.clientX,
        startY: event.clientY,
        scale,
        origin,
        last: { ...origin },
        moved: false
      }
      setResizing(true)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        /* 指针捕获不可用：仍按普通事件处理 */
      }
    }

  const moveResize = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    const r = resizeRef.current
    if (!r || r.pointerId !== event.pointerId) return
    const el = elRef.current
    const parent = el?.parentElement
    if (!el || !parent) return
    const dx = (event.clientX - r.startX) / r.scale
    const dy = (event.clientY - r.startY) / r.scale
    const parentW = parent.clientWidth
    const parentH = parent.clientHeight
    const maxW = Math.max(MIN_CARD_WIDTH, Math.min(MAX_CARD_WIDTH, parentW - EDGE_MARGIN * 2))
    const maxH = Math.max(MIN_CARD_HEIGHT, parentH - RESERVED_BOTTOM)
    let width = r.origin.width
    let height = r.origin.height
    let x = r.origin.x
    let y = r.origin.y
    if (r.dir.includes('e')) {
      width = Math.min(Math.max(MIN_CARD_WIDTH, r.origin.width + dx), maxW)
    }
    if (r.dir.includes('w')) {
      width = Math.min(Math.max(MIN_CARD_WIDTH, r.origin.width - dx), maxW)
      x = r.origin.x + r.origin.width - width
    }
    if (r.dir.includes('s')) {
      height = Math.min(Math.max(MIN_CARD_HEIGHT, r.origin.height + dy), maxH)
    }
    if (r.dir.includes('n')) {
      height = Math.min(Math.max(MIN_CARD_HEIGHT, r.origin.height - dy), maxH)
      y = r.origin.y + r.origin.height - height
    }
    // 夹在任务区可见范围内
    x = Math.min(Math.max(EDGE_MARGIN, x), Math.max(EDGE_MARGIN, parentW - width - EDGE_MARGIN))
    y = Math.min(Math.max(EDGE_MARGIN, y), Math.max(EDGE_MARGIN, parentH - height - EDGE_MARGIN))
    const next = {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height)
    }
    r.last = next
    r.moved = true
    setPos({ x: next.x, y: next.y })
    setSize({ width: next.width, height: next.height })
  }

  const endResize = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    const r = resizeRef.current
    if (!r || r.pointerId !== event.pointerId) return
    const moved = r.moved
    const last = r.last
    resizeRef.current = null
    setResizing(false)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      /* ignore */
    }
    if (moved) {
      savePos({ x: last.x, y: last.y })
      saveSize({ width: last.width, height: last.height })
    }
  }

  const onHeaderClick = (nextExpanded: boolean): void => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    // 延迟一点再切换：双击用于复位位置，避免先触发一次展开/收起
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
      return
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null
      setManualExpanded(nextExpanded)
    }, 180)
  }

  const onHeaderDoubleClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    setPos(null)
    savePos(null)
    setSize(null)
    saveSize(null)
  }

  const cardStyle: CSSProperties | undefined = (() => {
    const style: CSSProperties = {}
    if (displayPos) {
      style.left = displayPos.x
      style.top = displayPos.y
      style.right = 'auto'
    }
    if (expanded && size) {
      style.width = size.width
      style.height = size.height
    }
    return Object.keys(style).length > 0 ? style : undefined
  })()

  return (
    <aside
      ref={elRef}
      className={`task-plan-float${expanded ? '' : ' is-collapsed'}${active ? ' is-active' : ''}${
        dragging ? ' is-dragging' : ''
      }${resizing ? ' is-resizing' : ''}`}
      style={cardStyle}
      aria-label="任务计划"
    >
      {expanded ? (
        <>
          <div className="task-plan-head-row">
            <button
              type="button"
              className="task-plan-head"
              title="拖动移动，双击复位位置与大小；点击收起"
              aria-expanded="true"
              onPointerDown={beginDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onClick={() => onHeaderClick(false)}
              onDoubleClick={onHeaderDoubleClick}
            >
              <span className="task-plan-title-wrap">
                <span className="task-plan-grip" aria-hidden="true">⋮⋮</span>
                <span className="task-plan-title">
                  {allDone ? `✓ 计划完成 ${done}/${total}` : `计划 ${done}/${total}`}
                </span>
              </span>
              {elapsedText ? (
                <span className="task-plan-elapsed" title="当前任务累计执行时长（不含等待）">
                  {elapsedText}
                </span>
              ) : null}
              <span className="task-plan-caret" aria-hidden="true">▾</span>
            </button>
            {onClose ? (
              <button
                type="button"
                className="task-plan-close"
                title="关闭计划卡（可在顶部「计划」按钮重新打开）"
                aria-label="关闭计划卡"
                onClick={onClose}
              >
                ×
              </button>
            ) : null}
          </div>
          <div
            className="task-plan-progress"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span className="task-plan-progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <ul className="task-plan-list pui-scroll">
            {items.map((item) => (
              <li key={item.id} className={`task-plan-item task-plan-item-${item.status}`}>
                <span className="task-plan-mark" aria-hidden="true">
                  {item.status === 'done' ? '✓' : item.status === 'active' ? '▸' : ''}
                </span>
                <span className="task-plan-item-text" title={item.text}>
                  {item.text}
                </span>
              </li>
            ))}
          </ul>
          {RESIZE_DIRS.map((dir) => (
            <span
              key={dir}
              className={`task-plan-resize task-plan-resize-${dir}`}
              aria-hidden="true"
              onPointerDown={beginResize(dir)}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
            />
          ))}
        </>
      ) : (
        <div className="task-plan-head-row">
          <button
            type="button"
            className="task-plan-head task-plan-head-collapsed"
            title="拖动移动，双击复位位置与大小；点击展开"
            aria-expanded="false"
            onPointerDown={beginDrag}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onClick={() => onHeaderClick(true)}
            onDoubleClick={onHeaderDoubleClick}
          >
            <span className="task-plan-title-wrap">
              <span className="task-plan-grip" aria-hidden="true">⋮⋮</span>
              <span className="task-plan-title">
                {allDone ? `✓ 计划 ${done}/${total}` : `计划 ${done}/${total}`}
              </span>
            </span>
            {elapsedText ? (
              <span className="task-plan-elapsed" title="当前任务累计执行时长（不含等待）">
                {elapsedText}
              </span>
            ) : null}
            <span className="task-plan-caret" aria-hidden="true">▸</span>
          </button>
          {onClose ? (
            <button
              type="button"
              className="task-plan-close"
              title="关闭计划卡（可在顶部「计划」按钮重新打开）"
              aria-label="关闭计划卡"
              onClick={onClose}
            >
              ×
            </button>
          ) : null}
        </div>
      )}
    </aside>
  )
}
