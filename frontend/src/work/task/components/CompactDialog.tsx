/**
 * 压缩上下文设置浮层（2026-12-30）：替代原来的简单确认框。
 *
 * 可选择压缩方式（结构化摘要 / 简要摘要）与保留最近原文轮数（0/1/2/3/5，默认 2）；
 * 鼠标悬浮轮数按钮显示最近 n 轮完整用户询问（复用 RoundInputTip 悬浮卡，在按钮正下方）；
 * 「压缩前轮次」只算上次压缩之后的新段轮次（再次压缩时更早的轮次全部进摘要）。
 * 确认后记住上次选择（localStorage）。
 * 命令式 `await showCompactDialog({ anchor, used, windowTokens, turns, boundaryRound })`
 * 返回选择或 null（取消）；外观复用 .pui-confirm 主题化浮层样式（modal.css 的 .pui-compact-* 补充）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement
} from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { AgentCompactMode } from '../../../../electron/ipc/channels'
import { cx, useEscapeStack, useFocusTrap } from '../../../shared/ui'
import { formatTokens } from '../../shared/format-value'
import RoundInputTip from '../../shared/RoundInputTip'
import {
  COMPACT_KEEP_TURN_OPTIONS,
  loadCompactPrefs,
  minCompactContextTokens,
  saveCompactPrefs,
  type CompactPrefs
} from '../compact-prefs'

export interface CompactAnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface CompactAnchorPoint {
  x: number
  y: number
}

export type CompactDialogAnchor =
  | Element
  | CompactAnchorRect
  | DOMRect
  | CompactAnchorPoint
  | null
  | undefined

function snapshotAnchor(anchor: CompactDialogAnchor): CompactAnchorRect | CompactAnchorPoint | null {
  if (!anchor) return null
  if (typeof Element !== 'undefined' && anchor instanceof Element) {
    const r = anchor.getBoundingClientRect()
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
  }
  if (typeof (anchor as CompactAnchorRect).left === 'number') {
    const r = anchor as CompactAnchorRect
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }
  }
  const p = anchor as CompactAnchorPoint
  if (typeof p.x === 'number' && typeof p.y === 'number') return { x: p.x, y: p.y }
  return null
}

function isPoint(a: CompactAnchorRect | CompactAnchorPoint): a is CompactAnchorPoint {
  return typeof (a as CompactAnchorRect).left !== 'number'
}

const VIEWPORT_MARGIN = 8
const ANCHOR_GAP = 8

interface Pos {
  left: number
  top: number
  placement: 'top' | 'bottom'
  arrowLeft: number | null
}

const MODE_OPTIONS: Array<{ value: AgentCompactMode; label: string; desc: string }> = [
  {
    value: 'structured',
    label: '结构化摘要',
    desc: '生成详细 9 节摘要（意图 / 文件 / 错误 / 待办等），细节最全'
  },
  {
    value: 'brief',
    label: '简要摘要',
    desc: '生成 4 项精简摘要（目标 / 进展 / 文件 / 待办），更快更省'
  }
]

/** 任务已发送轮次（用于悬浮显示最近 n 轮用户询问；由 buildTaskHistory 映射） */
export interface CompactHistoryTurn {
  round?: number
  text: string
  at?: number | null
}

interface CompactDialogProps {
  anchor: CompactAnchorRect | CompactAnchorPoint | null
  used?: number
  windowTokens?: number
  initial: CompactPrefs
  turns: CompactHistoryTurn[]
  boundaryRound?: number
  onConfirm: (choice: CompactPrefs) => void
  onCancel: () => void
}

