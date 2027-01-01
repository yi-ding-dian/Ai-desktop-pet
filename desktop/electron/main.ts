/**
 * 主进程入口：生命周期、单例锁、窗口创建、系统托盘、调试快捷键、本地服务接线。
 *
 * 职责边界：本文件不直接写平台特化代码——窗口创建与能力一律经 window/registry 解析平台实现（设计文档 §5.1）；
 * 本地服务管理一律经 backend-process 域（内嵌 local-server，设计文档 §5.2）；托盘一律经 tray 域。
 */
import { app, globalShortcut, ipcMain, screen, shell, type Tray } from 'electron'
import { join } from 'node:path'
import { resolveWindowImpl } from './window/platform/registry'
import { registerIpcHandlers, pushDebugState, type IpcContext } from './ipc'
import { IPC, IPC_EVENTS, type PetScaleApplyResult } from './ipc/channels'
import { createClickThrough, type ClickThrough } from './window/click-through'
import { resolveCursorSource } from './window/platform/cursor-source'
import { backendManager } from './backend-process'
import { configureDataDir } from './local-server/shared/paths'
import { createTray, destroyTrayMenu } from './tray'
import {
  runHideAnimation,
  runShowAnimation,
  runLaunchAnimation,
  runFarewellAnimation,
  prewarmBallAnimation,
  destroyBallAnimation
} from './ball-animation'
import { runAnchorSelfTest } from './ball-animation/anchor'
import {
  destroyTeaching,
  enterTeaching,
  initTeaching,
  getTeachingMode,
  syncPetFollow as syncTeachingPetFollow
} from './teaching'
import {
  destroySettings,
  initSettings,
  onPetScaleChanged,
  syncSettingsPetFollow
} from './settings'
import { destroyBubble, initBubble } from './bubble'
import { destroyReminderList, initReminderList } from './reminder-list'
import {
  destroyWork,
  detachPetFromWork,
  initWork,
  isPetDockedToWork,
  syncPetFollow as syncWorkPetFollow,
  workWindowActive,
  workWindowMaximized
} from './work'
import { destroyFileSelection, initFileSelection } from './file-picker'
import { destroyLauncher, initLauncher } from './launcher'
import { applyWindowsAppIdentity } from './platform'
import {
  PET_WINDOW_SIZE,
  isPetScale,
  petWindowSize,
  type PlatformWindow,
  type Size
} from './window'
import { getPetScale, initPetScale, savePetScale } from './pet-scale'
import { getPetFollowWindow, initPetFollowWindow, savePetFollowWindow } from './pet-follow'
import { initAgentSandbox } from './agent/sandbox'
import { initMcp, mcpManager } from './mcp'
import { isWindowMoveLocked } from './window/move-lock'
import { markAppQuitting } from './lifecycle'
import { initFramelessWindows } from './window/frameless/frameless'

/** 调试快捷键（避开常见组合，选用 F9–F11 + Ctrl+Shift） */
const SHORTCUTS = {
  toggleClickThrough: 'Control+Shift+F9',
  toggleAlwaysOnTop: 'Control+Shift+F10',
  toggleHitboxBorder: 'Control+Shift+F11',
  /** 调试栏（顶部状态 + 底部调试信息）显隐切换；渲染侧持有显隐状态，主进程只转发切换事件 */
  toggleDebugBar: 'Control+Shift+D'
} as const

const isDev = !app.isPackaged

let pet: PlatformWindow | null = null
let ipcCtx: IpcContext | null = null
/** 托盘实例（必须持有引用，否则会被 GC 回收导致图标消失，见 tray/index.ts 备忘） */
let tray: Tray | null = null
/** 调试态：hitbox 边框显示开关（主进程持有，渲染侧只渲染） */
let hitboxVisible = false
/** 空气让路（§5.1 增补）：输入接管状态机（仅"透明窗口可用"的平台启用；降级态不启动） */
let hitGate: ClickThrough | null = null
/** PET_REPORT_HIT_TEST 的 ipcMain 监听器引用（退出清理 removeListener 用） */
let hitReportListener: ((event: Electron.IpcMainEvent, payload: { solid: boolean }) => void) | null =
  null

