/**
 * 彩色 SVG 图标库（单文件集中管理——用户定稿："专门用一个文件存，后续在里面加就行了"）。
 *
 * 约定：
 *  - 每个图标 = 一个命名导出的函数组件（不吃主题变量——彩色矢量自带配色，深浅主题下均可读）；
 *  - 统一 viewBox "0 0 24 24"、圆润可爱风（圆头线帽/圆角转折、双色以上的平涂色块）；
 *  - size prop 化（边长 px，默认 16——菜单项内联尺寸）；className 透传便于定位微调；
 *  - 加新图标：照下面任一模板追加一个组件（纯 path/shape 手写，无外部素材），
 *    然后在用它的地方（如 electron/bubble 的菜单载荷 icon 名 → src/bubble 的注册表）登记即可。
 */
import type { ReactElement } from 'react'

/** 图标通用 props */
export interface PetIconProps {
  /** 边长（px；正方形 viewBox 等比缩放），默认 16 */
  size?: number
  /** 附加类名（外边距/定位微调用） */
  className?: string
}

/**
 * 教学（学士帽）：靛紫帽体 + 金色流苏。菜单"开始教学/结束"用。
 */
export function IconTeaching({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      {/* 帽板（菱形平顶，圆角转折） */}
      <path
        d="M12 4.2 L20.6 8.4 L12 12.6 L3.4 8.4 Z"
        fill="#6d5ef0"
        stroke="#6d5ef0"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      {/* 帽围（下方弧形帽檐） */}
      <path
        d="M7.2 10.8 V14.2 C7.2 15.8 9.4 17.2 12 17.2 C14.6 17.2 16.8 15.8 16.8 14.2 V10.8"
        fill="#8b7cf5"
        stroke="#8b7cf5"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* 流苏：穗绳 + 金色小穗球 */}
      <path
        d="M20.6 8.4 V12.6"
        stroke="#fbbf24"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="20.6" cy="13.8" r="1.5" fill="#fbbf24" />
    </svg>
  )
}

/**
 * 工作模式（聊天窗）：青绿窗框 + 三行对话 + 右下角强调圆点。菜单"工作模式"用。
 */
export function IconWork({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      {/* 窗框 */}
      <rect
        x="3.2"
        y="4.4"
        width="17.6"
        height="14"
        rx="3.4"
        fill="#2dd4bf"
        stroke="#2dd4bf"
        strokeWidth="1.2"
      />
      {/* 对话行 */}
      <g stroke="#ecfeff" strokeWidth="1.6" strokeLinecap="round">
        <line x1="7" y1="9" x2="17" y2="9" />
        <line x1="7" y1="12.2" x2="14.4" y2="12.2" />
        <line x1="7" y1="15.4" x2="11.8" y2="15.4" />
      </g>
      {/* 右下强调点 */}
      <circle cx="17.6" cy="15.4" r="1.5" fill="#fbbf24" />
    </svg>
  )
}

/**
 * 设置（齿轮）：天蓝齿轮体 + 圆头齿 + 浅色轴心。菜单"打开设置"用。
 */
export function IconSettings({ size = 16, className }: PetIconProps): ReactElement {
  /** 8 条轮齿（0/45/…/315°；从 r6.6 到 r10.2 的圆头短粗线——远看即齿轮、近看圆润可爱） */
  const teeth = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4
    return {
      x1: 12 + Math.cos(a) * 6.6,
      y1: 12 + Math.sin(a) * 6.6,
      x2: 12 + Math.cos(a) * 10.2,
      y2: 12 + Math.sin(a) * 10.2
    }
  })
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <g stroke="#38bdf8" strokeWidth="3" strokeLinecap="round">
        {teeth.map((t, i) => (
          <line key={i} x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2} />
        ))}
      </g>
      <circle cx="12" cy="12" r="6.4" fill="#38bdf8" />
      <circle cx="12" cy="12" r="2.4" fill="#e0f2fe" />
    </svg>
  )
}

/**
 * 清空（小扫帚）：木色手柄 + 琥珀刷头 + 捆扎带。菜单"清空聊天"用。
 */
