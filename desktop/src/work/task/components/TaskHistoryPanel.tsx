/**
 * 对话记录面板（2026-12-31）：顶部「对话记录」按钮 / 压缩前对话只读时自动弹出的「已发送轮次」列表。
 *  - 头部 + 段切换 chips（压缩前 · HH:mm（N 轮）/ 当前对话）+ 轮次列表
 *  - 点击条目 = 定位到该轮提问（任务页滚动定位；不填入输入框）
 *  - mode='top'：锚在顶部按钮下方（视口内夹回）；mode='bottom'：贴底居中，在只读条上方
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement
} from 'react'
import { createPortal } from 'react-dom'
import type { ComposerHistoryItem } from '../../input/chat-history'
import { formatClockTime } from '../../shared/time'
import { useEscapeStack } from '../../../shared/ui'

export interface TaskHistoryPanelProps {
  mode: 'top' | 'bottom'
  /** mode=top 时的锚点（顶部按钮矩形，视口坐标） */
  anchorRect?: { left: number; top: number; bottom: number } | null
  items: ComposerHistoryItem[]
  segmentOptions: Array<{ index: number; label: string; current?: boolean }>
  selectedSegment: number
  onSelectSegment: (index: number) => void
  loading?: boolean
  onLocate: (item: ComposerHistoryItem) => void
  onClose: () => void
}

const VIEWPORT_MARGIN = 8

export default function TaskHistoryPanel({
  mode,
  anchorRect,
  items,
  segmentOptions,
  selectedSegment,
  onSelectSegment,
  loading = false,
  onLocate,
  onClose
}: TaskHistoryPanelProps): ReactElement {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEscapeStack(true, onClose)

  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return
    const anchor = anchorRect
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    if (mode === 'top') {
      let left = anchor ? anchor.left - 60 : (vw - w) / 2
      if (left + w > vw - VIEWPORT_MARGIN) left = vw - VIEWPORT_MARGIN - w
      left = Math.max(VIEWPORT_MARGIN, left)
      let top = anchor ? anchor.bottom + 8 : 56
      if (top + h > vh - VIEWPORT_MARGIN) {
        top = Math.max(VIEWPORT_MARGIN, anchor ? anchor.top - 8 - h : top)
      }
      setPos({ left: Math.round(left), top: Math.round(top) })
      return
    }
    // bottom：在点击按钮的正上方弹出（左对齐按钮，夹回视口；无锚点兜底贴底居中；2026-12-31）
    if (!anchor) {
      setPos({
        left: Math.round(Math.max(VIEWPORT_MARGIN, (vw - w) / 2)),
        top: Math.round(Math.max(VIEWPORT_MARGIN, vh - h - 78))
      })
      return
    }
    let left = anchor.left
    if (left + w > vw - VIEWPORT_MARGIN) left = vw - VIEWPORT_MARGIN - w
    left = Math.max(VIEWPORT_MARGIN, left)
    let top = anchor.top - 8 - h
    if (top < VIEWPORT_MARGIN) top = Math.max(VIEWPORT_MARGIN, anchor.bottom + 8)
    setPos({ left: Math.round(left), top: Math.round(top) })
  }, [mode, anchorRect, items.length, segmentOptions.length])

  // 点外部关闭
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const root = panelRef.current
      if (root && root.contains(event.target as Node)) return
      onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [onClose])

  const selectedIsCurrent = segmentOptions.some(
    (opt) => opt.index === selectedSegment && opt.current
  )
  const hasSegments = segmentOptions.length > 1
  const hasRounds = items.some((item) => typeof item.round === 'number')
  const style: CSSProperties = {
    left: pos?.left ?? 0,
    top: pos?.top ?? 0,
    visibility: pos ? 'visible' : 'hidden'
  }

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label="对话记录"
      className={`composer-history task-history-panel task-history-panel-${mode}`}
      style={style}
    >
      <div className="composer-history-head">
        <span>
          {selectedIsCurrent ? '当前对话已发送' : '压缩前对话已发送'}
          {hasRounds ? ` · 共 ${items.length} 轮` : ''}
        </span>
        <span className="composer-history-hint">点击定位到该轮提问</span>
      </div>
      {hasSegments ? (
        <div className="composer-history-segments" role="tablist" aria-label="对话记录">
          {segmentOptions.map((opt) => {
            const active = selectedSegment === opt.index
            return (
              <button
                key={opt.index}
                type="button"
                role="tab"
                aria-selected={active}
                className={`composer-history-segment${active ? ' active' : ''}`}
                onClick={() => onSelectSegment(opt.index)}
              >
                {opt.label}
              </button>
            )
          })}
          {loading ? <span className="composer-history-segment-note">读取中…</span> : null}
        </div>
      ) : null}
      <div className="composer-history-list pui-scroll">
        {items.length === 0 ? (
          <div className="composer-history-empty">{loading ? '读取中…' : '暂无已发送消息'}</div>
        ) : (
          items.map((item) => (
            <div
              key={item.id}
              role="button"
              tabIndex={0}
              className="composer-history-row"
              title={item.text}
              onClick={() => onLocate(item)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onLocate(item)
                }
              }}
            >
              <span className="composer-history-time">
                {item.at === null ? '--:--' : formatClockTime(item.at)}
              </span>
              {typeof item.round === 'number' ? (
                <span className="composer-history-round">第 {item.round} 轮</span>
              ) : null}
              <span className="composer-history-text">{item.text}</span>
            </div>
          ))
        )}
      </div>
    </div>,
    document.body
  )
}