/** 创建宠物窗口并完成 IPC 注册（size = 当前缩放档位对应窗口尺寸） */
function createPetWindow(size: Size = PET_WINDOW_SIZE): PlatformWindow {
  const platformWindow = resolveWindowImpl()({
    width: size.width,
    height: size.height,
    preload: join(__dirname, '../preload/preload.js')
  })
  const { window } = platformWindow

  // dev 态：把渲染进程 console 转发到主进程 stdout，便于无 devtools 环境验证/排障
  if (isDev) {
    window.webContents.on('console-message', (_event, _level, message) => {
      console.log(`[renderer] ${message}`)
    })
  }

  // 外链走系统浏览器（聊天气泡/板书里的 http(s) 链接）；其余新窗口一律拒绝
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 启动演出（2026-10-18）：不直接 show——球从屏幕上方外沿弧线俯冲下来 → 落地释放 → 说"我来了~"。
  // 兜底在 ball-animation 域内：动画页未就绪/异常/超时一律直接显示（宠物一定看得见）。
  window.once('ready-to-show', () => {
    console.log('[main] 宠物窗口就绪 → 启动演出')
    void runLaunchAnimation(window)
  })
  window.on('closed', () => {
    pet = null
    ipcCtx = null
    // 空气让路状态机随窗口销毁停止（清定时器/解绑事件）
    hitGate?.stop()
    hitGate = null
  })

  ipcCtx = {
    capability: platformWindow.capability,
    window,
    getHitboxVisible: () => hitboxVisible,
    // 教学/工作停靠中宠物固定在讲台/依附位，禁用边缘动作（讲台位窗口底会越过工作区底）；
    // 用户主动拖起宠物后已解除工作窗停靠（2026-12-28），此时照常吸附屏幕边
    isQuietMode: () =>
      getTeachingMode() === 'teaching' ||
      (workWindowActive() && !workWindowMaximized() && isPetDockedToWork()),
    onPetDragStart: () => detachPetFromWork()
  }
  registerIpcHandlers(ipcCtx)

  // 宠物缩放档位经 query 传入渲染层：首帧就按正确画布尺寸布局（避免 1.0→档位的可见跳变）。
  // 运行时变更走 IPC_EVENTS.PET_SCALE_CHANGED。
  const rendererScale = String(getPetScale())
  if (isDev && process.env['ELECTRON_RENDERER_URL']) {
    const url = new URL(process.env['ELECTRON_RENDERER_URL'])
    url.searchParams.set('petScale', rendererScale)
    window.loadURL(url.toString())
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { petScale: rendererScale }
    })
  }

  if (platformWindow.degraded) {
    console.warn('[main] 当前平台实现处于降级模式（部分能力不可用）')
  }
  return platformWindow
}

/**
 * 应用宠物缩放档位（设置面 IPC → 这里，2026-10-21）。
 *
 * 拒绝条件（PetScaleApplyResult.reason='busy'）：
 * - 教学模式（兔子固定在讲台位，教学编排持有窗口）；
 * - 工作模式（宠物依附工作窗左侧）；
 * - 魔法球动画进行中（逐帧 setBounds 改尺寸，会和缩放抢窗口控制权）。
 * 设置向导**允许**（用户就在设置里改，立即预览），重摆向导位见 settings.onPetScaleChanged。
 * 魔法球/飞位动画进行中不直接拒绝：先等移动锁释放（最长 5s）再应用——设置窗打开时
 * 配置快照回灌恰好落在向导飞位动画期间，直接拒绝会让档位与配置永久不同步。
 */
async function waitForMoveUnlock(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isWindowMoveLocked()) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

