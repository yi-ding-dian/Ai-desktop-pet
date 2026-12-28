/**
 * 无边框窗口的通用拖动/缩放引擎（2026-10-18 窗口 UI 套件）。
 *
 * 背景：透明无边框窗口不能靠系统标题栏移动，也不该用 -webkit-app-region（设计文档 §5.1
 * 明确禁用）。渲染侧由 shared/ui 的 WindowTitleBar / WindowResizeHandles 采集手势，
 * 经 `frameless.move/resize` 上报；本模块按**发起消息的窗口**执行 setBounds。
 *
 * 设计要点：
 *  - IPC 只注册一次（main.ts 的 app ready 调 `initFramelessWindows()`），按 sender 找到窗口，
 *    未注册的窗口调用一律忽略（设置窗等原生标题栏窗口不受影响）；
 *  - 每个窗口一份状态（WeakMap）：是否可交互、工作区、变更回调、拖动起点；
 *  - 几何**只信请求值**（request-bounds 缓存），禁止把 getBounds 的舍入宽高回喂——
 *    fractional DPI 下会累积放大（历史 bug：按住边缘不动窗口自己往下跑）；
 *  - 拖动用"相对起点的累计位移"（每帧绝对值），缩放用渲染侧算出的绝对目标尺寸；
 *    目标未变时直接丢弃，断开"窗口变化 → pointermove → 再上报"的反馈环；
 *  - 程序化改变（折叠/展开动画）走 `applyFramelessBounds`，不触发 onBoundsChanged
 *    （业务记忆只在用户手势后更新）。
 */
import { BrowserWindow, ipcMain, screen } from 'electron'
import {
  IPC,
  type FramelessMovePayload,
  type FramelessResizePayload
} from '../ipc/channels'
import {
  moveFramelessRect,
  resizeFramelessRect,
  unionWorkAreas,
  type FramelessSizeLimits
} from './frameless-geometry'
import type { Rect } from './index'
import {
  applyRequestedBounds,
  clearRequestedBounds,
  noteRequestedBounds,
  readRequestedBounds
} from './request-bounds'

export interface FramelessOptions extends FramelessSizeLimits {
  /** 交互闸门：动画/折叠期间返回 false（拖动与缩放都忽略） */
  canInteract?: () => boolean
  /** 用户拖动/缩放后回调（程序化 setBounds 不触发；黑板用它写形态记忆 + 宠物讲台跟随） */
  onBoundsChanged?: (rect: Rect) => void
  /**
   * 本次手势第一次真实移动前回调（2026-12-26：最大化窗口拖动先复原成原矩形再跟随）：
   * 返回非空矩形则以它为拖动起点并立即应用，否则按原起点拖动。
   * info.origin 为手势起点的请求矩形（最大化时即铺满矩形），info.press 为按下时屏幕坐标（DIP，旧协议为 null）。
   */
  onMoveStart?: (info: { origin: Rect; press: { x: number; y: number } | null }) => Rect | null
  /** 自定义工作区查询（默认按目标矩形所在显示器） */
  workAreaFor?: (rect: Rect) => Rect
  /** 窗口创建时的初始请求矩形（只记账，不额外 setBounds） */
  initialBounds?: Rect
}

interface FramelessState {
  options: FramelessOptions
  /** 标题栏拖动的手势起点矩形（phase=start 快照；move 以它为基准算累计位移） */
  moveOrigin: Rect | null
  /** 本次手势是否已处理过首次真实移动（onMoveStart 只调一次） */
  movePrepared: boolean
  /** 本次手势按下时的屏幕坐标（DIP；旧渲染侧未提供时为 null） */
  pressPoint: { x: number; y: number } | null
}

const attached = new WeakMap<BrowserWindow, FramelessState>()
let ipcRegistered = false

/** 合帧中的最新拖动（2026-12-25：同一轮事件循环内多条 move 只处理最新一条） */
interface PendingMove {
  win: BrowserWindow
  state: FramelessState
  dx: number
  dy: number
}
let pendingMove: PendingMove | null = null
let moveFlushScheduled = false

/** 处理挂起的拖动帧：跨屏拖动按所有显示器 workArea 的并集夹取（连续不瞬移） */
function flushPendingMove(): void {
  moveFlushScheduled = false
  const move = pendingMove
  pendingMove = null
  if (!move) return
  const { win, state, dx, dy } = move
  if (win.isDestroyed() || isBlocked(state)) return
  const origin = state.moveOrigin
  if (!origin) return
  const rawTarget: Rect = {
    x: origin.x + dx,
    y: origin.y + dy,
    width: origin.width,
    height: origin.height
  }
  const wa = state.options.workAreaFor
    ? state.options.workAreaFor(rawTarget)
    : unionWorkAreas(screen.getAllDisplays().map((display) => display.workArea))
  const next = moveFramelessRect(origin, dx, dy, wa, state.options)
  if (!next) return
  // 带缓存宽高走 setBounds（不能用 setPosition：Windows 小数 DPI 下会每帧把窗口撑大）
  applyRequestedBounds(win, next)
  state.options.onBoundsChanged?.(next)
}

