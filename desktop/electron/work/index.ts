/**
 * 工作模式域（2026-10-18）——独立聊天窗的生命周期 + 跨窗口中继。
 *
 * 职责边界：
 *  - 窗口：单例、无边框自绘（attachFrameless 提供拖动/四边缩放）、默认右侧居中；
 *    关闭 = 隐藏（保留记录与滚动位置），应用退出时才真正销毁；
 *  - 数据：宠物窗是唯一 WS 连接方。工作窗的发送/打断/历史请求经本域转发给宠物窗，
 *    宠物窗的对话镜像经本域转发回工作窗；
 *  - 可靠性：工作窗 `ready` 前缓冲事件（上限 500）；发送与历史请求用 requestId
 *    配对，8 秒超时；宠物窗重载/崩溃时拒绝所有在途请求并通知工作窗重新同步。
 *
 * 刻意不做：工作窗不连 WS、不管理会话、不改教学模式状态。
 */
import { app, BrowserWindow, Menu, ipcMain, screen, shell, type WebContents } from 'electron'
import { join } from 'node:path'
import {
  IPC_AGENT,
  IPC_WORK,
  WORK_TITLEBAR_HEIGHT,
  type AgentTaskDraftPayload,
  type WorkConversationDeletedPayload,
  type WorkConversationRenamedPayload,
  type WorkConversationsPayload,
  type WorkConversationsRequestPayload,
  type WorkDeleteConversationRequestPayload,
  type WorkHistoryPayload,
  type WorkHistoryRequestPayload,
  type WorkMirrorEvent,
  type WorkRenameConversationRequestPayload,
  type WorkSendRequestPayload,
  type WorkSendResultPayload
} from '../ipc/channels'
import { resolveAppIconImage } from '../app-icon'
import type { Rect } from '../window'
import { attachFrameless, applyFramelessBounds, framelessBounds } from '../window/frameless/frameless'
import { getTeachingMode } from '../teaching'
import { linuxOnlyWindowOptions } from '../platform'
import { runWorkFoldFx } from '../ball-animation'
import { getPetFollowWindow } from '../pet-follow'
import { WorkBrowser } from './browser'
import {
  WORK_EDGE_MARGIN,
  WORK_FOLD_DURATION_MS,
  WORK_MIN_HEIGHT,
  WORK_MIN_WIDTH,
  animateWorkBounds,
  clampWorkRect,
  defaultWorkRect,
  foldedWorkBounds
} from './geometry'
import { shrinkWorkRectForDrag } from './drag-shrink'
import { normalizeHistoryPayload, normalizeSendPayload } from './payload'
import { PetDock } from './pet-dock'

const isDev = !app.isPackaged

/** 发送/历史请求的等待上限（ms）：宠物窗崩溃/重载时不让 invoke 永久挂起 */
const REQUEST_TIMEOUT_MS = 8_000

/** 工作窗 ready 前的事件缓冲上限（条）；超出丢最旧 */
const EVENT_BUFFER_LIMIT = 500

const WORK_WINDOW_TITLE = '工作模式 · AI 桌面宠物'

// ------------------------------------------------------------------ 模块级状态（本域单例）

let workWin: BrowserWindow | null = null
/** 工作窗内嵌浏览器（每个窗口实例一个；窗口销毁时同步销毁所有标签页） */
let workBrowser: WorkBrowser | null = null
let petWin: BrowserWindow | null = null
/** 工作窗渲染侧是否已安装订阅（收到 `work:ready`）；此前事件进缓冲 */
let workReady = false
/** 工作窗形态记忆（本次运行内沿用，与黑板一致） */
let workRectOverride: Rect | null = null
/**
 * 折叠态（最小化 = 屏幕右缘中间的小角标，2026-10-20）：
 * 折叠期间窗口仍在、对话镜像照常，点角标恢复。展开矩形记在 foldedRect。
 */
let folded = false
let foldedRect: Rect | null = null
/** 常驻悬浮角标窗口（独立小窗，2026-12-26）：工作窗打开期间一直显示在屏幕边缘 */
let badgeWin: BrowserWindow | null = null
/** 角标拖动开始时的矩形 */
let badgeDrag: { start: Rect } | null = null
/** 角标最近一次松手吸附的停靠矩形（跨显隐沿用；不在任何屏幕工作区内时回退默认右缘） */
let badgeDock: Rect | null = null
/** 用户主动隐藏工作窗（× / Alt+F4 / 菜单关闭）：此时不显示角标，直到再次打开工作窗 */
let workWindowDismissed = false
// 角标窗显示的任务执行状态（2026-12-26；由 agent onState 推送）
let badgeTaskStatus: { running: boolean; waiting: boolean; failed: boolean } = {
  running: false,
  waiting: false,
  failed: false
}
/** 角标窗是否应显示（确保创建早于 ready-to-show 时不会误显示） */
let badgeVisibleWanted = false
/** 工作窗是否由「最小化」收起为角标（恢复时播展开特效；×/关闭为 false） */
let minimizedToBadge = false
/**
 * 展开特效期间程序化 win.hide() 的标记（2026-12-24）：
 * 隐藏是为了避免透明大窗逐帧 resize 露出黑色未重绘区；
 * win.on('hide') 看到它就直接返回，不当作用户/托盘隐藏（不重置折叠、不让宠物回位）。
 */
let unfoldingHide = false
/** 角标窗延迟预建的定时器（2026-12-28：工作窗首屏就绪后再建，避免首次打开同时加载第二个页面） */
let badgePrepareTimer: NodeJS.Timeout | null = null
/** 最大化前的矩形（null = 未最大化；2026-10-23） */
let maximizedFrom: Rect | null = null
/**
 * 全屏沉浸（2026-12-26）：Electron 的 setFullScreen 在本应用无边框/不可缩放窗口上只改渲染层视口、
 * 不真正调整 X11 窗口尺寸（窗口仍停在原位置原大小，内容被裁、输入框点不到），因此改为自管窗口矩形：
 * 铺满当前显示器 bounds + 临时置顶覆盖任务栏，退出恢复原矩形。
 */
let fullscreenActive = false
let fullscreenFrom: Rect | null = null
let petFullscreenVisible = false
/** 最大化前宠物所在矩形（还原时放回去；2026-10-23） */
let petMaximizeRestore: Rect | null = null
/** 退出流程（before-quit 置位）：不再拦截 close，避免最后一个窗口关不掉 */
let quitting = false
let ipcRegistered = false

/** 宠物落位（依附/回位/跟随），状态封装在同目录 pet-dock.ts */
const petDock = new PetDock(() => petWin, getTeachingMode)

/**
 * 拖动时宠物跟随节流（2026-12-25）：拖动每帧移动工作窗时不再每帧 setBounds 宠物窗
 * （透明+顶层+带形状的宠物窗每帧移动开销大），约 40ms 跟一次，松手后 timer 补最后一帧。
 */
const PET_FOLLOW_THROTTLE_MS = 40
let petFollowTimer: NodeJS.Timeout | null = null
let petFollowRect: Rect | null = null
let petFollowLastAt = 0

function clearPetFollowTimer(): void {
  if (petFollowTimer !== null) {
    clearTimeout(petFollowTimer)
    petFollowTimer = null
  }
  petFollowRect = null
}