async function applyPetScale(scale: unknown): Promise<PetScaleApplyResult> {
  if (!isPetScale(scale)) return { ok: false, reason: 'invalid' }
  // 档位未变：直接成功（先于 busy 判断——设置页每次加载/保存都会把配置快照的 pet.scale
  // 回灌一次同步档位；不先判断会导致工作/教学模式中保存其它设置也提示"宠物大小退出后生效"）
  if (scale === getPetScale()) return { ok: true }
  if (getTeachingMode() !== 'normal' || workWindowActive()) {
    console.log(`[main] 宠物缩放 ${scale}x 被拒绝：教学/工作模式中`)
    return { ok: false, reason: 'busy' }
  }
  // 魔法球/向导飞位动画进行中：锁释放后再应用（逐帧 setBounds 不能被打断）。
  // 超时（动画异常）则拒绝，由设置面提示。
  if (isWindowMoveLocked()) {
    console.log(`[main] 宠物缩放 ${scale}x：等待移动动画结束…`)
    const unlocked = await waitForMoveUnlock(5000)
    if (!unlocked || getTeachingMode() !== 'normal' || workWindowActive()) {
      console.log(`[main] 宠物缩放 ${scale}x 被拒绝：动画未结束或已进入教学/工作模式`)
      return { ok: false, reason: 'busy' }
    }
  }
  const oldSize = petWindowSize(getPetScale())
  const newSize = petWindowSize(scale)
  savePetScale(scale)
  console.log(`[main] 宠物缩放 ${oldSize.width}×${oldSize.height} → ${newSize.width}×${newSize.height}（${scale}x）`)
  if (pet && !pet.window.isDestroyed()) {
    pet.capability.cancelMove()
    pet.capability.applySize(newSize)
    pet.window.webContents.send(IPC_EVENTS.PET_SCALE_CHANGED, scale)
    await onPetScaleChanged(oldSize, newSize, scale)
  }
  return { ok: true }
}

/** 注册调试快捷键（globalShortcut：穿透/失焦时窗口收不到按键，必须走全局） */
function registerDebugShortcuts(): void {
  const bind = (accelerator: string, handler: () => void): void => {
    if (globalShortcut.register(accelerator, handler)) {
      console.log(`[main] 调试快捷键已注册：${accelerator}`)
    } else {
      console.warn(`[main] 调试快捷键注册失败（可能被系统/其它程序占用）：${accelerator}`)
    }
  }

  // F9 调试键（走旧 setShape 形状穿透路径，原样保留）：空气让路启用后，常规输入切换由
  // window/click-through 状态机全权接管（setIgnoreMouseEvents 路径，§5.1 增补）——本键仅作
  // 调试绕过 / 两条穿透机制对比，不再是常规穿透开关。
  bind(SHORTCUTS.toggleClickThrough, () => {
    if (!ipcCtx) return
    ipcCtx.capability.setClickThrough(!ipcCtx.capability.isClickThrough())
    pushDebugState(ipcCtx)
  })

  bind(SHORTCUTS.toggleAlwaysOnTop, () => {
    if (!ipcCtx) return
    ipcCtx.capability.setAlwaysOnTop(!ipcCtx.capability.isAlwaysOnTop())
    pushDebugState(ipcCtx)
  })

  bind(SHORTCUTS.toggleHitboxBorder, () => {
    if (!ipcCtx) return
    hitboxVisible = !hitboxVisible
    console.log(`[main] hitbox 边框 -> ${hitboxVisible ? '显示' : '隐藏'}`)
    pushDebugState(ipcCtx)
  })

  // 调试栏显隐：显隐状态由渲染侧持有（默认隐藏），主进程只转发"翻转"事件——
  // 保证穿透/失焦时（窗口收不到按键）仍可经全局快捷键唤起调试信息
  bind(SHORTCUTS.toggleDebugBar, () => {
    if (!ipcCtx) return
    console.log('[main] 调试栏显隐切换 → 通知渲染侧')
    ipcCtx.window.webContents.send(IPC_EVENTS.WINDOW_TOGGLE_DEBUG_BAR)
  })
}

