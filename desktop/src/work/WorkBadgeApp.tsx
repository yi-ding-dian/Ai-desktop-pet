/**
 * 工作窗常驻悬浮角标（2026-12-26）：独立的小置顶窗口（24×140），
 * 工作窗正常/最小化/被挡住时它都一直在屏幕边缘；单击把工作窗显示并置前，
 * 按住拖动可自由移动（主进程松手吸附屏幕上下左右四边并记住停靠位置）。
 */
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement
} from 'react'
import { WindowFrame } from '../shared/ui'
import { workBridge } from './shared/work-bridge'

function WorkBadgeIcon(): ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-4.2-.9L3 20.5l1.4-4.2A8.4 8.4 0 0 1 12 3.1a8.4 8.4 0 0 1 9 8.4z" />
      <path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01" />
    </svg>
  )
}

export default function WorkBadgeApp(): ReactElement {
  const [dragging, setDragging] = useState(false)
  const [taskStatus, setTaskStatus] = useState<{
    running: boolean
    waiting: boolean
    failed: boolean
  }>({
    running: false,
    waiting: false,
    failed: false
  })
  /** 出错抖动已点击确认（点角标打开工作窗后停止跳动；红色保留到错误恢复；再次出错重新抖动） */
  const [failShakeAcked, setFailShakeAcked] = useState(false)
  const prevFailedRef = useRef(false)

  useEffect(() => {
    const failed = Boolean(taskStatus.failed)
    if (failed && !prevFailedRef.current) setFailShakeAcked(false)
    if (!failed) setFailShakeAcked(false)
    prevFailedRef.current = failed
  }, [taskStatus.failed])

  useEffect(() => {
    const bridge = workBridge()
    if (!bridge) return
    let alive = true
    void bridge
      .getBadgeStatus?.()
      .then((status) => {
        if (alive && status) setTaskStatus(status)
      })
      .catch(() => undefined)
    const off = bridge.onBadgeStatus?.((status) => setTaskStatus(status))
    return () => {
      alive = false
      off?.()
    }
  }, [])

  const openWork = (): void => {
    // 点击角标 = 用户已看到出错提示：停止抖动（变红保留到错误恢复）
    if (taskStatus.failed) setFailShakeAcked(true)
    workBridge()?.open?.()
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 指针捕获不可用：仍可拖 */
    }
    const startX = event.screenX
    const startY = event.screenY
    let moved = false
    let suppressClick = false
    const onMove = (ev: PointerEvent): void => {
      const dx = ev.screenX - startX
      const dy = ev.screenY - startY
      if (!moved && Math.hypot(dx, dy) < 4) return
      if (!moved) {
        moved = true
        setDragging(true)
        workBridge()?.badgeMove?.({ phase: 'start', dx: 0, dy: 0 })
      }
      workBridge()?.badgeMove?.({ phase: 'move', dx, dy })
    }
    const onUp = (ev: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      if (moved) {
        suppressClick = true
        setDragging(false)
        workBridge()?.badgeMove?.({
          phase: 'end',
          dx: ev.screenX - startX,
          dy: ev.screenY - startY
        })
        window.setTimeout(() => {
          suppressClick = false
        }, 0)
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    // click 事件紧跟在 pointerup 之后：用一次性 capture 标记拖拽后抑制展开
    if (!suppressClick) {
      const stopClick = (e: MouseEvent): void => {
        if (suppressClick) {
          e.stopPropagation()
          e.preventDefault()
        }
      }
      window.addEventListener('click', stopClick, { capture: true, once: true })
    }
  }

  return (
    <WindowFrame variant="plain" className="work-root work-root-folded">
      <div
        className={`work-badge${dragging ? ' work-badge-dragging' : ''}${
          taskStatus.running ? ' is-running' : ''
        }${taskStatus.waiting ? ' is-waiting' : ''}${
          taskStatus.failed ? ' is-failed' : ''
        }${taskStatus.failed && !failShakeAcked ? ' is-shaking' : ''}`}
        role="button"
        tabIndex={0}
        title={
          taskStatus.failed
            ? '任务出错了：单击打开工作窗查看；按住拖动可吸附屏幕边缘'
            : '单击打开工作窗；按住拖动可吸附屏幕边缘'
        }
        aria-label="工作模式"
        onPointerDown={onPointerDown}
        onClick={openWork}
        onContextMenu={(event) => {
          event.preventDefault()
          workBridge()?.badgeMenu?.()
        }}
        onKeyDown={(e) => {
          if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault()
            openWork()
          }
        }}
      >
        <WorkBadgeIcon />
      </div>
    </WindowFrame>
  )
}
