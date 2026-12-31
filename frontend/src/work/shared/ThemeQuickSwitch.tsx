/**
 * 左栏底部主题快捷切换（2026-12-31）：
 *  - 常用主题（默认：明亮/暖米/薄荷/夜幕/墨蓝；可右键任意主题「设为常用/取消常用/恢复默认常用」）
 *    排在最前面；其余主题按固定顺序随后；
 *  - 显示数量按侧栏可用宽度连续计算（宽栏多显示、窄栏少显示），放不下的进「⋯」菜单；
 *  - 「⋯」菜单只列当前没显示出来的主题 + 跟随系统 + 我的主题 +「主题设置…」；
 *  - 与设置页主题分区共用同一套存储/API（见 shared/theme）。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import { createPortal } from 'react-dom'
import {
  PRESET_THEMES,
  readMyThemes,
  readThemeSelection,
  setThemeSelection,
  subscribeTheme,
  type MyTheme,
  type PresetColorKey,
  type ThemeSelection
} from '../../shared/theme'
import { getPetBridge } from '../../shared/pet-bridge'
import { useEscapeStack } from '../../shared/ui'
import {
  pinSignature,
  pinTheme,
  readPinnedRefs,
  resetPinnedThemes,
  subscribePinned,
  unpinTheme,
  type ThemePinRef
} from './theme-pins'

/** 非默认常用主题的顺序（常用区之后依次补出；被取消的默认常用排在最后不抢前面位置） */
const REST_ORDER: PresetColorKey[] = [
  'sakura',
  'dark',
  'violet',
  'plum',
  'forest',
  'amber',
  'sky',
  'lavender',
  'cool',
  'rose',
  'cream',
  'matcha',
  'lotus',
  'mist',
  'deepsea',
  'charcoal',
  'light',
  'warm',
  'mint',
  'night',
  'blue'
]

/** 与 CSS 保持一致：色点 18px、间距 8px、「⋯」20px（n 个点 + ⋯ 共 n 个间隙） */
const DOT_SIZE = 18
const DOT_GAP = 8
const MORE_SIZE = 20

const VIEWPORT_MARGIN = 8

function presetOf(key: string): (typeof PRESET_THEMES)[number] {
  return PRESET_THEMES.find((item) => item.key === key) ?? PRESET_THEMES[0]
}

function sameSelection(a: ThemeSelection, b: ThemeSelection): boolean {
  if (a.kind !== b.kind) return false
  return a.kind === 'preset'
    ? a.key === (b as Extract<ThemeSelection, { kind: 'preset' }>).key
    : a.id === (b as Extract<ThemeSelection, { kind: 'custom' }>).id
}

function selectionOf(ref: ThemePinRef): ThemeSelection {
  return ref.kind === 'preset' ? { kind: 'preset', key: ref.key } : { kind: 'custom', id: ref.id }
}

/** 两个 #hex 颜色按权重混合（weightA = 第一个颜色的占比） */
function mixHex(colorA: string, colorB: string, weightA: number): string {
  const parse = (color: string): [number, number, number] | null => {
    const s = color.trim()
    const m6 = /^#([0-9a-f]{6})$/i.exec(s)
    if (m6) {
      const n = parseInt(m6[1], 16)
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    }
    const m3 = /^#([0-9a-f]{3})$/i.exec(s)
    if (m3) {
      return [
        parseInt(m3[1][0] + m3[1][0], 16),
        parseInt(m3[1][1] + m3[1][1], 16),
        parseInt(m3[1][2] + m3[1][2], 16)
      ]
    }
    return null
  }
  const a = parse(colorA)
  const b = parse(colorB)
  if (!a || !b) return colorA
  const w = Math.max(0, Math.min(1, weightA))
  const channel = (index: number): string =>
    Math.round(a[index] * w + b[index] * (1 - w))
      .toString(16)
      .padStart(2, '0')
  return `#${channel(0)}${channel(1)}${channel(2)}`
}

