/**
 * 单行筛选 chip 行（2026-12-27；原轨迹抽屉 TraceChipRow，抽出供文件标签复用）。
 * 不换行、不出横向滚动条：宽度够就全部平铺；放不下的收进末尾「更多 ▾」下拉面板
 * （列出全部筛选项，可连续多选）。已选中的 chip 固定排最前，保证筛选状态始终可见；
 * 容器宽度变化时自动重新计算能放几个。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement
} from 'react'
import './filter-chip.css'

export interface FilterChipItem {
  key: string
  label: string
  count: number
}

export interface FilterChipRowProps {
  /** 行首标签（如「类型」「变更」） */
  label: string
  items: FilterChipItem[]
  selected: string[]
  onToggle: (key: string) => void
  /** chip 提示文案后缀（默认「点击筛选，可多选」） */
  hint?: string
  /** 容器拖动调宽期间暂停宽度重算（松手后补算，避免每帧测量+重排加重卡顿） */
  paused?: boolean
}

const GAP = 4

export default function FilterChipRow({
  label,
  items,
  selected,
  onToggle,
  hint = '点击筛选，可多选',
  paused = false
}: FilterChipRowProps): ReactElement {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const rowRef = useRef<HTMLDivElement | null>(null)
  const measureRef = useRef<HTMLDivElement | null>(null)
  const [rowWidth, setRowWidth] = useState(0)
  const [visibleCount, setVisibleCount] = useState(items.length)
  const [menuOpen, setMenuOpen] = useState(false)

  const selectedSet = new Set(selected)
  // 已选中的排最前，其余保持原顺序
  const ordered = [
    ...items.filter((item) => selectedSet.has(item.key)),
    ...items.filter((item) => !selectedSet.has(item.key))
  ]

  // 观察行宽（窗口/容器变宽变窄时重算）；拖动调宽期间暂停
  useLayoutEffect(() => {
    const el = rowRef.current
    if (!el || paused) return
    const update = (): void => setRowWidth(el.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [paused])

  // 根据隐藏测量层里的真实 chip 宽度，算出当前行宽能放下几个
  useLayoutEffect(() => {
    const measure = measureRef.current
    if (!measure || rowWidth <= 0) return
    const kids = Array.from(measure.children) as HTMLElement[]
    const labelW = kids[0]?.offsetWidth ?? 0
    const itemWs = kids.slice(1, 1 + items.length).map((el) => el.offsetWidth)
    const moreW = kids[1 + items.length]?.offsetWidth ?? 0
    const widthOf = new Map(items.map((item, index) => [item.key, itemWs[index] ?? 0]))
    const remaining = rowWidth - labelW - GAP
    const total =
      ordered.length === 0
        ? 0
        : ordered.reduce(
            (sum, item, index) => sum + (widthOf.get(item.key) ?? 0) + (index > 0 ? GAP : 0),
            0
          )
    if (total <= remaining) {
      setVisibleCount(ordered.length)
      return
    }
    const budget = remaining - moreW - GAP
    let used = 0
    let count = 0
    for (const item of ordered) {
      const w = widthOf.get(item.key) ?? 0
      const next = used + (count > 0 ? GAP : 0) + w
      if (next > budget) break
      used = next
      count += 1
    }
    setVisibleCount(count)
  }, [items, ordered, rowWidth, label])

  // 全部放下后不再需要「更多」菜单
  useEffect(() => {
    if (visibleCount >= ordered.length && menuOpen) setMenuOpen(false)
  }, [visibleCount, ordered.length, menuOpen])

  // 菜单打开时：点外面 / Esc 关闭（Esc 捕获阶段拦下，别把外层抽屉关掉）
  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menuOpen])

  const visible = ordered.slice(0, visibleCount)
  const hiddenCount = ordered.length - visible.length

  return (
    <div className="work-chip-row-wrap" ref={wrapRef}>
      <div className="work-chip-row" ref={rowRef}>
        <span className="work-chip-label">{label}</span>
        {visible.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`work-chip-btn${selectedSet.has(item.key) ? ' work-chip-on' : ''}`}
            title={`${item.label}：${item.count} 条（${hint}）`}
            onClick={() => onToggle(item.key)}
          >
            {item.label}
            <span className="work-chip-num">{item.count}</span>
          </button>
        ))}
        {hiddenCount > 0 ? (
          <button
            type="button"
            className={`work-chip-btn work-chip-more${menuOpen ? ' work-chip-on' : ''}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="展开其余筛选项"
            onClick={() => setMenuOpen((open) => !open)}
          >
            更多 {hiddenCount} ▾
          </button>
        ) : null}
      </div>
      {/* 隐藏测量层：真实渲染所有 chip 以取得宽度（不占布局、不可交互） */}
      <div className="work-chip-measure" aria-hidden="true" ref={measureRef}>
        <span className="work-chip-label">{label}</span>
        {items.map((item) => (
          <button key={item.key} type="button" tabIndex={-1} className="work-chip-btn">
            {item.label}
            <span className="work-chip-num">{item.count}</span>
          </button>
        ))}
        <button type="button" tabIndex={-1} className="work-chip-btn work-chip-more">
          更多 {items.length} ▾
        </button>
      </div>
      {menuOpen ? (
        <div className="work-chip-menu" role="menu" aria-label={`${label}筛选`}>
          {items.map((item) => {
            const on = selectedSet.has(item.key)
            return (
              <button
                key={item.key}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                className={`work-chip-menu-item${on ? ' work-chip-menu-item-on' : ''}`}
                onClick={() => {
                  // 面板保持打开：方便连续多选；点外面或 Esc 关闭
                  onToggle(item.key)
                }}
              >
                <span className="work-chip-menu-check" aria-hidden="true">
                  {on ? '✓' : ''}
                </span>
                <span className="work-chip-menu-label">{item.label}</span>
                <span className="work-chip-num">{item.count}</span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