/** 注册通用拖动/缩放 IPC（main.ts app ready 调一次；幂等） */
export function initFramelessWindows(): void {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.on(IPC.WINDOW_CHROME_MOVE, (event, raw: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    const state = attached.get(win)
    if (!state || isBlocked(state)) return
    const payload = normalizeMovePayload(raw)
    if (!payload) return

    if (payload.phase === 'start') {
      // 新手势开始：丢掉上一手势残留在合帧队列里的帧
      if (pendingMove && pendingMove.win === win) pendingMove = null
      state.moveOrigin = { ...readRequestedBounds(win) }
      state.movePrepared = false
      state.pressPoint =
        typeof payload.screenX === 'number' &&
        typeof payload.screenY === 'number' &&
        Number.isFinite(payload.screenX) &&
        Number.isFinite(payload.screenY)
          ? { x: payload.screenX, y: payload.screenY }
          : null
      return
    }
    if (payload.phase === 'end') {
      // 先把挂起的最后一帧落下去（用松手时的最终位移），再清手势起点
      if (pendingMove !== null) {
        if (pendingMove.win === win && pendingMove.state === state) {
          pendingMove.dx = payload.dx
          pendingMove.dy = payload.dy
        }
        flushPendingMove()
      }
      state.moveOrigin = null
      return
    }
    // 防御：start 丢失（旧 preload/异常时序）时把当前矩形当起点并丢弃本帧——
    // 绝不能拿"已移动后的当前值"作基准迭代，否则每帧都按 dx 平移会形成跑飞
    if (!state.moveOrigin) {
      state.moveOrigin = { ...readRequestedBounds(win) }
      return
    }
    // 首次真实移动：最大值窗口先复原成普通矩形，再以复原矩形为起点跟随（仅点一下不触发）
    if (!state.movePrepared) {
      state.movePrepared = true
      const restored =
        state.options.onMoveStart?.({
          origin: { ...state.moveOrigin },
          press: state.pressPoint
        }) ?? null
      if (restored) {
        applyRequestedBounds(win, restored)
        state.moveOrigin = { ...restored }
        state.options.onBoundsChanged?.(restored)
      }
    }
    // 合帧：同一轮事件循环里的多条 move 只保留最新一条，主进程慢时不积压追赶
    pendingMove = { win, state, dx: payload.dx, dy: payload.dy }
    if (!moveFlushScheduled) {
      moveFlushScheduled = true
      setImmediate(flushPendingMove)
    }
  })

  ipcMain.on(IPC.WINDOW_CHROME_RESIZE, (event, raw: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    const state = attached.get(win)
    if (!state || isBlocked(state)) return
    const target = normalizeResizePayload(raw)
    if (!target) return
    const cur = readRequestedBounds(win)
    const wa = workAreaOf(state.options, cur)
    const next = resizeFramelessRect(cur, target, wa, state.options)
    if (!next) return // 目标与当前一致：不 setBounds（断开反馈环）
    applyRequestedBounds(win, next)
    state.options.onBoundsChanged?.(next)
  })
}

/**
 * 把窗口纳入通用拖动/缩放（黑板在 createBoardWindow 时调用）。返回 detach（窗口销毁时调）。
 */
export function attachFrameless(win: BrowserWindow, options: FramelessOptions): () => void {
  initFramelessWindows()
  if (options.initialBounds) noteRequestedBounds(win, options.initialBounds)
  const state: FramelessState = {
    options,
    moveOrigin: null,
    movePrepared: false,
    pressPoint: null
  }
  attached.set(win, state)

  const onClosed = (): void => {
    attached.delete(win)
    clearRequestedBounds(win)
  }
  win.once('closed', onClosed)

  return () => {
    win.removeListener('closed', onClosed)
    attached.delete(win)
    clearRequestedBounds(win)
  }
}

/** 读窗口最近一次请求矩形（业务域用它算讲台位/记忆，不直接 getBounds） */
export function framelessBounds(win: BrowserWindow): Rect {
  return readRequestedBounds(win)
}

/** 程序化写窗口矩形（动画/初始定位/静默归位）：记账 + setBounds，不触发 onBoundsChanged */
export function applyFramelessBounds(win: BrowserWindow, rect: Rect): void {
  applyRequestedBounds(win, rect)
}

/** 只记账不 setBounds（窗口构造时已按该矩形创建时用） */
export function noteFramelessBounds(win: BrowserWindow, rect: Rect): void {
  noteRequestedBounds(win, rect)
}

// ------------------------------------------------------------------ 内部

function isBlocked(state: FramelessState): boolean {
  return Boolean(state.options.canInteract && !state.options.canInteract())
}

function workAreaOf(options: FramelessOptions, rect: Rect): Rect {
  if (options.workAreaFor) return options.workAreaFor(rect)
  return screen.getDisplayMatching(rect).workArea
}

/** 校验拖动载荷（渲染侧异常/旧协议 → 忽略） */
function normalizeMovePayload(raw: unknown): FramelessMovePayload | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  if (v.phase !== 'start' && v.phase !== 'move' && v.phase !== 'end') return null
  if (typeof v.dx !== 'number' || !Number.isFinite(v.dx)) return null
  if (typeof v.dy !== 'number' || !Number.isFinite(v.dy)) return null
  const payload: FramelessMovePayload = { phase: v.phase, dx: v.dx, dy: v.dy }
  // 2026-12-28：透传按下时的屏幕坐标（之前漏了，最大化拖动复原拿不到 press 只能回旧位置）
  if (
    typeof v.screenX === 'number' &&
    Number.isFinite(v.screenX) &&
    typeof v.screenY === 'number' &&
    Number.isFinite(v.screenY)
  ) {
    payload.screenX = v.screenX
    payload.screenY = v.screenY
  }
  return payload
}

/** 校验缩放载荷 */
function normalizeResizePayload(raw: unknown): FramelessResizePayload | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  if (typeof v.width !== 'number' || !Number.isFinite(v.width)) return null
  if (typeof v.height !== 'number' || !Number.isFinite(v.height)) return null
  if (
    typeof v.left !== 'boolean' ||
    typeof v.right !== 'boolean' ||
    typeof v.top !== 'boolean' ||
    typeof v.bottom !== 'boolean'
  ) {
    return null
  }
  return {
    width: v.width,
    height: v.height,
    left: v.left,
    right: v.right,
    top: v.top,
    bottom: v.bottom
  }
}
