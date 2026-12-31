/**
 * 主题预设（shared/theme）：21 套配色 + 跟随系统（2026-12-31 参考 svn-git 新增 冷白/玫瑰/米黄/抹茶/藕荷/雾灰/夜幕/深海/炭棕）。
 *
 * 每套只定 4 个核心色（bg/panel/text/accent），其余变量由 palette.ts 的
 * deriveThemeVars 统一派生——预设与「我的主题」走同一条路径，观感一致。
 * 「暗夜 / 明亮」的核心色对齐旧版硬编码值（默认观感不变）。
 * 排序 = 深色组在前、浅色组在后（设置页按此顺序铺卡片）。
 */
import type { ThemeColors } from './palette'

/** 预设配色 key（不含 system——system 是"跟随系统"，由 index.ts 单独解析） */
export type PresetColorKey =
  | 'dark'
  | 'blue'
  | 'violet'
  | 'plum'
  | 'forest'
  | 'amber'
  | 'night'
  | 'deepsea'
  | 'charcoal'
  | 'light'
  | 'warm'
  | 'mint'
  | 'sakura'
  | 'sky'
  | 'lavender'
  | 'cool'
  | 'rose'
  | 'cream'
  | 'matcha'
  | 'lotus'
  | 'mist'

export interface PresetTheme {
  key: PresetColorKey
  name: string
  /** 深色系 / 浅色系（分组展示用） */
  group: 'dark' | 'light'
  colors: ThemeColors
}

export const PRESET_THEMES: readonly PresetTheme[] = [
  {
    key: 'dark',
    name: '暗夜',
    group: 'dark',
    colors: { bg: '#12141c', panel: '#1c1f2a', text: '#e8eaf1', accent: '#a78bfa' }
  },
  {
    key: 'blue',
    name: '墨蓝',
    group: 'dark',
    colors: { bg: '#0e1726', panel: '#16253a', text: '#dbe7f6', accent: '#38bdf8' }
  },
  {
    key: 'violet',
    name: '紫夜',
    group: 'dark',
    colors: { bg: '#171126', panel: '#241a38', text: '#ece6f9', accent: '#e879f9' }
  },
  {
    // 粉系深色（v2）：深紫红底 + 粉紫强调
    key: 'plum',
    name: '粉黛',
    group: 'dark',
    colors: { bg: '#221326', panel: '#2f1c34', text: '#f3e7f4', accent: '#ef9fd7' }
  },
  {
    // 深绿（2026-12-31）：墨绿底 + 翠绿强调
    key: 'forest',
    name: '森绿',
    group: 'dark',
    colors: { bg: '#0f1a15', panel: '#16261e', text: '#e0f2e8', accent: '#34d399' }
  },
  {
    // 深棕橙（2026-12-31）：深棕底 + 琥珀强调
    key: 'amber',
    name: '琥珀',
    group: 'dark',
    colors: { bg: '#1c1510', panel: '#2b2017', text: '#f5eadf', accent: '#f59e0b' }
  },
  {
    // 以下三套参考 svn-git 暗色主题配色（2026-12-31）
    key: 'night',
    name: '夜幕',
    group: 'dark',
    colors: { bg: '#16181d', panel: '#1f2228', text: '#e6e8eb', accent: '#4a9eff' }
  },
  {
    key: 'deepsea',
    name: '深海',
    group: 'dark',
    colors: { bg: '#0d1117', panel: '#161b22', text: '#c9d1d9', accent: '#58a6ff' }
  },
  {
    key: 'charcoal',
    name: '炭棕',
    group: 'dark',
    colors: { bg: '#1b1815', panel: '#25201b', text: '#e8e0d5', accent: '#d4a373' }
  },
  {
    key: 'light',
    name: '明亮',
    group: 'light',
    colors: { bg: '#f2f3f7', panel: '#ffffff', text: '#232936', accent: '#6d4aec' }
  },
  {
    key: 'warm',
    name: '暖米',
    group: 'light',
    colors: { bg: '#f7f3ea', panel: '#fffdf8', text: '#3b3226', accent: '#b45309' }
  },
  {
    key: 'mint',
    name: '薄荷',
    group: 'light',
    colors: { bg: '#eef7f4', panel: '#ffffff', text: '#1f3a35', accent: '#0d9488' }
  },
  {
    // 粉系浅色（v2）：浅粉底 + 玫红强调
    key: 'sakura',
    name: '樱粉',
    group: 'light',
    colors: { bg: '#fdf0f4', panel: '#ffffff', text: '#3d2333', accent: '#d6336c' }
  },
  {
    // 浅蓝（2026-12-31）：天蓝底 + 蓝强调
    key: 'sky',
    name: '晴空',
    group: 'light',
    colors: { bg: '#edf5fd', panel: '#ffffff', text: '#1d2b3a', accent: '#2563eb' }
  },
  {
    // 浅紫（2026-12-31）：淡紫底 + 紫强调
    key: 'lavender',
    name: '雾紫',
    group: 'light',
    colors: { bg: '#f3f0fb', panel: '#ffffff', text: '#2b2440', accent: '#7c3aed' }
  },
  {
    // 以下六套参考 svn-git 浅色主题配色（2026-12-31）
    key: 'cool',
    name: '冷白',
    group: 'light',
    colors: { bg: '#f2f6fa', panel: '#e8eef5', text: '#26303c', accent: '#2f6fb2' }
  },
  {
    key: 'rose',
    name: '玫瑰',
    group: 'light',
    colors: { bg: '#fff8f8', panel: '#fbeef0', text: '#38272b', accent: '#c04a63' }
  },
  {
    key: 'cream',
    name: '米黄',
    group: 'light',
    colors: { bg: '#fdf6e3', panel: '#f5edd8', text: '#4a4436', accent: '#b58900' }
  },
  {
    key: 'matcha',
    name: '抹茶',
    group: 'light',
    colors: { bg: '#f2f7ec', panel: '#e6efdc', text: '#2b3a26', accent: '#4a7c2f' }
  },
  {
    key: 'lotus',
    name: '藕荷',
    group: 'light',
    colors: { bg: '#fdf2f5', panel: '#f9e4ea', text: '#3d2830', accent: '#d6336c' }
  },
  {
    key: 'mist',
    name: '雾灰',
    group: 'light',
    colors: { bg: '#f4f6f8', panel: '#e8ecf0', text: '#2b3138', accent: '#5b7c99' }
  }
]

/**
 * 默认预设 key（§7.6.4 v2：默认主题 = 薄荷）。
 * 单一事实来源：index.ts 的默认选择（无存储/数据损坏时）与 findPreset 的未知 key 兜底共用。
 */
export const DEFAULT_PRESET_KEY: PresetColorKey = 'mint'

/** 按 key 取预设（未知 key 回退默认预设「薄荷」——与无存储时的默认选择一致） */
export function findPreset(key: string): PresetTheme {
  return (
    PRESET_THEMES.find((p) => p.key === key) ??
    PRESET_THEMES.find((p) => p.key === DEFAULT_PRESET_KEY) ??
    PRESET_THEMES[0]
  )
}