// ---- 单例锁：桌宠只允许一个实例 ----
if (!app.requestSingleInstanceLock()) {
  console.log('[main] 已有实例在运行，本次启动退出')
  app.quit()
} else {
  app.on('second-instance', () => {
    // 二次启动 = 叫宠物出来（窗口已可见则什么都不做；隐藏中走显示动画）
    const w = pet?.window
    if (w && !w.isDestroyed() && !w.isVisible()) void runShowAnimation(w)
  })

  // Windows 任务栏身份（AppUserModelID）：必须早于任何窗口创建（Linux 上本调用内部直接跳过，
  // 这里不写平台分支——平台差异一律收敛在 electron/platform/）。
  applyWindowsAppIdentity(app)

  app.whenReady().then(() => {
    // dev/排障：托盘锚点定位自检（PET_ANCHOR_SELFTEST=1 → 抓屏定位；
    // =/path/shot.png → 对该截图跑模板匹配；不影响正常流程）
    const anchorSelfTest = process.env['PET_ANCHOR_SELFTEST']
    if (anchorSelfTest) void runAnchorSelfTest(anchorSelfTest)

    // 无边框窗口通用拖动/缩放 IPC（窗口 UI 套件；黑板等窗口 attachFrameless 后生效）
    initFramelessWindows()

    // 预热魔法球窗/动画页：与宠物窗创建并行，冷启动入场演出不必再等动画页加载
    prewarmBallAnimation()

    // 宠物缩放档位：必须在建窗前读取持久化值（后端配置此时尚未就绪）
    initPetScale()
    // 宠物跟随窗口开关（2026-12-24）：同样建窗前读取持久化值
    initPetFollowWindow()
    // 命令沙箱（2026-12-25）：读取持久化开关并探测 bwrap（不可用自动降级）
    initAgentSandbox()
    // MCP（2026-12-26）：读取 userData/mcp.json，解析内置 Playwright MCP 运行时路径（懒启动）
    initMcp()
    // 缩放 IPC（设置窗 ↔ 主进程；与窗口生命周期无关，注册一次）
    ipcMain.handle(IPC.PET_GET_SCALE, () => getPetScale())
    ipcMain.handle(IPC.PET_SET_SCALE, (_event, scale: unknown) => applyPetScale(scale))
    ipcMain.handle(IPC.PET_GET_FOLLOW, () => getPetFollowWindow())
    ipcMain.handle(IPC.PET_SET_FOLLOW, (_event, enabled: unknown) => {
      const value = enabled === true
      if (value === getPetFollowWindow()) return { ok: true }
      savePetFollowWindow(value)
      console.log(`[main] 宠物跟随窗口：${value ? '开启' : '关闭'}`)
      // 运行时立即生效：正在工作模式/教学模式/设置窗口中则贴过去或回原位（2026-12-25 加设置窗）
      syncWorkPetFollow()
      syncTeachingPetFollow()
      void syncSettingsPetFollow()
      return { ok: true }
    })
    pet = createPetWindow(petWindowSize(getPetScale()))
    const petWin = pet.window

    // 空气让路（§5.1 增补）：输入接管状态机——渲染侧 hitTest 回报（IPC.PET_REPORT_HIT_TEST）
    // 驱动 TAKEN（接管）/ YIELDED（让路）切换。仅"透明窗口可用"的平台启用：
    // Wayland 降级态（linux.ts degraded）/ macOS 降级兜底实现（darwin.ts）不启动。
    // 坐标源经 cursor-source 平台解析：Linux 用 xdotool 实时查询（XQueryPointer——零丢击；
    // xdotool 缺失/异常自动降级 screen + 脉冲方案——见 window/cursor-source.ts），其余平台用 screen API。
    // 与旧机制约定（§5.1）：启用后本状态机全权接管输入切换（渲染侧停用旧悬停切换）。
    if (!pet.degraded) {
      hitGate = createClickThrough({
        win: petWin,
        cursorSource: resolveCursorSource({
          screenGetCursor: () => screen.getCursorScreenPoint(),
          log: (msg) => console.log(msg)
        })
      })
      hitReportListener = (_event, payload) => hitGate?.notifyReport(Boolean(payload?.solid))
      ipcMain.on(IPC.PET_REPORT_HIT_TEST, hitReportListener)
      hitGate.start()
    } else {
      console.log('[main] 降级平台：不启用空气让路（click-through）')
    }
    // 关窗=躲进托盘（用户确认的行为）：Alt+F4 等关闭动作只隐藏窗口，且走魔法球捕获动画
    // （ball-animation 域负责时序；动画异常/超时有兜底，结果语义"躲进托盘"一定生效）；
    // 真正退出走托盘菜单/系统退出（经 app.quit → before-quit 置 quitting=true 放行）
    petWin.on('close', (event) => {
      if (quitting) return
      event.preventDefault()
      console.log('[main] 关闭窗口 → 躲进托盘（退出请用托盘菜单）')
      void runHideAnimation(petWin)
    })
    // 系统托盘：常驻入口（显示/隐藏、教学模式、退出）；窗口显隐状态驱动其菜单文案
    // 退出走显式编排：告别演出 + 后端清理并行，收尾后真正退出（2026-10-18）
    tray = createTray(petWin, { requestQuit: () => void quitWithFarewell() })
    registerDebugShortcuts()
    // 教学模式（P5，设计文档 §7.5）编排中心：注册 IPC（托盘菜单/渲染面请求都进这里）；
    // 黑板窗口由它按需创建（进入教学模式前不存在）
    initTeaching(petWin)
    // 设置窗口域（P4 前置，设计文档 §7.6）：注册 IPC（托盘菜单/聊天关键词 → SETTINGS_OPEN；
    // 设置页「重启」→ APP_RESTART；设置面保存 → SETTINGS_SAVED）+ 向导编排（§7.6.6：
    // 打开设置时宠物 relocate 到设置窗下沿、保存/关闭回位——需要宠物窗引用，同 teaching 域）；
    // 设置窗口本身懒创建（首次打开时建立，单例）
    initSettings(petWin)
    // 工作模式（2026-10-18）：独立聊天窗——窗口懒创建；发送/历史/镜像经本域中继到宠物窗
    initWork(petWin)
    // 气泡窗域（气泡系统第一步）：注册 IPC（宠物窗右键 → BUBBLE_REQUEST_OPEN；气泡窗
    // ready/report-size/action/closed → 定位/调窗/动作分发）——气泡窗懒创建（首次弹出时建立，
    // hide 复用；右键重复弹不重窗）
    initBubble(petWin)
    // 提醒列表窗（2026-10-18）：未读提醒面板（右侧优先/左侧回退/紧凑条）
    initReminderList(petWin)
    // 文件分析（P1）：原生选择框 + 粘贴路径校验（只 stat 元信息，正文由后端读取限额）
    initFileSelection()
    // 程序启动（2026-10-19）：已安装应用列表 + 运行程序 IPC（唯一执行边界；
    // 确认气泡依赖 bubble 域，故放在 initBubble 之后）
    initLauncher(petWin)
    // 本地服务与窗口并行启动（design §3.4）；就绪后经 IPC 下发 port/token
    // local-server 本地模块（配置/密钥读写）沿用与旧版 Python 后端相同的 userData 目录
    configureDataDir(app.getPath('userData'))
    backendManager.start()

    // dev/排障逃生门：PET_TEACHING_AUTOSTART=1 → ready 3s 后自动进入教学模式
    // （先例：PET_ANCHOR_SELFTEST；留给无 GUI 交互环境的自检路径）
    if (process.env['PET_TEACHING_AUTOSTART'] === '1') {
      console.log('[main] PET_TEACHING_AUTOSTART=1 → 3s 后自动进入教学模式（debug）')
      setTimeout(() => void enterTeaching('debug'), 3000)
    }
  })

  // 单窗口应用兜底：窗口被真关闭（仅退出流程中）后走应用退出；平时 close 已被"躲进托盘"拦截
  app.on('window-all-closed', () => {
    app.quit()
  })

  // 退出清理：先拦下退出，SIGTERM 后端子进程（3s 未退 SIGKILL），完成后真正退出（防僵尸）
  /** 后端停止 promise（只发起一次）：before-quit 与显式退出共用，避免重复 stop */
  let backendStopPromise: Promise<void> | null = null
  /** 真实退出流程已发起（任何 app.quit 都会先经过 before-quit）——窗口 close 不再拦截 */
  let quitting = false
  /** 显式退出（托盘）只播一次告别演出（连点防御） */
  let farewellStarted = false

  /** 发起后端清理（幂等；重复调用返回同一 promise） */
  function stopBackendOnce(): Promise<void> {
    if (!backendStopPromise) {
      console.log('[main] 应用退出：清理后端子进程…')
      backendStopPromise = backendManager
        .stop()
        .catch((err: unknown) => console.error('[main] 后端清理异常：', err))
    }
    return backendStopPromise
  }

  /** 告别演出最长等待（ms）；超时继续走退出流程 */
  const FAREWELL_TIMEOUT_MS = 5000
  /** 退出硬兜底（ms）：超过则强制 app.exit(0) */
  const QUIT_HARD_TIMEOUT_MS = 8000

  /**
   * 显式退出（托盘菜单「退出」，2026-10-18）：告别演出与后端清理**并行**，
   * 两者收尾后真正退出——用户看到"再见啦~ → 变球飞出屏幕"，后端也不留孤儿进程。
   * 宠物已隐藏（在托盘里）/动画异常/超时都照常退出（runFarewellAnimation 内部兜底）。
   */
  async function quitWithFarewell(): Promise<void> {
    if (farewellStarted) return
    farewellStarted = true
    // 硬兜底（2026-10-22 用户实测退出挂起）：动画/清理任何环节卡住都必须在时限内退出。
    // 正常路径 app.quit() 后进程结束，本定时器随之消失；unref 不阻止正常退出。
    const forceExit = setTimeout(() => {
      console.warn(`[main] 退出超过 ${QUIT_HARD_TIMEOUT_MS}ms，强制退出`)
      app.exit(0)
    }, QUIT_HARD_TIMEOUT_MS)
    forceExit.unref?.()
    console.log('[main] 托盘退出 → 告别演出')
    const cleanup = stopBackendOnce()
    try {
      const w = pet?.window
      if (w && !w.isDestroyed() && w.isVisible()) {
        // 告别演出单独超时：看门狗之外再加一道，避免动画页就绪/球窗异常导致 await 不返回
        await Promise.race([
          runFarewellAnimation(w),
          new Promise<void>((resolve) => {
            setTimeout(resolve, FAREWELL_TIMEOUT_MS)
          })
        ])
      }
    } catch (err) {
      console.error('[main] 告别动画异常（继续退出）：', err)
    }
    await cleanup
    quitting = true
    app.quit()
  }

  app.on('before-quit', (event) => {
    quitting = true
    // 退出生命周期置位：此后设置回位/隐藏/显示动画不得再创建球窗（见 lifecycle.ts）
    markAppQuitting()
    // 已由显式退出（或上一次拦截）发起清理：放行
    if (backendStopPromise) return
    event.preventDefault()
    void stopBackendOnce().finally(() => app.quit())
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    tray?.destroy()
    tray = null
    // 魔法球动画窗（若存在）随退出直接销毁——显式退出的告别演出已在 quitWithFarewell 播完；
    // 其余退出路径本就不播动画，这里不做额外等待
    destroyBallAnimation()
    // 黑板窗口（若存在）同样直接销毁（教学模式编排中心复位为 normal）
    destroyTeaching()
    // 设置窗口（若存在）直接销毁并清引用
    destroySettings()
    // 工作模式窗（若存在）直接销毁并清引用
    destroyWork()
    // 气泡窗（若存在）直接销毁（退场动画不等待——正常退出不播动画）
    destroyBubble()
    // 提醒列表窗（若存在）直接销毁
    destroyReminderList()
    // 文件选择 IPC（幂等清理）
    destroyFileSelection()
    // 程序启动 IPC（幂等清理；清扫描缓存/限流桶）
    destroyLauncher()
    // 自绘托盘菜单窗（若存在）直接销毁
    destroyTrayMenu()
    // MCP 子进程（内置 Playwright MCP 等）同步结束，避免留下孤儿进程
    mcpManager.shutdown()
    // 空气让路状态机：停定时器/解绑窗口事件 + 移除 IPC 监听
    hitGate?.stop()
    hitGate = null
    if (hitReportListener) {
      ipcMain.removeListener(IPC.PET_REPORT_HIT_TEST, hitReportListener)
      hitReportListener = null
    }
  })
}