function followPetThrottled(rect: Rect): void {
  petFollowRect = rect
  const now = Date.now()
  const wait = Math.max(0, PET_FOLLOW_THROTTLE_MS - (now - petFollowLastAt))
  if (wait <= 0) {
    if (petFollowTimer !== null) {
      clearTimeout(petFollowTimer)
      petFollowTimer = null
    }
    petFollowRect = null
    petFollowLastAt = now
    petDock.follow(rect)
    return
  }
  if (petFollowTimer === null) {
    petFollowTimer = setTimeout(() => {
      petFollowTimer = null
      const latest = petFollowRect
      petFollowRect = null
      if (latest !== null) {
        petFollowLastAt = Date.now()
        petDock.follow(latest)
      }
    }, wait)
  }
}

/** ready 前缓冲的镜像事件 */
let eventBuffer: WorkMirrorEvent[] = []

interface PendingSend {
  resolve: (result: WorkSendResultPayload) => void
  timer: NodeJS.Timeout
}

interface PendingHistory {
  resolve: (result: WorkHistoryPayload) => void
  timer: NodeJS.Timeout
}

interface PendingConversations {
  resolve: (result: WorkConversationsPayload) => void
  timer: NodeJS.Timeout
}

interface PendingRename {
  resolve: (result: WorkConversationRenamedPayload) => void
  timer: NodeJS.Timeout
}

interface PendingDelete {
  resolve: (result: WorkConversationDeletedPayload) => void
  timer: NodeJS.Timeout
}

const pendingSends = new Map<string, PendingSend>()
const pendingHistory = new Map<string, PendingHistory>()
const pendingConversations = new Map<string, PendingConversations>()
const pendingRenames = new Map<string, PendingRename>()
const pendingDeletes = new Map<string, PendingDelete>()

// ------------------------------------------------------------------ 小工具

function petAlive(): boolean {
  return petWin !== null && !petWin.isDestroyed()
}

function isWorkSender(sender: WebContents): boolean {
  return workWin !== null && !workWin.isDestroyed() && sender.id === workWin.webContents.id
}

function isBadgeSender(sender: WebContents): boolean {
  return (
    badgeWin !== null && !badgeWin.isDestroyed() && sender.id === badgeWin.webContents.id
  )
}

function isPetSender(sender: WebContents): boolean {
  const win = petWin
  if (win === null || win.isDestroyed()) return false
  return sender.id === win.webContents.id
}

function sendToPet(channel: string, payload?: unknown): void {
  const win = petWin
  if (win === null || win.isDestroyed()) return
  if (payload === undefined) win.webContents.send(channel)
  else win.webContents.send(channel, payload)
}

function sendToWork(channel: string, payload?: unknown): void {
  if (workWin === null || workWin.isDestroyed()) return
  if (payload === undefined) workWin.webContents.send(channel)
  else workWin.webContents.send(channel, payload)
}

/**
 * 其他域 → 工作窗的单向推送（2026-10-23，任务模式状态用）。
 *
 * 工作窗未打开/已销毁时静默丢弃——任务状态以内置 service 为真相源，
 * 面板挂载时用 agent:get-state 补拉，不依赖事件不丢。
 */
export function pushToWorkWindow(channel: string, payload?: unknown): void {
  sendToWork(channel, payload)
}

/** 通知点击后切到指定任务；工作窗未就绪时先缓存，ready 后补发。 */
let pendingFocusTaskId: string | null = null
export function focusTaskInWorkWindow(id: string): void {
  pendingFocusTaskId = id
  openWork()
  if (workReady) {
    sendToWork(IPC_AGENT.FOCUS_TASK, id)
    pendingFocusTaskId = null
  }
}

/**
 * 宠物窗带文件的消息 → 工作窗任务草稿（2026-10-25）。
 *
 * 工作窗未就绪时只缓存最后一份草稿：连续拖入多次以最后一份为准，
 * 避免工作窗启动期间堆一长串待执行任务。
 */
let pendingTaskDraft: AgentTaskDraftPayload | null = null
export function draftTaskInWorkWindow(draft: AgentTaskDraftPayload): void {
  pendingTaskDraft = draft
  openWork()
  if (workReady) {
    sendToWork(IPC_AGENT.TASK_DRAFT, draft)
    pendingTaskDraft = null
  }
}

/** 工作窗是否正在使用（可见、未最小化、未折叠）——宠物依附/自主行为抑制的依据；边缘动作也据此禁用 */
/** 工作窗是否处于最大化（此时宠物按桌面宠物规则贴边，不再固定依附窗口；2026-10-24） */
export function workWindowMaximized(): boolean {
  return maximizedFrom !== null
}

export function workWindowActive(): boolean {
  const win = workWin
  return (
    win !== null && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && !folded
  )
}

/** 宠物是否仍由工作窗停靠控制（供 main 判断是否禁用边缘吸附） */
export function isPetDockedToWork(): boolean {
  return petDock.isDocked()
}

/** 用户主动拖起宠物：解除工作窗停靠，允许拖到屏幕边吸附（2026-12-28） */
export function detachPetFromWork(): void {
  petDock.detach()
}

/**
 * 宠物跟随开关变化（2026-12-24）：由主进程在设置保存时调用。
 * 开启 → 工作窗显示且未折叠时立即贴到窗口左侧；关闭 → 宠物滑回原位。
 */
export function syncPetFollow(): void {
  const win = workWin
  if (win === null || win.isDestroyed() || quitting) return
  if (getPetFollowWindow()) {
    if (win.isVisible() && !folded) petDock.place(framelessBounds(win))
    return
  }
  petDock.returnHome(true)
}

/**
 * 广播工作窗状态：
 * - ``open`` = 窗口存在（隐藏期间仍为 true，对话镜像继续）；
 * - ``active`` = 可见且未最小化（宠物依附在工作窗左侧、自主行为暂停）。
 */
function notifyPresence(open: boolean): void {
  sendToPet(IPC_WORK.PRESENCE, { open, active: open && workWindowActive() })
}

/** 拒绝所有在途请求（宠物窗/工作窗不可用时调用） */
function rejectAll(reason: string): void {
  for (const [requestId, pending] of pendingSends) {
    clearTimeout(pending.timer)
    pending.resolve({ requestId, ok: false, reason })
    pendingSends.delete(requestId)
  }
  for (const [requestId, pending] of pendingHistory) {
    clearTimeout(pending.timer)
    pending.resolve({
      requestId,
      ok: false,
      reason,
      messages: [],
      bufferedEvents: []
    })
    pendingHistory.delete(requestId)
  }
  for (const [requestId, pending] of pendingConversations) {
    clearTimeout(pending.timer)
    pending.resolve({ requestId, ok: false, reason, items: [] })
    pendingConversations.delete(requestId)
  }
  for (const [requestId, pending] of pendingRenames) {
    clearTimeout(pending.timer)
    pending.resolve({ requestId, id: '', ok: false, reason })
    pendingRenames.delete(requestId)
  }
  for (const [requestId, pending] of pendingDeletes) {
    clearTimeout(pending.timer)
    pending.resolve({ requestId, id: '', ok: false, reason })
    pendingDeletes.delete(requestId)
  }
}

