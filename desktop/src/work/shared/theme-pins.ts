/**
 * 左栏主题「常用」列表（2026-12-31）：
 *  - 全局一份，持久化 localStorage（`pet.work.theme.pinned`，字符串数组：预设 key 或 custom:<id>）；
 *  - 没设置过时默认常用：明亮 / 暖米 / 薄荷 / 夜幕 / 墨蓝；
 *  - 右键主题「设为常用」插到常用区最前；「取消常用」移除；「恢复默认常用」清掉自定义回到默认；
 *  - 同一窗口多处侧栏（任务/文件/对话）通过模块内订阅实时同步。
 */
import {
  PRESET_THEMES,
  type PresetColorKey
} from '../../shared/theme'

export const THEME_PINNED_KEY = 'pet.work.theme.pinned'
/** 默认常用（2026-12-31 用户指定：明亮 / 暖米 / 薄荷 / 夜幕 / 墨蓝） */
export const DEFAULT_PINNED_KEYS: readonly PresetColorKey[] = [
  'light',
  'warm',
  'mint',
  'night',
  'blue'
]

export type ThemePinRef =
  | { kind: 'preset'; key: PresetColorKey }
  | { kind: 'custom'; id: string }

export function pinSignature(ref: ThemePinRef): string {
  return ref.kind === 'preset' ? `preset:${ref.key}` : `custom:${ref.id}`
}

function isPresetKey(value: string): value is PresetColorKey {
  return PRESET_THEMES.some((preset) => preset.key === value)
}

function parseStored(raw: string | null): ThemePinRef[] | null {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const out: ThemePinRef[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      if (item.startsWith('custom:')) {
        const id = item.slice('custom:'.length)
        if (id) out.push({ kind: 'custom', id })
      } else if (item.startsWith('preset:')) {
        const key = item.slice('preset:'.length)
        if (isPresetKey(key)) out.push({ kind: 'preset', key })
      } else if (isPresetKey(item)) {
        // 容错：早期/手写未带前缀的预设 key
        out.push({ kind: 'preset', key: item })
      }
    }
    return out
  } catch {
    return null
  }
}

/** 读常用列表（未设置/损坏 → 默认常用） */
export function readPinnedRefs(): ThemePinRef[] {
  let stored: ThemePinRef[] | null = null
  try {
    stored = parseStored(localStorage.getItem(THEME_PINNED_KEY))
  } catch {
    stored = null
  }
  if (stored) return stored
  return DEFAULT_PINNED_KEYS.map((key) => ({ kind: 'preset' as const, key }))
}

const listeners = new Set<() => void>()

function notify(): void {
  for (const cb of [...listeners]) {
    try {
      cb()
    } catch (err) {
      console.error('[theme-pins] 订阅者抛错：', err)
    }
  }
}

export function subscribePinned(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

function writePinned(refs: ThemePinRef[]): void {
  try {
    localStorage.setItem(THEME_PINNED_KEY, JSON.stringify(refs.map(pinSignature)))
  } catch {
    /* 存储不可用：本次会话内仍生效 */
  }
  notify()
}

/** 设为常用：插到常用区最前 */
export function pinTheme(ref: ThemePinRef): void {
  const signature = pinSignature(ref)
  const current = readPinnedRefs().filter((item) => pinSignature(item) !== signature)
  writePinned([ref, ...current])
}

/** 取消常用 */
export function unpinTheme(ref: ThemePinRef): void {
  const signature = pinSignature(ref)
  writePinned(readPinnedRefs().filter((item) => pinSignature(item) !== signature))
}

/** 恢复默认常用（清掉自定义） */
export function resetPinnedThemes(): void {
  try {
    localStorage.removeItem(THEME_PINNED_KEY)
  } catch {
    /* 忽略 */
  }
  notify()
}