/**
 * 色点颜色（2026-12-31）：主题强调色与背景色混合（accent 55% + bg 45%），
 * 整排统一柔和彩色：深色主题不再是「黑点」，浅/深主题都能看出各自色相。
 */
function dotColor(bg: string, accent: string): string {
  return mixHex(accent, bg, 0.55)
}

interface QuickItem {
  ref: ThemePinRef
  key: string
  name: string
  bg: string
  accent: string
  pinned: boolean
}

export default function ThemeQuickSwitch(): ReactElement {
  const [selection, setSelection] = useState<ThemeSelection>(() => readThemeSelection())
  const [myThemes, setMyThemes] = useState<MyTheme[]>(() => readMyThemes())
  const [pinnedRefs, setPinnedRefs] = useState<ThemePinRef[]>(() => readPinnedRefs())
  const [menuOpen, setMenuOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [capacity, setCapacity] = useState(6)
  const [ctxMenu, setCtxMenu] = useState<{
    x: number
    y: number
    ref: ThemePinRef
    pinned: boolean
  } | null>(null)
  const [ctxPos, setCtxPos] = useState<{ left: number; top: number } | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const ctxRef = useRef<HTMLDivElement | null>(null)

  // 其他窗口（设置页等）切换主题时同步高亮
  useEffect(
    () =>
      subscribeTheme((payload) => {
        setSelection(payload.selection)
        setMyThemes(payload.myThemes)
      }),
    []
  )

  // 常用列表变化（同一窗口多个侧栏共享）
  useEffect(() => subscribePinned(() => setPinnedRefs(readPinnedRefs())), [])

  // 色点数量随侧栏宽度连续增减（ResizeObserver 监听；折叠态不渲染本组件）
  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = (): void => {
      const width = el.clientWidth
      const fit = Math.floor((width - MORE_SIZE) / (DOT_SIZE + DOT_GAP))
      setCapacity(Math.max(1, fit))
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 选择主题：不关闭「⋯」菜单（方便连续点选预览效果；2026-12-31 用户要求）
  const choose = useCallback((next: ThemeSelection): void => {
    setThemeSelection(next)
    setSelection(next)
    setMyThemes(readMyThemes())
  }, [])

  // 常用区 + 其余主题的完整显示顺序（常用排最前；已删除的自定义主题忽略）
  const myThemeById = new Map(myThemes.map((item) => [item.id, item]))
  const pinnedValid = pinnedRefs.filter(
    (ref) => ref.kind === 'preset' || myThemeById.has(ref.id)
  )
  const pinnedSigSet = new Set(pinnedValid.map((ref) => pinSignature(ref)))
  const quickItems: QuickItem[] = []
  for (const ref of pinnedValid) {
    if (ref.kind === 'preset') {
      const preset = presetOf(ref.key)
      quickItems.push({
        ref,
        key: pinSignature(ref),
        name: preset.name,
        bg: preset.colors.bg,
        accent: preset.colors.accent,
        pinned: true
      })
    } else {
      const item = myThemeById.get(ref.id)
      if (!item) continue
      quickItems.push({
        ref,
        key: pinSignature(ref),
        name: item.name,
        bg: item.colors.bg,
        accent: item.colors.accent,
        pinned: true
      })
    }
  }
  for (const key of REST_ORDER) {
    if (pinnedSigSet.has(`preset:${key}`)) continue
    const preset = presetOf(key)
    quickItems.push({
      ref: { kind: 'preset', key },
      key: `preset:${key}`,
      name: preset.name,
      bg: preset.colors.bg,
      accent: preset.colors.accent,
      pinned: false
    })
  }
  const visibleItems = quickItems.slice(0, Math.min(quickItems.length, capacity))
  const visibleSigSet = new Set(visibleItems.map((item) => item.key))
  const hiddenPresets = PRESET_THEMES.filter(
    (preset) => !visibleSigSet.has(`preset:${preset.key}`)
  )
  const hiddenMyThemes = myThemes.filter((item) => !visibleSigSet.has(`custom:${item.id}`))

  useEscapeStack(menuOpen, () => setMenuOpen(false))
  useEscapeStack(ctxMenu !== null, () => setCtxMenu(null))

  // 点外部关闭主题菜单
  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const root = menuRef.current
      const anchor = anchorRef.current
      const target = event.target as Node | null
      if (target && (root?.contains(target) || anchor?.contains(target))) return
      setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [menuOpen])

  // 点外部关闭右键菜单
  useEffect(() => {
    if (!ctxMenu) return
    const onPointerDown = (event: PointerEvent): void => {
      const root = ctxRef.current
      if (root && root.contains(event.target as Node)) return
      setCtxMenu(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [ctxMenu])

  // 主题菜单在「⋯」按钮上方弹出（空间不够翻到下方，夹回视口；左缘与侧栏对齐）
  useLayoutEffect(() => {
    if (!menuOpen) {
      setPos(null)
      return
    }
    const el = menuRef.current
    const anchor = anchorRef.current
    if (!el || !anchor) return
    const rect = anchor.getBoundingClientRect()
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    const sidebar = anchor.closest('.task-sidebar')
    let left = sidebar ? sidebar.getBoundingClientRect().left + 4 : rect.left
    if (left + w > vw - VIEWPORT_MARGIN) left = vw - VIEWPORT_MARGIN - w
    left = Math.max(VIEWPORT_MARGIN, left)
    let top = rect.top - 8 - h
    if (top < VIEWPORT_MARGIN) top = Math.min(vh - h - VIEWPORT_MARGIN, rect.bottom + 8)
    setPos({ left: Math.round(left), top: Math.round(top) })
  }, [menuOpen, myThemes.length, hiddenPresets.length, hiddenMyThemes.length])

  // 右键菜单在鼠标位置弹出（夹回视口）
  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxPos(null)
      return
    }
    const el = ctxRef.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = ctxMenu.x
    let top = ctxMenu.y
    if (left + w > vw - VIEWPORT_MARGIN) left = Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - w)
    if (top + h > vh - VIEWPORT_MARGIN) top = Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - h)
    setCtxPos({ left: Math.round(left), top: Math.round(top) })
  }, [ctxMenu])

  const openContextFor = useCallback(
    (event: ReactMouseEvent, ref: ThemePinRef, pinned: boolean): void => {
      event.preventDefault()
      event.stopPropagation()
      setCtxMenu({ x: event.clientX, y: event.clientY, ref, pinned })
    },
    []
  )

  const menu = menuOpen
    ? createPortal(
        <div
          ref={menuRef}
          className="theme-menu"
          role="menu"
          aria-label="主题选择"
          style={{
            left: pos?.left ?? 0,
            top: pos?.top ?? 0,
            visibility: pos ? 'visible' : 'hidden'
          }}
        >
          {hiddenPresets.length > 0 ? (
            <>
              <div className="theme-menu-title">更多主题</div>
              <div className="theme-menu-grid">
                {hiddenPresets.map((preset) => {
                  const ref: ThemePinRef = { kind: 'preset', key: preset.key }
                  const target = selectionOf(ref)
                  const active = sameSelection(selection, target)
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`theme-menu-item${active ? ' active' : ''}`}
                      title={preset.name}
                      onClick={() => choose(target)}
                      onContextMenu={(event) =>
                        openContextFor(event, ref, pinnedSigSet.has(pinSignature(ref)))
                      }
                    >
                      <span
                        className="theme-menu-item-dot"
                        style={{ background: dotColor(preset.colors.bg, preset.colors.accent) }}
                        aria-hidden="true"
                      />
                      <span className="theme-menu-item-name">{preset.name}</span>
                      {active ? <span className="theme-menu-check">✓</span> : null}
                    </button>
                  )
                })}
              </div>
            </>
          ) : null}
          {(() => {
            const target: ThemeSelection = { kind: 'preset', key: 'system' }
            const active = sameSelection(selection, target)
            return (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={active}
                className={`theme-menu-item theme-menu-system${active ? ' active' : ''}`}
                onClick={() => choose(target)}
              >
                <span className="theme-menu-item-name">跟随系统</span>
                {active ? <span className="theme-menu-check">✓</span> : null}
              </button>
            )
          })()}
          {hiddenMyThemes.length > 0 ? (
            <>
              <div className="theme-menu-divider" />
              <div className="theme-menu-title">我的主题</div>
              {hiddenMyThemes.map((item) => {
                const ref: ThemePinRef = { kind: 'custom', id: item.id }
                const target = selectionOf(ref)
                const active = sameSelection(selection, target)
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`theme-menu-item${active ? ' active' : ''}`}
                    title={item.name}
                    onClick={() => choose(target)}
                    onContextMenu={(event) =>
                      openContextFor(event, ref, pinnedSigSet.has(pinSignature(ref)))
                    }
                  >
                    <span
                      className="theme-menu-item-dot"
                      style={{ background: dotColor(item.colors.bg, item.colors.accent) }}
                      aria-hidden="true"
                    />
                    <span className="theme-menu-item-name">{item.name}</span>
                    {active ? <span className="theme-menu-check">✓</span> : null}
                  </button>
                )
              })}
            </>
          ) : null}
          <div className="theme-menu-divider" />
          <button
            type="button"
            className="theme-menu-item theme-menu-settings"
            onClick={() => {
              setMenuOpen(false)
              try {
                getPetBridge().settings.open({ panel: 'theme' })
              } catch {
                /* bridge 不可用：忽略 */
              }
            }}
          >
            主题设置…
          </button>
        </div>,
        document.body
      )
    : null

  const contextMenu = ctxMenu
    ? createPortal(
        <div
          ref={ctxRef}
          className="theme-menu theme-ctx-menu"
          role="menu"
          aria-label="主题操作"
          style={
            (ctxPos
              ? { left: ctxPos.left, top: ctxPos.top }
              : { left: 0, top: 0, visibility: 'hidden' }) as CSSProperties
          }
        >
          <button
            type="button"
            role="menuitem"
            className="theme-menu-item"
            onClick={() => {
              if (ctxMenu.pinned) unpinTheme(ctxMenu.ref)
              else pinTheme(ctxMenu.ref)
              setCtxMenu(null)
            }}
          >
            {ctxMenu.pinned ? '取消常用' : '设为常用'}
          </button>
          <div className="theme-menu-divider" />
          <button
            type="button"
            role="menuitem"
            className="theme-menu-item"
            onClick={() => {
              resetPinnedThemes()
              setCtxMenu(null)
            }}
          >
            恢复默认常用
          </button>
        </div>,
        document.body
      )
    : null

  return (
    <div className="theme-quick-switch" role="group" aria-label="主题切换" ref={containerRef}>
      {visibleItems.map((item) => {
        const target = selectionOf(item.ref)
        const active = sameSelection(selection, target)
        return (
          <button
            key={item.key}
            type="button"
            className={`theme-dot${active ? ' active' : ''}`}
            style={{ background: dotColor(item.bg, item.accent) }}
            title={`${item.name}${active ? '（当前）' : ''}`}
            aria-label={`切换到主题：${item.name}`}
            aria-pressed={active}
            onClick={() => choose(target)}
            onContextMenu={(event) => openContextFor(event, item.ref, item.pinned)}
          />
        )
      })}
      <button
        ref={anchorRef}
        type="button"
        className="theme-dot-more"
        title="全部主题…"
        aria-label="全部主题"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
      >
        ⋯
      </button>
      {menu}
      {contextMenu}
    </div>
  )
}