// ------------------------------------------------------------------ 折叠（最小化 = 右缘角标）

/**
 * 最小化 = 折叠到屏幕右缘中间的小角标（用户需求：像板书那样，不要桌面/任务栏图标）。
 * 语义与最小化一致：宠物滑步回原位、工作窗退出活跃态（宠物恢复输入框与自主行为）；
 * 窗口不 minimize，而是缓动成 24×140 角标：折叠期间置顶（工作窗常态 skipTaskbar，
 * 本来就没有任务栏图标），点角标恢复。
 */
function foldWork(): void {
  const win = workWin
  if (win === null || win.isDestroyed() || folded) return
  folded = true
  foldedRect = framelessBounds(win)
  console.log(`[work] 最小化 → 折叠为屏幕右缘角标（展开矩形 ${foldedRect.x},${foldedRect.y}）`)
  workBrowser?.setFolded(true)
  sendToWork(IPC_WORK.FOLDED, true)
  notifyPresence(true) // open=true；active=false（折叠不算活跃，宠物面恢复常态）
  win.setAlwaysOnTop(true)
  const wa = screen.getDisplayMatching(foldedRect).workArea
  const foldedBounds = foldedWorkBounds(wa)
  // 宠物回位（平滑移位动画）延后到这里：先让折叠特效拿到魔法球动画锁，
  // 否则立刻 busy 会把特效顶掉（宠物动画等锁空闲后自己开始）
  const moveToFold = (): Promise<void> => {
    petDock.returnHome()
    return animateWorkBounds(win, foldedBounds, WORK_FOLD_DURATION_MS, () => workWin === win)
  }
  // 折叠特效（2026-12-24）：光球在窗口中心凝聚 → 飞向右缘角标 → 爆散；
  // 特效不接管（开关关闭/动画占用）时退回普通缓动
  const playing = runWorkFoldFx({
    win,
    direction: 'fold',
    rect: foldedRect,
    foldedRect: foldedBounds,
    moveWindow: moveToFold
  })
  if (!playing) void moveToFold()
}

/** 展开：角标 → 折叠前的窗口矩形；宠物重新依附到工作窗左侧 */
function unfoldWork(): void {
  const win = workWin
  if (win === null || win.isDestroyed() || !folded) return
  folded = false
  const target = foldedRect ?? workRectOverride ?? defaultWorkRect(petWin)
  foldedRect = null
  console.log('[work] 点击折叠角标 → 展开工作窗')
  const foldedBounds = framelessBounds(win)
  win.setAlwaysOnTop(false)
  const wa = screen.getDisplayMatching(target).workArea
  const targetRect = clampWorkRect(target, wa)
  const finishUnfold = (): void => {
    if (workWin !== win || win.isDestroyed()) return
    notifyPresence(true)
    petDock.place(framelessBounds(win))
  }
  // 降级路径（不播特效）：原 180ms 缓动展开
  const animateUnfold = (): Promise<void> => {
    win.focus()
    workBrowser?.setFolded(false)
    sendToWork(IPC_WORK.FOLDED, false)
    return animateWorkBounds(win, targetRect, WORK_FOLD_DURATION_MS, () => workWin === win).then(
      finishUnfold
    )
  }
  // 特效路径（2026-12-24）：透明大窗逐帧 resize 会露出未重绘的黑色区域，
  // 所以光球起飞时先隐藏窗口 → 切回完整界面并直接设到目标矩形 → 等渲染完成，
  // 光球飞到目标位置时再显示窗口（revealUnfold）+ 释放爆闪
  const prepareUnfold = (): Promise<void> => {
    if (win.isDestroyed()) return Promise.resolve()
    // 标志保持到 revealUnfold：hide 事件若异步派发也不会被误当成托盘/用户隐藏
    unfoldingHide = true
    win.hide()
    workBrowser?.setFolded(false)
    sendToWork(IPC_WORK.FOLDED, false)
    applyFramelessBounds(win, targetRect)
    // 给渲染侧留出切完整界面后的首帧绘制（隐藏窗口仍渲染：backgroundThrottling=false）
    return new Promise((resolve) => setTimeout(resolve, 90))
  }
  const revealUnfold = (): void => {
    unfoldingHide = false
    if (win.isDestroyed()) return
    win.showInactive()
    win.focus()
    finishUnfold()
    // 部分窗管（实测 deepin/DDE）在无边框窗 show 后会把窗口重排到自身级联位置；
    // 稍后把目标矩形再写回一次（用户已重新折叠/全屏/销毁则跳过）
    setTimeout(() => {
      if (win.isDestroyed() || workWin !== win || folded || fullscreenActive) return
      applyFramelessBounds(win, targetRect)
    }, 140)
  }
  const playing = runWorkFoldFx({
    win,
    direction: 'unfold',
    rect: targetRect,
    foldedRect: foldedBounds,
    moveWindow: prepareUnfold,
    revealWindow: revealUnfold
  })
  if (!playing) void animateUnfold()
}

/**
 * 清掉折叠态（隐藏/销毁/退出）：不播动画，直接复位窗口属性与渲染态。
 * 隐藏时先把窗口矩形还原成展开矩形——否则下次 show 会以 24×140 的小条出现。
 */
function resetFoldedState(win: BrowserWindow, restoreBounds: boolean): void {
  if (!folded) return
  folded = false
  const rect = foldedRect
  foldedRect = null
  workBrowser?.setFolded(false)
  sendToWork(IPC_WORK.FOLDED, false)
  if (win.isDestroyed()) return
  win.setAlwaysOnTop(false)
  if (restoreBounds && rect !== null) {
    const wa = screen.getDisplayMatching(rect).workArea
    applyFramelessBounds(win, clampWorkRect(rect, wa))
  }
}

/** 角标默认/记忆位置：优先上次吸附位置（仍在某块屏幕工作区内），否则贴工作窗所在屏幕右缘居中 */
function defaultBadgeBounds(): Rect {
  if (badgeDock) {
    const wa = screen.getDisplayMatching(badgeDock).workArea
    if (
      badgeDock.x >= wa.x &&
      badgeDock.x + badgeDock.width <= wa.x + wa.width &&
      badgeDock.y >= wa.y &&
      badgeDock.y + badgeDock.height <= wa.y + wa.height
    ) {
      return badgeDock
    }
  }
  const anchor = workWin !== null && !workWin.isDestroyed() ? workWin : petWin
  const wa =
    anchor !== null && !anchor.isDestroyed()
      ? screen.getDisplayMatching(anchor.getBounds()).workArea
      : screen.getPrimaryDisplay().workArea
  return foldedWorkBounds(wa)
}

function createWorkBadgeWindow(): BrowserWindow {
  const bounds = defaultBadgeBounds()
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    title: '工作角标',
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    show: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    ...linuxOnlyWindowOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  badgeWin = win
  win.setMenu(null)
  win.setAlwaysOnTop(true)
  win.on('page-title-updated', (event) => event.preventDefault())
  win.on('closed', () => {
    if (badgeWin === win) badgeWin = null
  })
  win.webContents.on('did-finish-load', () => {
    if (badgeWin === win && !win.isDestroyed()) {
      win.webContents.send(IPC_WORK.BADGE_STATUS, badgeTaskStatus)
    }
  })
  loadWorkPage(win, true)
  win.once('ready-to-show', () => {
    if (badgeWin !== win || win.isDestroyed()) return
    if (badgeVisibleWanted) win.showInactive()
  })
  return win
}

