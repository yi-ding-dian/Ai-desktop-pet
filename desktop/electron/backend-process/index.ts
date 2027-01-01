/**
 * 本地后端服务管理域（2026-12-31 阶段 4：Python 子进程已移除，改为 Electron 主进程内嵌 local-server）。
 *
 * 状态机：starting → ready →（异常）重试启动 → ready / failed；主动 stop → stopped。
 * 与渲染进程的 IPC 契约保持不变：backend:status-changed（状态）+ backend:ready（port/token/appVersion），
 * 渲染层 shared/ws-client 直接连接内嵌 WebSocket 服务。
 */
import { app, BrowserWindow } from 'electron'
import { randomBytes } from 'node:crypto'
import {
  IPC_EVENTS,
  type BackendReadyPayload,
  type BackendSnapshot,
  type BackendState,
  type BackendStatusPayload
} from '../ipc/channels'
import { LocalServer } from '../local-server/server'

/** 连续启动失败上限（简单版：连续失败 3 次后置 failed） */
const MAX_RESTARTS = 3

export class BackendProcessManager {
  private localServer: LocalServer | null = null
  private state: BackendState = 'starting'
  private message: string | undefined
  private port: number | undefined
  private token: string | undefined
  private pid: number | undefined
  /** 主动停止标志：置位后不再自动重启 */
  private stopping = false
  /** 连续启动失败次数（ready 后清零） */
  private restarts = 0
  private restartTimer: NodeJS.Timeout | null = null

  /** 启动内嵌 local-server（幂等保护：已有存活实例时不重复启动）。 */
  start(): void {
    if (this.stopping) return
    if (this.localServer) return
    this.clearRestartTimer()
    // token 每次启动随机生成（32 字节 hex），经 IPC 下发给渲染层做 WS hello 鉴权
    this.token = randomBytes(32).toString('hex')
    this.setState('starting', '本地 Node 服务启动中…')
    const server = new LocalServer({
      token: this.token,
      appVersion: app.getVersion()
    })
    this.localServer = server
    void server
      .start()
      .then((info) => {
        if (this.localServer !== server || this.stopping) {
          void server.stop().catch(() => undefined)
          return
        }
        this.port = info.port
        this.pid = info.pid
        this.restarts = 0
        this.setState('ready', `127.0.0.1:${info.port} pid=${info.pid}（Node local-server）`)
        const ready: BackendReadyPayload = {
          port: info.port,
          token: this.token!,
          pid: info.pid,
          appVersion: app.getVersion()
        }
        this.broadcast(IPC_EVENTS.BACKEND_READY, ready)
      })
      .catch((err: Error) => {
        console.error(`[backend] 本地 Node 服务启动失败：${err.message}`)
        if (this.localServer === server) this.localServer = null
        if (this.stopping) return
        if (this.restarts < MAX_RESTARTS) {
          this.restarts += 1
          const delay = 1000 * 2 ** (this.restarts - 1)
          this.setState(
            'starting',
            `本地 Node 服务启动失败（${err.message}），${delay / 1000}s 后重试（第 ${this.restarts}/${MAX_RESTARTS} 次）`
          )
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null
            this.start()
          }, delay)
        } else {
          this.setState('failed', `本地 Node 服务启动失败：${err.message}`)
        }
      })
  }

  /** 主动停止：关闭 WS 服务并释放数据库连接；供 app 退出清理调用。 */
  async stop(): Promise<void> {
    this.stopping = true
    this.clearRestartTimer()
    const server = this.localServer
    this.localServer = null
    if (!server) {
      this.setState('stopped')
      return
    }
    console.log('[backend] 正在停止本地 Node 服务')
    try {
      await server.stop()
    } catch (err) {
      console.warn('[backend] 停止本地 Node 服务失败：', (err as Error).message)
    }
    this.setState('stopped')
  }

  /** 当前状态快照（IPC invoke 应答） */
  getSnapshot(): BackendSnapshot {
    return {
      state: this.state,
      message: this.message,
      port: this.state === 'ready' ? this.port : undefined,
      token: this.state === 'ready' ? this.token : undefined,
      pid: this.pid,
      appVersion: app.getVersion()
    }
  }

  // ---------------- 内部实现 ----------------

  private setState(state: BackendState, message?: string): void {
    this.state = state
    this.message = message
    console.log(`[backend] 状态 -> ${state}${message ? `（${message}）` : ''}`)
    const payload: BackendStatusPayload = { state, message }
    this.broadcast(IPC_EVENTS.BACKEND_STATUS_CHANGED, payload)
  }

  private broadcast(channel: string, payload: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, payload)
      }
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }
}

/** 单例：本地服务管理只此一份（main.ts 启动，ipc 域查询快照） */
export const backendManager = new BackendProcessManager()