function CompactDialog({
  anchor,
  used,
  windowTokens,
  initial,
  turns,
  boundaryRound,
  onConfirm,
  onCancel
}: CompactDialogProps): ReactElement | null {
  const popRef = useRef<HTMLDivElement | null>(null)
  const cancelRef = useRef<HTMLButtonElement | null>(null)
  const [pos, setPos] = useState<Pos | null>(null)
  const [mode, setMode] = useState<AgentCompactMode>(initial.mode)
  const [keepTurns, setKeepTurns] = useState<number>(initial.keepTurns)

  useEscapeStack(true, onCancel)
  useFocusTrap(popRef, true, cancelRef)

  const place = useCallback(() => {
    const el = popRef.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left: number
    let top: number
    let placement: Pos['placement'] = 'bottom'
    let anchorX: number | null = null
    if (!anchor || isPoint(anchor)) {
      const px = anchor ? anchor.x : vw / 2
      const py = anchor ? anchor.y : vh / 2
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
      left = anchor.left
      if (left + w > vw - VIEWPORT_MARGIN) left = anchor.right - w
      left = Math.min(Math.max(left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN))
      top = anchor.bottom + ANCHOR_GAP
      if (top + h > vh - VIEWPORT_MARGIN && anchor.top - h - ANCHOR_GAP >= VIEWPORT_MARGIN) {
        top = anchor.top - h - ANCHOR_GAP
        placement = 'top'
      } else if (top + h > vh - VIEWPORT_MARGIN) {
        top = Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN)
      }
      anchorX = anchor.left + anchor.width / 2 - left
    }
    const arrowLeft =
      anchorX !== null && anchorX >= 14 && anchorX <= w - 14 ? Math.round(anchorX) : null
    setPos({ left: Math.round(left), top: Math.round(top), placement, arrowLeft })
  }, [anchor])

  useLayoutEffect(() => {
    place()
    const onViewportChange = (): void => place()
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('scroll', onViewportChange, true)
    return () => {
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('scroll', onViewportChange, true)
    }
  }, [place, mode])

  // 点外部 = 取消（捕获阶段；点在弹层内除外）
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const root = popRef.current
      if (root && root.contains(event.target as Node)) return
      onCancel()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [onCancel])

  const boundary = typeof boundaryRound === 'number' && boundaryRound > 0 ? boundaryRound : 0
  // 当前段轮次：最近一次压缩之后的新轮次（首次压缩 = 全部轮次；2026-12-30）
  const currentTurns = turns.filter(
    (item): item is CompactHistoryTurn & { round: number } =>
      typeof item.round === 'number' && item.round > boundary
  )
  const tooShortMin = minCompactContextTokens(windowTokens)
  const usageText =
    typeof used === 'number' && used > 0 && typeof windowTokens === 'number' && windowTokens > 0
      ? `当前上下文：${formatTokens(used)} / ${formatTokens(windowTokens)}（${Math.round(
          (used / windowTokens) * 100
        )}%） · 压缩下限 ${formatTokens(tooShortMin)}`
      : `压缩下限 ${formatTokens(tooShortMin)}`

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-modal="false"
      aria-label="压缩上下文"
      className={cx(
        'pui-confirm',
        'pui-confirm-compact',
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
        <span className="pui-confirm-title">压缩上下文</span>
      </div>
      <div className="pui-confirm-detail">{usageText}</div>

      <div className="pui-compact-section">
        <div className="pui-compact-label">压缩方式</div>
        {MODE_OPTIONS.map((option) => (
          <label
            key={option.value}
            className={cx(
              'pui-compact-option',
              mode === option.value && 'pui-compact-option-active'
            )}
          >
            <input
              type="radio"
              name="pet-compact-mode"
              checked={mode === option.value}
              onChange={() => setMode(option.value)}
            />
            <span className="pui-compact-option-text">
              <span className="pui-compact-option-name">{option.label}</span>
              <span className="pui-compact-option-desc">{option.desc}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="pui-compact-section">
        <div className="pui-compact-label">保留最近原文</div>
        <div className="pui-compact-turns" role="radiogroup" aria-label="保留最近原文轮数">
          {COMPACT_KEEP_TURN_OPTIONS.map((n) => {
            const chosen = n > 0 ? currentTurns.slice(-n) : []
            const entries = chosen.map((item) => ({
              round: item.round,
              input: item.text,
              startedAt: item.at ?? undefined
            }))
            const title = n === 0 ? '不保留原文' : `保留最近 ${n} 轮原文`
            const hint =
              n === 0
                ? `全部 ${currentTurns.length} 轮都会进摘要（不保留原文）`
                : currentTurns.length === 0
                  ? '当前段暂无新轮次，压缩后不保留原文'
                  : undefined
            const extra =
              n > 0 && currentTurns.length > 0
                ? currentTurns.length <= n
                  ? `当前段共 ${currentTurns.length} 轮，全部保留原文`
                  : `更早的 ${currentTurns.length - n} 轮会进摘要`
                : undefined
            return (
              <RoundInputTip
                key={n}
                className="pui-compact-turn-tip"
                portalHost="body"
                openDelayMs={500}
                title={title}
                entries={entries}
                hint={hint}
                extra={extra}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={keepTurns === n}
                  className={cx('pui-compact-turn', keepTurns === n && 'pui-compact-turn-active')}
                  onClick={() => setKeepTurns(n)}
                >
                  {n === 0 ? '不保留' : `${n} 轮`}
                </button>
              </RoundInputTip>
            )
          })}
        </div>
        <div className="pui-compact-hint">
          {boundary > 0
            ? `只从上次压缩之后的新轮次里保留原文（当前段 ${currentTurns.length} 轮）；更早的进摘要`
            : '更早的轮次进摘要；不保留 = 全部进摘要'}
        </div>
      </div>

      <div className="pui-compact-notes">
        {`会调用一次模型生成摘要（产生一次调用费用）；摘要后清空计划卡；${
          keepTurns > 0 ? `保留最近 ${keepTurns} 轮原文` : '不保留原文'
        }；压缩后本轮之前的轮次标为「压缩前」。`}
        <br />
        压缩后下一轮首次请求会全量重算缓存。
      </div>

      <div className="pui-confirm-actions">
        <button ref={cancelRef} type="button" className="pui-confirm-btn" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="pui-confirm-btn pui-confirm-btn-primary"
          onClick={() => onConfirm({ mode, keepTurns })}
        >
          压缩
        </button>
      </div>
    </div>,
    document.body
  )
}

export interface ShowCompactDialogOptions {
  anchor?: CompactDialogAnchor
  used?: number
  windowTokens?: number
  /** 任务已发送轮次（buildTaskHistory 映射；悬浮 n 轮显示最近 n 轮用户询问） */
  turns?: CompactHistoryTurn[]
  /** 最近一次压缩前最后一轮的轮次号（悬浮候选只算之后的新轮次） */
  boundaryRound?: number
}

let activeCancel: (() => void) | null = null

/** 命令式压缩设置浮层：确认返回 { mode, keepTurns }（并记住选择）；取消/点外部/Esc 返回 null */
export function showCompactDialog(options: ShowCompactDialogOptions = {}): Promise<CompactPrefs | null> {
  activeCancel?.()
  const anchorSnapshot = snapshotAnchor(options.anchor)
  const initial = loadCompactPrefs()
  const turns = options.turns ?? []
  return new Promise<CompactPrefs | null>((resolve) => {
    const container = document.createElement('div')
    container.className = 'pui-confirm-host'
    document.body.appendChild(container)
    const root = createRoot(container)
    let settled = false
    const finish = (value: CompactPrefs | null): void => {
      if (settled) return
      settled = true
      if (activeCancel === cancel) activeCancel = null
      root.unmount()
      container.remove()
      resolve(value)
    }
    const cancel = (): void => finish(null)
    activeCancel = cancel
    root.render(
      <CompactDialog
        anchor={anchorSnapshot}
        used={options.used}
        windowTokens={options.windowTokens}
        initial={initial}
        turns={turns}
        boundaryRound={options.boundaryRound}
        onConfirm={(choice) => {
          saveCompactPrefs(choice)
          finish(choice)
        }}
        onCancel={cancel}
      />
    )
  })
}