/** 提前创建角标窗（先隐藏）：最小化/恢复特效需要角标窗已加载完成 */
function prepareWorkBadge(): BrowserWindow {
  if (badgeWin !== null && !badgeWin.isDestroyed()) return badgeWin
  return createWorkBadgeWindow()
}

/** 工作窗打开/显示时同步显示常驻角标（不抢焦点） */
function showWorkBadge(): void {
  if (quitting) return
  badgeVisibleWanted = true
  const win =
    badgeWin !== null && !badgeWin.isDestroyed() ? badgeWin : createWorkBadgeWindow()
  if (win.isDestroyed()) return
  win.setBounds(defaultBadgeBounds())
  if (!win.isVisible()) win.showInactive()
}

/** 任务状态变化 → 同步给角标窗（running/preparing/queued/waiting 视为执行中；waiting 用琥珀色；failed 红色抖动） */
export function pushTaskStatusToWorkBadge(status: string | null): void {
  const running =
    status === 'running' ||
    status === 'preparing' ||
    status === 'queued' ||
    status === 'waiting'
  const waiting = status === 'waiting'
  // 出错（失败）角标变红并左右跳动提示；重试后状态切走自动恢复（2026-12-29）
  const failed = status === 'failed'
  badgeTaskStatus = { running, waiting, failed }
  if (badgeWin !== null && !badgeWin.isDestroyed()) {
    badgeWin.webContents.send(IPC_WORK.BADGE_STATUS, badgeTaskStatus)
  }
}

function hideWorkBadge(): void {
  badgeVisibleWanted = false
  const win = badgeWin
  if (win !== null && !win.isDestroyed() && win.isVisible()) win.hide()
}

function destroyWorkBadge(): void {
  const win = badgeWin
  badgeWin = null
  if (win !== null && !win.isDestroyed()) win.destroy()
}

// ------------------------------------------------------------------ 窗口生命周期

function createWorkWindow(): BrowserWindow {
  const initial = workRectOverride ?? defaultWorkRect(petWin)
  const win = new BrowserWindow({
    // 任务栏图标：与托盘、通知共用兔子图标（2026-10-21）
    icon: resolveAppIconImage(),
    x: initial.x,
    y: initial.y,
    width: initial.width,
    height: initial.height,
    title: WORK_WINDOW_TITLE,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    show: false,
    minimizable: true,
    maximizable: false,
    resizable: false,
    movable: false,
    alwaysOnTop: false,
    // 2026-10-24 用户改口：工作窗需要在任务栏有图标（最大化后能从任务栏找回）。
    // 此前的"不进任务栏"定稿作废。
    skipTaskbar: false,
    ...linuxOnlyWindowOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 隐藏/被遮挡时仍要继续接收镜像并刷新（不能用默认节流）
      backgroundThrottling: false
    }
  })
  workWin = win
  workReady = false
  eventBuffer = []
  workBrowser?.destroy()
  workBrowser = new WorkBrowser(win)

  // 标题权威在主进程（同设置窗）：渲染页 <title> 不覆盖契约文案
  win.on('page-title-updated', (event) => event.preventDefault())
  win.setMenu(null)

  // 外链走系统浏览器；其余新窗口拒绝
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 正文 Markdown 里的链接默认是同一窗口跳转——拦下来交给系统浏览器，防止聊天窗被导航走
  win.webContents.on('will-navigate', (event, url) => {
    if (url === win.webContents.getURL()) return
    event.preventDefault()
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
  })

  if (isDev) {
    win.webContents.on('console-message', (_event, _level, message) => {
      console.log(`[work-renderer] ${message}`)
    })
  }

  // 无边框引擎：拖动标题栏 + 四边/四角缩放；形态记忆只由用户手势更新
  attachFrameless(win, {
    initialBounds: initial,
    minWidth: WORK_MIN_WIDTH,
    minHeight: WORK_MIN_HEIGHT,
    edgeMargin: WORK_EDGE_MARGIN,
    // 2026-12-26：最大化铺满工作区时会被夹取逻辑钉死拖不动，第一次真实拖动先复原成原矩形，
    // 并按按下时的指针位置重新定位（保持指针在标题栏上的相对横向位置 + 标题栏内纵向偏移）
    onMoveStart: ({ origin, press }) => {
      if (fullscreenActive) return null
      const saved = leaveMaximized()
      if (!saved) return null
      // 2026-12-28：拖动最大化窗口意味着要移动位置，超过工作区 75% 宽/高时等比缩小到 75% 内
      const wa = screen.getDisplayMatching(origin).workArea
      const target = shrinkWorkRectForDrag(saved, wa)
      const shrunk = target.width !== saved.width || target.height !== saved.height
      let rect = target
      if (press && origin.width > 0) {
        const ratio = Math.min(1, Math.max(0, (press.x - origin.x) / origin.width))
        const grabY = Math.min(WORK_TITLEBAR_HEIGHT, Math.max(0, press.y - origin.y))
        rect = {
          x: Math.round(press.x - ratio * target.width),
          y: Math.round(press.y - grabY),
          width: target.width,
          height: target.height
        }
      }
      // 窗口比最大化前更小：宠物不再回旧位置，改为贴到新窗口左侧
      if (shrunk) petMaximizeRestore = null
      restorePetFromMaximized(rect)
      sendMaximizedState()
      return rect
    },
    onBoundsChanged: (rect) => {
      // 全屏切换期间程序化改窗口矩形：不要把全屏尺寸写成窗口记忆/复原目标
      if (fullscreenActive) return
      workRectOverride = rect
      // 用户在最大化状态下拖动/缩放：视为退出最大化，复原目标随之失效
      if (maximizedFrom) {
        maximizedFrom = null
        sendMaximizedState()
      }
      // 用户拖动/缩放工作窗：宠物跟到新的左缘（拖动时节流，避免每帧移动透明宠物窗）
      followPetThrottled(rect)
    }
  })

  // 显示 = 宠物依附到左侧；隐藏/最小化 = 滑步回原位（退出流程除外）
  win.on('show', () => {
    if (workWin !== win || quitting) return
    notifyPresence(true)
    petDock.place(framelessBounds(win))
  })
  // 角标显隐跟随工作窗焦点（2026-12-26）：聚焦时隐藏，失焦被其他窗口挡住时显示
  win.on('focus', () => {
    if (workWin === win) hideWorkBadge()
  })
  win.on('blur', () => {
    if (workWin !== win || quitting || folded || unfoldingHide || workWindowDismissed) return
    if (!win.isVisible() || win.isMinimized()) return
    showWorkBadge()
  })
  win.on('hide', () => {
    if (workWin !== win || quitting || unfoldingHide) return
    // 折叠态被隐藏（托盘/外部调用）：先复位折叠并还原展开矩形，下次打开才是正常窗口
    resetFoldedState(win, true)
    notifyPresence(true)
    petDock.returnHome()
  })
  win.on('minimize', () => {
    if (workWin !== win || quitting) return
    notifyPresence(true)
    petDock.returnHome()
  })
  win.on('restore', () => {
    if (workWin !== win || quitting) return
    notifyPresence(true)
    petDock.place(framelessBounds(win))
  })

  // 关闭 = 隐藏（保留聊天记录）；退出流程（before-quit）放行
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    workWindowDismissed = true
    minimizedToBadge = false
    hideWorkBadge()
    win.hide()
  })

  win.on('closed', () => {
    const tracked = workWin === win
    if (!tracked) return
    resetFoldedState(win, false)
    workWin = null
    workReady = false
    eventBuffer = []
    workBrowser?.destroy()
    workBrowser = null
    rejectAll('work-window-closed')
    hideWorkBadge()
    notifyPresence(false)
    if (!quitting) petDock.returnHome()
  })

  win.on('ready-to-show', () => {
    // 创建时已先占位显示（透明窗 + 内联骨架），这里只兜底尚未显示的窗口
    if (!win.isDestroyed() && !win.isVisible()) win.show()
    // 2026-12-28：角标窗延到首屏就绪后再预建，避免首次打开工作窗时同时加载第二个 work 页面
    if (badgePrepareTimer !== null) clearTimeout(badgePrepareTimer)
    badgePrepareTimer = setTimeout(() => {
      badgePrepareTimer = null
      if (workWin === win && !win.isDestroyed()) prepareWorkBadge()
    }, 800)
  })

  const fail = (reason: string): void => {
    if (workWin !== win) return
    console.warn(`[work] 工作窗异常（${reason}）→ 销毁，下次打开重建`)
    workWin = null
    workReady = false
    eventBuffer = []
    workBrowser?.destroy()
    workBrowser = null
    rejectAll('work-window-failed')
    hideWorkBadge()
    notifyPresence(false)
    if (!quitting) petDock.returnHome()
    if (!win.isDestroyed()) win.destroy()
  }
  win.webContents.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return
    fail(`did-fail-load ${code} ${desc} ${url}`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    fail(`render-process-gone ${details.reason}`)
  })

  loadWorkPage(win)
  // 2026-12-28：不等页面脚本全部加载完才出窗——先显示窗口（HTML 内联骨架占位，React 加载完接管），
  // 避免 dev 首次加载 158 个模块期间窗口一直不出现；角标窗改由 ready-to-show 后延时预建
  win.show()
  console.log(`[work] 工作窗已创建（${initial.width}x${initial.height} @ ${initial.x},${initial.y}）`)
  return win
}

