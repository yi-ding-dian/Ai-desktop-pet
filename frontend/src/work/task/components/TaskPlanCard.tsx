/**
 * 任务计划悬浮卡（2026-12-26）：把 todo 清单固定在任务内容区右侧空白处。
 *
 * - 任务执行中（active）且鼠标不在卡片上时淡显（opacity .3），悬浮/键盘聚焦恢复不透明；
 *   鼠标移开后用较慢的过渡慢慢变淡，不抢视线；展开态同样遵循该规则。
 * - 宽屏（≥1500px，含 F11 全屏）默认展开；窄窗口默认收起为小胶囊，点击展开。
 * - 标题栏可拖动（自由移动），位置存 localStorage；双击标题栏复位默认右上角；拖动时强制不透明。
 * - 任务完成/待执行/失败后不再淡显，正常显示打钩清单。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react'
import type { AgentTodoItem } from '../../../../electron/ipc/channels'

const WIDE_QUERY = '(min-width: 1500px)'
const POS_KEY = 'pet.work.taskPlanPos'

interface PlanPos {
  x: number
  y: number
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
  const [layoutTick, setLayoutTick] = useState(0)
  const [dragging, setDragging] = useState(false)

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
  }, [pos, expanded, wide, items.length, layoutTick, clampPosition])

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
  }

  return (
    <aside
      ref={elRef}
      className={`task-plan-float${expanded ? '' : ' is-collapsed'}${active ? ' is-active' : ''}${
        dragging ? ' is-dragging' : ''
      }`}
      style={displayPos ? { left: displayPos.x, top: displayPos.y, right: 'auto' } : undefined}
      aria-label="任务计划"
    >
      {expanded ? (
        <>
          <div className="task-plan-head-row">
            <button
              type="button"
              className="task-plan-head"
              title="拖动移动，双击复位；点击收起"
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
                <span className="task-plan-text">{item.text}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="task-plan-head-row">
          <button
            type="button"
            className="task-plan-head task-plan-head-collapsed"
            title="拖动移动，双击复位；点击展开"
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