export function IconBroom({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      {/* 手柄（从右上斜向左下） */}
      <path d="M19.4 4.6 L12.6 12.4" stroke="#c2854a" strokeWidth="2.2" strokeLinecap="round" />
      {/* 刷头（向左下展开的梯形） */}
      <path
        d="M11.2 11.8 L14.6 13.6 L10.6 20.8 C10 21.9 8.6 22.4 7.6 21.8 L5 20.2 C4 19.6 3.8 18.2 4.4 17.2 Z"
        fill="#f59e0b"
        stroke="#f59e0b"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      {/* 捆扎带（刷颈接口） */}
      <path d="M9.5 13.6 L12.9 15.4" stroke="#b45309" strokeWidth="1.6" strokeLinecap="round" />
      {/* 扬尘小点（"扫干净了"的灵动感） */}
      <circle cx="14.6" cy="17.6" r="0.9" fill="#fbbf24" />
      <circle cx="16.8" cy="20.4" r="0.7" fill="#fbbf24" />
    </svg>
  )
}

/**
 * 隐藏（弯月 + Zzz）：柔紫月亮 + 浅紫睡眠符号。菜单"隐藏"（把宠物收起来）用。
 */
export function IconSleep({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      {/* 弯月（大圆挖小圆的两段弧） */}
      <path
        d="M15.4 3.4 A8.2 8.2 0 1 0 15.4 20.6 A6.6 6.6 0 0 1 15.4 3.4 Z"
        fill="#8b5cf6"
        stroke="#8b5cf6"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      {/* Zzz：两枚大小递减的"Z"折线（圆头，超可爱） */}
      <path
        d="M17.4 5.6 h3.4 l-3.4 3.4 h3.4"
        stroke="#a78bfa"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M20.2 2.2 h2.2 l-2.2 2.2 h2.2"
        stroke="#c4b5fd"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/*
 * ------------------------------------------------ 设置导航 / 托盘菜单图标（2026-12-24）
 *
 * 彩色平涂、圆润可爱风（与上方菜单图标同一约定：不吃主题变量，深浅主题都可读）。
 */

/** LLM（模型）：紫粉双星光。设置导航「LLM」用。 */
export function IconLlm({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M9.6 3.6 L11.2 8.2 L15.8 9.8 L11.2 11.4 L9.6 16 L8 11.4 L3.4 9.8 L8 8.2 Z"
        fill="#a78bfa"
        stroke="#a78bfa"
        strokeWidth="1"
        strokeLinejoin="round"
      />
      <path
        d="M17.4 12.8 L18.4 15.9 L21.5 16.9 L18.4 17.9 L17.4 21 L16.4 17.9 L13.3 16.9 L16.4 15.9 Z"
        fill="#f472b6"
        stroke="#f472b6"
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 搜索：天蓝放大镜。设置导航「搜索」用。 */
export function IconSearch({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="10.4" cy="10.4" r="6" fill="#e0f2fe" stroke="#38bdf8" strokeWidth="2" />
      <line x1="14.8" y1="14.8" x2="20.2" y2="20.2" stroke="#0284c7" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  )
}

/** 文件：琥珀黄文件夹。设置导航「文件」用。 */
export function IconFiles({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M3.5 7.2 C3.5 6 4.5 5.2 5.7 5.2 H9.4 L11.2 7.4 H18.3 C19.5 7.4 20.5 8.4 20.5 9.6 V16.6 C20.5 17.8 19.5 18.8 18.3 18.8 H5.7 C4.5 18.8 3.5 17.8 3.5 16.6 Z"
        fill="#fbbf24"
        stroke="#f59e0b"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M3.7 10.4 H20.3" stroke="#fde68a" strokeWidth="1.5" />
    </svg>
  )
}

/** 任务：青绿勾选清单。设置导航「任务」用。 */
export function IconTask({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="4.2" y="4.2" width="15.6" height="15.6" rx="3.6" fill="#ccfbf1" stroke="#2dd4bf" strokeWidth="1.4" />
      <path
        d="M7.6 9.2 L9.2 10.8 L12 7.8"
        stroke="#0d9488"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line x1="13.6" y1="9.2" x2="16.8" y2="9.2" stroke="#14b8a6" strokeWidth="1.8" strokeLinecap="round" />
      <line x1="7.6" y1="14.2" x2="16.8" y2="14.2" stroke="#5eead4" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 宠物：粉色爪印。设置导航「宠物」/ 托盘「显示/隐藏宠物」用。 */
export function IconPetPaw({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <ellipse cx="12" cy="15.8" rx="4.6" ry="3.8" fill="#f472b6" />
      <ellipse cx="6.4" cy="11" rx="2" ry="2.6" transform="rotate(-20 6.4 11)" fill="#f9a8d4" />
      <ellipse cx="10.2" cy="7.4" rx="2" ry="2.7" fill="#f9a8d4" />
      <ellipse cx="14.6" cy="7.4" rx="2" ry="2.7" fill="#f9a8d4" />
      <ellipse cx="18.2" cy="11" rx="2" ry="2.6" transform="rotate(20 18.2 11)" fill="#f9a8d4" />
    </svg>
  )
}

/** 声音：橙色喇叭 + 声波。设置导航「声音」用。 */
export function IconVoice({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M4.2 9.6 H7.2 L11.8 5.8 V18.2 L7.2 14.4 H4.2 C3.4 14.4 2.8 13.8 2.8 13 V11 C2.8 10.2 3.4 9.6 4.2 9.6 Z"
        fill="#fb923c"
        stroke="#f97316"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M15.2 9 A4.4 4.4 0 0 1 15.2 15" stroke="#fdba74" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M18 6.8 A8 8 0 0 1 18 17.2" stroke="#fdba74" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 行为：绿色奔跑小人 + 动感线。设置导航「行为」用。 */
export function IconBehavior({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="14.6" cy="4.8" r="2.2" fill="#34d399" />
      <path
        d="M13.6 8 L10.8 12.2 L13.8 14.6 L12.4 19.6"
        stroke="#10b981"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M10.8 12.2 L6 11 M13.8 14.6 L18.4 13.2" stroke="#6ee7b7" strokeWidth="2" strokeLinecap="round" />
      <path d="M4 16.4 H7.4 M2.8 19.4 H6.2" stroke="#a7f3d0" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

/** 记忆：紫色书签。设置导航「记忆」用。 */
export function IconMemory({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M7 3.8 H17 C17.9 3.8 18.6 4.5 18.6 5.4 V20.2 L12 16.2 L5.4 20.2 V5.4 C5.4 4.5 6.1 3.8 7 3.8 Z"
        fill="#c084fc"
        stroke="#a855f7"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path d="M9.2 8 H14.8" stroke="#f5d0fe" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

/** 记忆本：蓝色笔记本 + 书脊 + 横线。设置导航「记忆本」用。 */
export function IconMemoryBook({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="4.6" y="3.4" width="14.8" height="17.2" rx="3" fill="#60a5fa" stroke="#3b82f6" strokeWidth="1.2" />
      <rect x="4.6" y="3.4" width="3.6" height="17.2" rx="1.8" fill="#93c5fd" />
      <path
        d="M10.4 8 H16.4 M10.4 11.2 H16.4 M10.4 14.4 H14.4"
        stroke="#eff6ff"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** 主题：粉色画板 + 四个彩色颜料点。设置导航「主题」用。 */
export function IconTheme({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M12 3.4 C6.8 3.4 3 7.2 3 12 C3 16.8 6.8 20.6 12 20.6 C13.4 20.6 14.4 19.6 14.4 18.2 C14.4 17.4 14 16.8 13.6 16.2 C13.2 15.6 13.6 14.8 14.4 14.8 H16 C19 14.8 21 12.6 21 9.8 C21 6.2 17 3.4 12 3.4 Z"
        fill="#f9a8d4"
        stroke="#ec4899"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="7.8" cy="10.4" r="1.4" fill="#fbbf24" />
      <circle cx="10.6" cy="7" r="1.4" fill="#38bdf8" />
      <circle cx="14.4" cy="7" r="1.4" fill="#34d399" />
      <circle cx="16.6" cy="10.6" r="1.4" fill="#a78bfa" />
    </svg>
  )
}

/** 关于：蓝色信息圆圈 i。设置导航「关于」用。 */
export function IconAbout({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="8.8" fill="#93c5fd" stroke="#3b82f6" strokeWidth="1.4" />
      <circle cx="12" cy="8.2" r="1.3" fill="#ffffff" />
      <path d="M12 11.2 V16.2" stroke="#ffffff" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/** 退出：红色门框 + 向右箭头。托盘菜单「退出」用。 */
export function IconExit({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M11.6 4.2 H6.2 C5.1 4.2 4.2 5.1 4.2 6.2 V17.8 C4.2 18.9 5.1 19.8 6.2 19.8 H11.6"
        stroke="#f87171"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <path d="M10.4 12 H20" stroke="#ef4444" strokeWidth="2.2" strokeLinecap="round" />
      <path
        d="M16.4 8.4 L20 12 L16.4 15.6"
        stroke="#ef4444"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/*
 * ------------------------------------------------------------------ 加新图标示范
 *
 * 例：加一个"麦克风"图标（说话/语音场景用）——
 *   export function IconMic({ size = 16, className }: PetIconProps): ReactElement {
 *     return (
 *       <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
 *            className={className} aria-hidden="true">
 *         <rect x="9.4" y="3.4" width="5.2" height="10" rx="2.6" fill="#f472b6" />
 *         <path d="M6.4 11.4 a5.6 5.6 0 0 0 11.2 0" stroke="#f472b6"
 *               strokeWidth="1.8" strokeLinecap="round" />
 *         <path d="M12 17 v3.2" stroke="#f472b6" strokeWidth="1.8" strokeLinecap="round" />
 *       </svg>
 *     )
 *   }
 *
 * 登记：使用方按"图标名 → 组件"映射（如 src/bubble/BubbleApp.tsx 的 ICONS 表）。
 */

/** MCP（插头/连接）：紫蓝插头 + 两脚。设置侧栏「MCP」分区用。 */
export function IconMcp({ size = 16, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M8.2 11.2 V6.6" stroke="#7c6cf2" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M15.8 11.2 V6.6" stroke="#7c6cf2" strokeWidth="1.8" strokeLinecap="round" />
      <path
        d="M5.8 11.2 H18.2 V13.4 C18.2 16.8 15.4 19.6 12 19.6 C8.6 19.6 5.8 16.8 5.8 13.4 Z"
        fill="#ddd6fe"
        stroke="#7c6cf2"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M12 19.6 V22" stroke="#a78bfa" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/*
 * ------------------------------------------------------------------ 文件浏览工具条图标
 * 2026-12-27 从 svn-git（src/client/ui/icons.tsx）移植，图形/配色保持一致（工作窗「文件」标签工具条用）。
 */

/** 修改（变更筛选）：蓝色左右箭头 + 紫色斜杠 */
export function IconDiff({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M8 7l-4 4 4 4M16 7l4 4-4 4" stroke="#58a6ff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13 4l-2 16" stroke="#a371f7" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 新增（变更筛选）：绿色圆 + 白加号 */
export function IconPlus({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="pet-ic-plus" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3fb950" />
          <stop offset="1" stopColor="#1a7f37" />
        </linearGradient>
      </defs>
      <circle cx="12" cy="12" r="10" fill="url(#pet-ic-plus)" />
      <path d="M12 7v10M7 12h10" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  )
}

/** 删除（变更筛选）：红色垃圾桶 */
export function IconClean({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="pet-ic-clean" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f85149" />
          <stop offset="1" stopColor="#b62324" />
        </linearGradient>
      </defs>
      <path d="M5 6h14l-1.2 14a2 2 0 0 1-2 1.8H8.2a2 2 0 0 1-2-1.8z" fill="url(#pet-ic-clean)" />
      <path d="M3.5 6h17" stroke="#b62324" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M9 2.8h6l1 3.2H8z" fill="#e0b25c" />
      <path d="M10 10.5v6M14 10.5v6" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 列表视图：蓝灰三横线 */
export function IconList({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" stroke="#58a6ff" strokeWidth="2.6" strokeLinecap="round" />
    </svg>
  )
}

/** 树视图：绿蓝分支结构 */
export function IconTree({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M6 3v10M6 13c0 4 8 3 8 7" stroke="#3fb950" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="6" cy="3" r="2.3" fill="#3fb950" />
      <circle cx="6" cy="14" r="2.3" fill="#58a6ff" />
      <circle cx="14" cy="20.5" r="2.3" fill="#e0b25c" />
    </svg>
  )
}

/** 浏览视图：紫蓝四宫格 */
export function IconGrid({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" fill="#58a6ff" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" fill="#a371f7" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" fill="#a371f7" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" fill="#58a6ff" />
    </svg>
  )
}

/** 刷新：蓝绿循环箭头 */
export function IconRefresh({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="pet-ic-refresh" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#58a6ff" />
          <stop offset="1" stopColor="#3fb950" />
        </linearGradient>
      </defs>
      <path d="M20 12a8 8 0 1 1-2.3-5.6" stroke="url(#pet-ic-refresh)" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M20 3.5v4h-4" stroke="#58a6ff" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  )
}

/** 打开文件夹：琥珀黄文件夹 */
export function IconFolder({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="pet-ic-folder" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f0c36d" />
          <stop offset="1" stopColor="#e8a13c" />
        </linearGradient>
      </defs>
      <path
        d="M3 5.5A1.5 1.5 0 0 1 4.5 4h5l2 2.5h8A1.5 1.5 0 0 1 21 8v10.5A1.5 1.5 0 0 1 19.5 20h-15A1.5 1.5 0 0 1 3 18.5z"
        fill="url(#pet-ic-folder)"
      />
    </svg>
  )
}

/** 回到根目录：绿色房子（移植自 svn-git） */
export function IconHome({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M4 11l8-7 8 7" stroke="#3fb950" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 10v10h12V10" stroke="#3fb950" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 20v-6h4v6" stroke="#3fb950" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** 显示隐藏文件（开）：绿色睁眼（移植自 svn-git） */
export function IconEye({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6S2.5 12 2.5 12z" stroke="#3fb950" strokeWidth="2" />
      <circle cx="12" cy="12" r="3" fill="#3fb950" />
    </svg>
  )
}

/** 隐藏文件（关）：灰色闭眼 + 下睫毛（移植自 svn-git） */
export function IconEyeClosed({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path d="M4 9.5 Q12 17 20 9.5" stroke="#8b949e" strokeWidth="2" strokeLinecap="round" />
      <path d="M8.5 12.8l-1.2 2M12 14v2.2M15.5 12.8l1.2 2" stroke="#8b949e" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

/** 编辑：紫色铅笔（移植自 svn-git；文件预览「编辑」按钮用） */
export function IconRename({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
      <path
        d="M4 20l1.3-4.3L15.5 5.5a2.1 2.1 0 0 1 3 3L8.3 18.7 4 20z"
        stroke="#a371f7"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M13.8 7.2l3 3" stroke="#a371f7" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 复制：双页（移植自 svn-git ui/icons.tsx；右键菜单「复制 / 复制完整路径」用） */
export function IconCopy({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      style={{ verticalAlign: 'middle', flexShrink: 0 }}
    >
      <rect x="8" y="8" width="12" height="12" rx="2" fill="#6e7681" />
      <rect x="4.5" y="4.5" width="11.5" height="11.5" rx="2" fill="#dbeafe" stroke="#58a6ff" strokeWidth="1.6" />
    </svg>
  )
}

/** 粘贴：剪贴板（浅蓝板 + 琥珀夹子 + 蓝线条；移植自 svn-git ui/icons.tsx） */
export function IconPaste({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      style={{ verticalAlign: 'middle', flexShrink: 0 }}
    >
      <path
        d="M9 4H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2"
        fill="#dbeafe"
        stroke="#58a6ff"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M9 12.5h6M9 16h4" stroke="#58a6ff" strokeWidth="1.6" strokeLinecap="round" />
      <rect x="9" y="2" width="6" height="4" rx="1.2" fill="#e0b25c" />
    </svg>
  )
}

/** 新建文件：蓝色文件页（移植自 svn-git ui/icons.tsx） */
export function IconFile({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      style={{ verticalAlign: 'middle', flexShrink: 0 }}
    >
      <path d="M6 3.5h8l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20V5a1.5 1.5 0 0 1 1-1.5z" fill="#58a6ff" />
      <path d="M14 3.5l4 4h-4z" fill="#dbeafe" />
      <path d="M8.5 12h7M8.5 15.5h7" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

/** 删除：红色垃圾桶（移植自 svn-git ui/icons.tsx；危险操作统一红色） */
export function IconTrash({ size = 14, className }: PetIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      style={{ verticalAlign: 'middle', flexShrink: 0 }}
    >
      <defs>
        <linearGradient id="pet-ic-trash" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f85149" />
          <stop offset="1" stopColor="#da3633" />
        </linearGradient>
      </defs>
      <path d="M8.5 3h7l.8 2H20v2H4V5h3.7z" fill="url(#pet-ic-trash)" />
      <path d="M6 8.2h12l-1 12A1.9 1.9 0 0 1 15.1 22H8.9A1.9 1.9 0 0 1 7 20.2z" fill="url(#pet-ic-trash)" />
      <path d="M10.2 11.5v7M13.8 11.5v7" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" opacity=".9" />
    </svg>
  )
}