/** dev 走渲染服务器（同目录 work.html），生产走打包产物 */
function loadWorkPage(win: BrowserWindow, badge = false): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (isDev && devUrl) {
    try {
      const url = new URL('work.html', devUrl)
      if (badge) url.searchParams.set('badge', '1')
      void win.loadURL(url.toString())
      return
    } catch (err) {
      console.warn(`[work] ELECTRON_RENDERER_URL 非法（${devUrl}），回退 loadFile：`, err)
    }
  }
  void win.loadFile(
    join(__dirname, '../renderer/work.html'),
    badge ? { query: { badge: '1' } } : undefined
  )
}

/** 最小化：飞球从工作窗中心飞到角标位置；工作窗隐藏、角标显示（2026-12-26） */
function minimizeWorkToBadge(): void {
  const win = workWin
  if (win === null || win.isDestroyed()) return
  workWindowDismissed = false
  minimizedToBadge = true
  const rect = framelessBounds(win)
  const badgeBounds = defaultBadgeBounds()
  const moveWindow = (): Promise<void> => {
    if (workWin !== win || win.isDestroyed()) return Promise.resolve()
    win.hide()
    const badge = badgeWin
    if (badge !== null && !badge.isDestroyed()) {
      badge.setBounds(badgeBounds)
      badgeVisibleWanted = true
      if (!badge.isVisible()) badge.showInactive()
    } else {
      showWorkBadge()
    }
    return Promise.resolve()
  }
  const playing = runWorkFoldFx({
    win,
    direction: 'fold',
    rect,
    foldedRect: badgeBounds,
    moveWindow
  })
  if (!playing) void moveWindow()
}

/** 从角标恢复工作窗：飞球从角标飞到工作窗目标矩形，抵达时显示工作窗并隐藏角标 */
function restoreWorkFromBadge(win: BrowserWindow): void {
  minimizedToBadge = false
  const targetRect = framelessBounds(win)
  const reveal = (): void => {
    hideWorkBadge()
    if (win.isDestroyed()) return
    win.show()
    win.focus()
    notifyPresence(true)
  }
  const badge = badgeWin
  if (badge === null || badge.isDestroyed() || !badge.isVisible()) {
    reveal()
    return
  }
  const badgeRect = badge.getBounds()
  const playing = runWorkFoldFx({
    win,
    direction: 'unfold',
    rect: targetRect,
    foldedRect: badgeRect,
    moveWindow: () => Promise.resolve(),
    revealWindow: reveal
  })
  if (!playing) reveal()
}

/** 打开工作窗（单例：已存在则还原 + 聚焦；折叠态则先展开回原窗口） */
export function openWork(): void {
  workWindowDismissed = false
  const existing = workWin
  if (existing !== null && !existing.isDestroyed()) {
    if (folded) {
      console.log('[work] 折叠态下请求打开 → 展开回原窗口')
      unfoldWork()
      hideWorkBadge()
      return
    }
    if (minimizedToBadge && !existing.isVisible()) {
      restoreWorkFromBadge(existing)
      return
    }
    // 本来就在显示：show() 不会再触发依附，需要手动补（用户可能已把宠物拖走）
    const alreadyVisible = existing.isVisible() && !existing.isMinimized()
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    notifyPresence(true)
    if (alreadyVisible) petDock.place(framelessBounds(existing))
    if (existing.isFocused()) hideWorkBadge()
    return
  }
  createWorkWindow()
  notifyPresence(true)
}

/** 应用退出清理（will-quit） */
/** 最大化 ⇄ 复原：填充当前显示器工作区，复原回到保存的矩形（无边框自绘，不用系统最大化） */
function sendMaximizedState(): void {
  sendToWork(IPC_WORK.MAXIMIZED, maximizedFrom !== null)
}

/** 退出最大化状态并取出应恢复的矩形（不做窗口/宠物动作；不在最大化态返回 null） */
function leaveMaximized(): Rect | null {
  if (!maximizedFrom) return null
  const rect = maximizedFrom
  maximizedFrom = null
  return rect
}

/** 宠物回到最大化前的位置（rect 为窗口复原后的矩形；无记忆时贴到 rect 左侧） */
function restorePetFromMaximized(rect: Rect): void {
  const pet = petWin
  const restore = petMaximizeRestore
  // 最大化期间用户拖起过宠物（已脱离工作窗停靠）：不再拉回旧位置；
  // 开启跟随时重新吸附到工作窗左侧（2026-12-28）
  if (restore !== null && (petDock.isDocked() || !getPetFollowWindow())) {
    if (pet && !pet.isDestroyed()) {
      pet.setBounds(restore)
      if (pet.isVisible()) pet.moveTop()
    }
    petMaximizeRestore = null
    return
  }
  petMaximizeRestore = null
  petDock.place(rect)
}

function toggleMaximize(): void {
  const win = workWin
  if (win === null || win.isDestroyed()) return
  if (folded) unfoldWork()
  if (maximizedFrom) {
    const rect = leaveMaximized()
    if (rect) {
      restorePetFromMaximized(rect)
      applyFramelessBounds(win, rect)
      sendMaximizedState()
    }
    return
  }
  maximizedFrom = framelessBounds(win)
  const wa = screen.getDisplayMatching(win.getBounds()).workArea
  const pet = petWin
  if (pet && !pet.isDestroyed() && pet.isVisible()) {
    petMaximizeRestore = pet.getBounds()
  }
  const rect = { x: wa.x, y: wa.y, width: wa.width, height: wa.height }
  applyFramelessBounds(win, rect)
  // 最大化后宠物按“桌面宠物左缘吸附”落位（窗口贴 wa.x，渲染侧切左边缘姿态）；
  // 之后可自由拖动，拖到任意屏幕边都会吸附（最大化期间不屏蔽边缘逻辑）
  const size = petDock.size()
  petDock.placeAt({ x: wa.x, y: wa.y + Math.round((wa.height - size.height) / 2) })
  // 窗口铺满后可能盖住宠物（例如用户关过「置顶」）：显式提到最上层
  if (pet && !pet.isDestroyed() && pet.isVisible()) pet.moveTop()
  sendMaximizedState()
}

function exitWorkFullscreen(win: BrowserWindow, focus: boolean): void {
  if (!fullscreenActive) return
  fullscreenActive = false
  const restore = fullscreenFrom
  fullscreenFrom = null
  win.setAlwaysOnTop(false)
  if (restore) applyFramelessBounds(win, restore)
  const pet = petWin
  if (petFullscreenVisible && pet !== null && !pet.isDestroyed()) {
    pet.showInactive()
    petDock.place(restore ?? framelessBounds(win))
  }
  petFullscreenVisible = false
  sendToWork(IPC_WORK.FULLSCREEN, false)
  if (focus) win.focus()
}

/** 折叠角标松手吸附到屏幕最近的边（上下左右，留 8px 边距），沿边位置保持并夹回屏幕 */
function snapFoldedRect(rect: Rect, wa: Rect): Rect {
  const margin = 8
  const clamp = (v: number, lo: number, hi: number): number =>
    Math.min(Math.max(v, lo), Math.max(lo, hi))
  const dLeft = rect.x - wa.x
  const dRight = wa.x + wa.width - (rect.x + rect.width)
  const dTop = rect.y - wa.y
  const dBottom = wa.y + wa.height - (rect.y + rect.height)
  const min = Math.min(dLeft, dRight, dTop, dBottom)
  if (min === dLeft || min === dRight) {
    const x = min === dLeft ? wa.x + margin : wa.x + wa.width - rect.width - margin
    const y = clamp(rect.y, wa.y + margin, wa.y + wa.height - rect.height - margin)
    return { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height }
  }
  const y = min === dTop ? wa.y + margin : wa.y + wa.height - rect.height - margin
  const x = clamp(rect.x, wa.x + margin, wa.x + wa.width - rect.width - margin)
  return { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height }
}

function toggleFullscreen(): void {
  const win = workWin
  if (win === null || win.isDestroyed()) return
  if (folded) unfoldWork()
  if (fullscreenActive) {
    exitWorkFullscreen(win, true)
    return
  }
  fullscreenActive = true
  fullscreenFrom = framelessBounds(win)
  const pet = petWin
  petFullscreenVisible = pet !== null && !pet.isDestroyed() && pet.isVisible()
  if (petFullscreenVisible && pet !== null) pet.hide()
  // 用当前显示器完整 bounds（含任务栏区域）；临时置顶避免桌面面板盖住底部输入框
  const display = screen.getDisplayMatching(win.getBounds())
  const bounds = display.bounds
  win.setAlwaysOnTop(true)
  applyFramelessBounds(win, {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height
  })
  sendToWork(IPC_WORK.FULLSCREEN, true)
  win.focus()
}

export function destroyWork(): void {
  if (badgePrepareTimer !== null) {
    clearTimeout(badgePrepareTimer)
    badgePrepareTimer = null
  }
  destroyWorkBadge()
  badgeDrag = null
  badgeDock = null
  workWindowDismissed = false
  badgeVisibleWanted = false
  minimizedToBadge = false
  maximizedFrom = null
  fullscreenActive = false
  fullscreenFrom = null
  petFullscreenVisible = false
  petMaximizeRestore = null
  quitting = true
  const win = workWin
  workWin = null
  folded = false
  foldedRect = null
  workReady = false
  eventBuffer = []
  workBrowser?.destroy()
  workBrowser = null
  clearPetFollowTimer()
  petDock.reset()
  rejectAll('app-quit')
  notifyPresence(false)
  if (win !== null && !win.isDestroyed()) win.destroy()
}

// ------------------------------------------------------------------ 入站校验

// ------------------------------------------------------------------ IPC 接线

/** 注册工作模式 IPC（main.ts 在 app ready 后调用一次） */
export function initWork(pet: BrowserWindow): void {
  petWin = pet
  if (ipcRegistered) return
  ipcRegistered = true

  // 退出流程：放行 close（否则“最后一个窗口永远隐藏 → will-quit 不触发”）
  app.once('before-quit', () => {
    quitting = true
  })

  // 宠物窗重载：重新告知工作窗存在，并让工作窗清空旧记录、重新拉历史
  pet.webContents.on('did-finish-load', () => {
    if (workWin === null || workWin.isDestroyed()) return
    notifyPresence(true)
    sendToWork(IPC_WORK.PET_READY)
  })
  // 重载开始即拒绝在途请求：宠物面的监听会先失效，晚回的结果不可信
  pet.webContents.on('did-start-loading', () => {
    rejectAll('pet-window-reloading')
  })
  pet.webContents.on('render-process-gone', () => {
    rejectAll('pet-window-gone')
  })
  pet.on('closed', () => {
    rejectAll('pet-window-closed')
  })

  // 打开：托盘/右键/关键词/渲染面共用；幂等，不做 sender 过滤
  ipcMain.on(IPC_WORK.OPEN, () => {
    openWork()
  })

  ipcMain.handle(IPC_WORK.GET_PRESENCE, () => ({
    open: workWin !== null && !workWin.isDestroyed(),
    active: workWindowActive()
  }))

  ipcMain.on(IPC_WORK.HIDE, (event) => {
    if (!isWorkSender(event.sender)) return
    workWindowDismissed = true
    minimizedToBadge = false
    hideWorkBadge()
    workWin?.hide()
  })

  // 最小化：飞球特效收起为角标（工作窗隐藏、角标保留）；点角标通过 work:open 播放展开特效恢复
  ipcMain.on(IPC_WORK.MINIMIZE, (event) => {
    if (!isWorkSender(event.sender)) return
    minimizeWorkToBadge()
  })

  ipcMain.on(IPC_WORK.MAXIMIZE_TOGGLE, (event) => {
    if (!isWorkSender(event.sender)) return
    toggleMaximize()
  })

  ipcMain.on(IPC_WORK.FULLSCREEN_TOGGLE, (event) => {
    if (!isWorkSender(event.sender)) return
    toggleFullscreen()
  })

  ipcMain.handle(IPC_WORK.IS_FULLSCREEN, (event) => {
    if (!isWorkSender(event.sender)) return false
    return fullscreenActive
  })

  // 常驻角标拖动：移动角标小窗；松手吸附到所在屏幕最近的边（上下左右），停靠位置记住
  ipcMain.on(IPC_WORK.BADGE_MOVE, (event, raw: unknown) => {
    if (!isBadgeSender(event.sender)) return
    const win = badgeWin
    if (win === null || win.isDestroyed()) return
    const payload = (raw ?? {}) as { phase?: unknown; dx?: unknown; dy?: unknown }
    const phase = String(payload.phase ?? '')
    const dx = Number(payload.dx ?? 0)
    const dy = Number(payload.dy ?? 0)
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
    if (phase === 'start') {
      badgeDrag = { start: win.getBounds() }
      return
    }
    if (!badgeDrag) badgeDrag = { start: win.getBounds() }
    if (phase === 'move') {
      const start = badgeDrag.start
      const candidate: Rect = {
        x: start.x + dx,
        y: start.y + dy,
        width: start.width,
        height: start.height
      }
      const wa = screen.getDisplayMatching(candidate).workArea
      const x = Math.min(Math.max(Math.round(candidate.x), wa.x), wa.x + wa.width - start.width)
      const y = Math.min(Math.max(Math.round(candidate.y), wa.y), wa.y + wa.height - start.height)
      win.setBounds({ x, y, width: start.width, height: start.height })
      return
    }
    if (phase === 'end') {
      const rect = win.getBounds()
      const wa = screen.getDisplayMatching(rect).workArea
      const snapped = snapFoldedRect(rect, wa)
      badgeDock = snapped
      win.setBounds(snapped)
      badgeDrag = null
    }
  })

  // 角标右键菜单：打开工作窗 / 关闭工作窗（关闭同时隐藏角标）
  ipcMain.on(IPC_WORK.BADGE_MENU, (event) => {
    if (!isBadgeSender(event.sender)) return
    const win = badgeWin
    if (win === null || win.isDestroyed()) return
    const menu = Menu.buildFromTemplate([
      {
        label: '打开',
        click: () => openWork()
      },
      {
        label: '关闭',
        click: () => {
          workWindowDismissed = true
          minimizedToBadge = false
          hideWorkBadge()
          workWin?.hide()
        }
      }
    ])
    menu.popup({ window: win })
  })

  ipcMain.handle(IPC_WORK.BADGE_STATUS_GET, (event) => {
    if (!isBadgeSender(event.sender)) return { running: false, waiting: false }
    return badgeTaskStatus
  })

  ipcMain.handle(IPC_WORK.IS_MAXIMIZED, (event) => {
    if (!isWorkSender(event.sender)) return false
    return maximizedFrom !== null
  })

  ipcMain.on(IPC_WORK.UNFOLD, (event) => {
    if (!isWorkSender(event.sender)) return
    unfoldWork()
  })

  ipcMain.on(IPC_WORK.READY, (event) => {
    if (!isWorkSender(event.sender)) return
    workReady = true
    const buffered = eventBuffer
    eventBuffer = []
    for (const item of buffered) sendToWork(IPC_WORK.EVENT, item)
    // 渲染面重载后浏览器标签状态需要补发（视图仍在主进程活着）
    workBrowser?.sendState()
    // 折叠态也要补发：页面重载时角标 UI 才不会丢
    sendToWork(IPC_WORK.FOLDED, folded)
    if (pendingFocusTaskId !== null) {
      sendToWork(IPC_AGENT.FOCUS_TASK, pendingFocusTaskId)
      pendingFocusTaskId = null
    }
    if (pendingTaskDraft !== null) {
      sendToWork(IPC_AGENT.TASK_DRAFT, pendingTaskDraft)
      pendingTaskDraft = null
    }
    console.log(`[work] 工作窗就绪，回放缓冲事件 ${buffered.length} 条`)
  })

  ipcMain.handle(IPC_WORK.REQUEST_SEND, (event, raw: unknown) => {
    const payload = normalizeSendPayload(raw)
    if (payload === null || !isWorkSender(event.sender)) {
      return { requestId: '', ok: false, reason: 'bad-request' }
    }
    if (!petAlive()) {
      return { requestId: payload.requestId, ok: false, reason: 'pet-unavailable' }
    }
    return new Promise<WorkSendResultPayload>((resolve) => {
      const timer = setTimeout(() => {
        pendingSends.delete(payload.requestId)
        resolve({ requestId: payload.requestId, ok: false, reason: 'timeout' })
      }, REQUEST_TIMEOUT_MS)
      pendingSends.set(payload.requestId, { resolve, timer })
      sendToPet(IPC_WORK.SEND_REQUEST, payload)
    })
  })

  ipcMain.on(IPC_WORK.SEND_RESULT, (event, raw: unknown) => {
    if (!isPetSender(event.sender)) return
    const payload = raw as WorkSendResultPayload
    if (payload === null || typeof payload !== 'object') return
    const pending = pendingSends.get(payload.requestId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    pendingSends.delete(payload.requestId)
    pending.resolve(payload)
  })

  ipcMain.on(IPC_WORK.INTERRUPT, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) return
    const value = raw as { sessionId?: unknown } | null
    const sessionId =
      typeof value?.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.sessionId)
        ? value.sessionId
        : undefined
    sendToPet(IPC_WORK.INTERRUPT, { sessionId })
  })

  ipcMain.on(IPC_WORK.FOCUS_CONVERSATION, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) return
    const value = raw as { sessionId?: unknown } | null
    if (typeof value?.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value.sessionId)) {
      return
    }
    sendToPet(IPC_WORK.FOCUS_CONVERSATION_REQUEST, { sessionId: value.sessionId })
  })

  ipcMain.on(IPC_WORK.DELETE_MESSAGE, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) return
    const value = raw as { dbId?: unknown; sessionId?: unknown } | null
    const dbId =
      value !== null && typeof value?.dbId === 'number' ? Math.trunc(value.dbId) : NaN
    if (!Number.isFinite(dbId) || dbId <= 0) return
    const sessionId =
      typeof value?.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.sessionId)
        ? value.sessionId
        : undefined
    sendToPet(IPC_WORK.DELETE_MESSAGE_REQUEST, { dbId, sessionId })
  })

  // 内嵌浏览器：渲染面只传意图，视图生命周期/安全策略全在主进程 browser.ts
  ipcMain.on(IPC_WORK.BROWSER_OPEN, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) return
    const value = raw as { url?: unknown; label?: unknown } | null
    if (value === null || typeof value?.url !== 'string') return
    workBrowser?.open({
      url: value.url,
      label: typeof value.label === 'string' ? value.label : undefined
    })
  })

  ipcMain.on(IPC_WORK.BROWSER_CLOSE, (event, id: unknown) => {
    if (!isWorkSender(event.sender)) return
    if (typeof id !== 'string' || id.length === 0) return
    workBrowser?.close(id)
  })

  ipcMain.on(IPC_WORK.BROWSER_ACTIVATE, (event, id: unknown) => {
    if (!isWorkSender(event.sender)) return
    if (id !== null && typeof id !== 'string') return
    workBrowser?.activate(id)
  })

  ipcMain.on(IPC_WORK.BROWSER_ACTION, (event, action: unknown) => {
    if (!isWorkSender(event.sender)) return
    if (
      action !== 'back' &&
      action !== 'forward' &&
      action !== 'reload' &&
      action !== 'external'
    ) {
      return
    }
    workBrowser?.action(action)
  })

  ipcMain.on(IPC_WORK.BROWSER_OVERLAY, (event, open: unknown) => {
    if (!isWorkSender(event.sender)) return
    workBrowser?.setOverlay(Boolean(open))
  })

  ipcMain.on(IPC_WORK.REPORT_EVENT, (event, payload: WorkMirrorEvent) => {
    if (!isPetSender(event.sender)) return
    if (payload === null || typeof payload !== 'object') return
    if (workWin === null || workWin.isDestroyed()) return
    if (!workReady) {
      eventBuffer.push(payload)
      if (eventBuffer.length > EVENT_BUFFER_LIMIT) eventBuffer.shift()
      return
    }
    sendToWork(IPC_WORK.EVENT, payload)
  })

  ipcMain.handle(IPC_WORK.REQUEST_HISTORY, (event, raw: unknown) => {
    const payload = normalizeHistoryPayload(raw)
    if (payload === null || !isWorkSender(event.sender)) {
      return {
        requestId: '',
        ok: false,
        reason: 'bad-request',
        messages: [],
        bufferedEvents: []
      } satisfies WorkHistoryPayload
    }
    if (!petAlive()) {
      return {
        requestId: payload.requestId,
        ok: false,
        reason: 'pet-unavailable',
        messages: [],
        bufferedEvents: []
      } satisfies WorkHistoryPayload
    }
    return new Promise<WorkHistoryPayload>((resolve) => {
      const timer = setTimeout(() => {
        pendingHistory.delete(payload.requestId)
        resolve({
          requestId: payload.requestId,
          ok: false,
          reason: 'timeout',
          messages: [],
          bufferedEvents: []
        })
      }, REQUEST_TIMEOUT_MS)
      pendingHistory.set(payload.requestId, { resolve, timer })
      sendToPet(IPC_WORK.HISTORY_REQUEST, payload)
    })
  })

  ipcMain.on(IPC_WORK.HISTORY, (event, raw: unknown) => {
    if (!isPetSender(event.sender)) return
    const payload = raw as WorkHistoryPayload
    if (payload === null || typeof payload !== 'object') return
    const pending = pendingHistory.get(payload.requestId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    pendingHistory.delete(payload.requestId)
    pending.resolve(payload)
  })

  ipcMain.handle(IPC_WORK.REQUEST_CONVERSATIONS, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) {
      return { requestId: '', ok: false, reason: 'bad-request', items: [] }
    }
    const requestId =
      typeof (raw as { requestId?: unknown } | null)?.requestId === 'string'
        ? ((raw as { requestId: string }).requestId)
        : ''
    if (!requestId) return { requestId: '', ok: false, reason: 'bad-request', items: [] }
    if (!petAlive()) return { requestId, ok: false, reason: 'pet-unavailable', items: [] }
    return new Promise<WorkConversationsPayload>((resolve) => {
      const timer = setTimeout(() => {
        pendingConversations.delete(requestId)
        resolve({ requestId, ok: false, reason: 'timeout', items: [] })
      }, REQUEST_TIMEOUT_MS)
      pendingConversations.set(requestId, { resolve, timer })
      sendToPet(IPC_WORK.CONVERSATIONS_REQUEST, { requestId } satisfies WorkConversationsRequestPayload)
    })
  })

  ipcMain.on(IPC_WORK.CONVERSATIONS, (event, raw: unknown) => {
    if (!isPetSender(event.sender)) return
    const payload = raw as WorkConversationsPayload
    const pending = payload ? pendingConversations.get(payload.requestId) : undefined
    if (!payload || !pending) return
    clearTimeout(pending.timer)
    pendingConversations.delete(payload.requestId)
    pending.resolve(payload)
  })

  ipcMain.handle(IPC_WORK.RENAME_CONVERSATION, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) {
      return { requestId: '', id: '', ok: false, reason: 'bad-request' }
    }
    const value = raw as Partial<WorkRenameConversationRequestPayload> | null
    const requestId = typeof value?.requestId === 'string' ? value.requestId : ''
    const id = typeof value?.id === 'string' ? value.id : ''
    const title = typeof value?.title === 'string' ? value.title.trim().slice(0, 50) : ''
    if (!requestId || !id || !title) {
      return { requestId, id, ok: false, reason: 'bad-request' }
    }
    if (!petAlive()) return { requestId, id, ok: false, reason: 'pet-unavailable' }
    return new Promise<WorkConversationRenamedPayload>((resolve) => {
      const timer = setTimeout(() => {
        pendingRenames.delete(requestId)
        resolve({ requestId, id, ok: false, reason: 'timeout' })
      }, REQUEST_TIMEOUT_MS)
      pendingRenames.set(requestId, { resolve, timer })
      sendToPet(IPC_WORK.RENAME_CONVERSATION_REQUEST, {
        requestId,
        id,
        title
      } satisfies WorkRenameConversationRequestPayload)
    })
  })

  ipcMain.on(IPC_WORK.CONVERSATION_RENAMED, (event, raw: unknown) => {
    if (!isPetSender(event.sender)) return
    const payload = raw as WorkConversationRenamedPayload
    const pending = payload ? pendingRenames.get(payload.requestId) : undefined
    if (!payload || !pending) return
    clearTimeout(pending.timer)
    pendingRenames.delete(payload.requestId)
    pending.resolve(payload)
  })

  ipcMain.handle(IPC_WORK.DELETE_CONVERSATION, (event, raw: unknown) => {
    if (!isWorkSender(event.sender)) {
      return { requestId: '', id: '', ok: false, reason: 'bad-request' }
    }
    const value = raw as Partial<WorkDeleteConversationRequestPayload> | null
    const requestId = typeof value?.requestId === 'string' ? value.requestId : ''
    const id = typeof value?.id === 'string' ? value.id : ''
    if (!requestId || !id) return { requestId, id, ok: false, reason: 'bad-request' }
    if (!petAlive()) return { requestId, id, ok: false, reason: 'pet-unavailable' }
    return new Promise<WorkConversationDeletedPayload>((resolve) => {
      const timer = setTimeout(() => {
        pendingDeletes.delete(requestId)
        resolve({ requestId, id, ok: false, reason: 'timeout' })
      }, REQUEST_TIMEOUT_MS)
      pendingDeletes.set(requestId, { resolve, timer })
      sendToPet(IPC_WORK.DELETE_CONVERSATION_REQUEST, {
        requestId,
        id
      } satisfies WorkDeleteConversationRequestPayload)
    })
  })

  ipcMain.on(IPC_WORK.CONVERSATION_DELETED, (event, raw: unknown) => {
    if (!isPetSender(event.sender)) return
    const payload = raw as WorkConversationDeletedPayload
    const pending = payload ? pendingDeletes.get(payload.requestId) : undefined
    if (!payload || !pending) return
    clearTimeout(pending.timer)
    pendingDeletes.delete(payload.requestId)
    pending.resolve(payload)
  })

  console.log('[work] IPC 处理器已注册')
}
