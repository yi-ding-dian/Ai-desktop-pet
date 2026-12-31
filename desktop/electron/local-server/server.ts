/**
 * Node 本地 WS 服务（阶段 2a）：同协议 v1 的 WebSocket 服务端，替代 Python FastAPI /ws 的简单处理器部分。
 *
 * - 监听 127.0.0.1 动态端口，路径 /ws；
 * - hello token 鉴权、hello 前只允许 hello（HELLO_REQUIRED）；
 * - 当前实现：ping、历史/会话管理、配置读写/测试连接、画像摘要；未实现事件统一回 NOT_IMPLEMENTED；
 * - 数据库：sqlite3（N-API）打开同一个 pet.db，表结构/数据与 Python 后端完全兼容。
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import { LocalDatabase } from './shared/db'
import { defaultConfig, loadConfig, type AppConfigData } from './shared/config'
import { getActiveLlmKey, type SecretLookupDeps, type SecretWriteDeps } from './shared/secrets'
import { HistoryStore } from './modules/chat/history'
import { SessionManager } from './modules/chat/session'
import { ChatPipeline } from './modules/chat/pipeline'
import { ProfileStore } from './modules/memory/profile'
import { MemoryStore } from './modules/memory/store'
import { MemoryService } from './modules/memory/memory-service'
import { MemoryBookStore, MemoryBookService } from './modules/memory-book'
import { ReminderStore, ReminderService, type ReminderDelivery, type ReminderSink } from './modules/reminders'
import { BehaviorEngine, type BehaviorSink } from './modules/behavior/engine'
import { DiskService } from './modules/disk'
import { SystemService } from './modules/system'
import { SettingsService } from './modules/config/settings'
import { createProviderFromConfig } from './modules/llm/client'
import { DeepSeekSearchProvider } from './modules/search/provider'
import { fetchFromTool, searchFromTool } from './modules/search'
import { buildDefaultRegistry, type SearchServiceLike } from './modules/tools/builtin'
import { createTtsProvider } from './modules/voice/tts'
import { VoiceOut } from './modules/voice/voice-out'
import { Dispatcher } from './interfaces/ws/dispatcher'
import { Connection } from './interfaces/ws/connection'
import { registerChatHandlers } from './interfaces/ws/handlers/chat'
import { registerConfigHandlers } from './interfaces/ws/handlers/config'
import { registerProfileHandlers } from './interfaces/ws/handlers/profile'
import { registerPetHandlers } from './interfaces/ws/handlers/pet'
import { registerReminderHandlers } from './interfaces/ws/handlers/reminders'
import { registerMemoryBookHandlers } from './interfaces/ws/handlers/memory-book'
import { parseClientMessage, ProtocolError } from './protocol'

export interface LocalServerOptions {
  /** WS hello 鉴权 token（缺省随机生成；backend-process 生成后传入保证与 IPC 快照一致） */
  token?: string
  appVersion?: string
  /** 测试注入：数据库/配置文件路径（缺省 userData 下 pet.db / config.toml） */
  dbPath?: string
  configPath?: string
  fetchImpl?: typeof fetch
  secretDeps?: SecretLookupDeps
  secretWriteDeps?: SecretWriteDeps
}

export interface LocalServerReadyInfo {
  port: number
  token: string
  pid: number
  appVersion: string
}

function rawToText(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf-8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf-8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf-8')
  return Buffer.from(raw as ArrayBuffer).toString('utf-8')
}

export class LocalServer {
  private readonly options: LocalServerOptions
  private db: LocalDatabase | null = null
  private http: Server | null = null
  private wss: WebSocketServer | null = null
  private dispatcher: Dispatcher | null = null
  private readonly connections = new Set<Connection>()
  private token = ''
  private appVersion = ''
  private port = 0
  private started = false
  private memoryService: MemoryService | null = null
  private behaviorEngine: BehaviorEngine | null = null
  private reminderService: ReminderService | null = null
  private readConfig: () => AppConfigData = () => defaultConfig()

  constructor(options: LocalServerOptions = {}) {
    this.options = options
  }

  async start(): Promise<LocalServerReadyInfo> {
    if (this.started) return this.readyInfo()
    const db = await LocalDatabase.open(this.options.dbPath)
    try {
      const readConfig = (): AppConfigData => {
        try {
          return loadConfig(this.options.configPath)
        } catch {
          return defaultConfig()
        }
      }
      this.readConfig = readConfig
      const history = new HistoryStore(db)
      const sessions = new SessionManager(history)
      const profile = new ProfileStore(db)
      const memoryStore = new MemoryStore(db)
      const memoryBookService = new MemoryBookService(new MemoryBookStore(db), memoryStore)
      const settings = new SettingsService({
        configPath: this.options.configPath,
        secrets: this.options.secretDeps,
        secretWrites: this.options.secretWriteDeps,
        fetchImpl: this.options.fetchImpl
      })
      const token = this.options.token ?? randomBytes(32).toString('hex')
      const appVersion = this.options.appVersion ?? '0.0.0'

      const providerFactory = (): ReturnType<typeof createProviderFromConfig> =>
        createProviderFromConfig(readConfig(), {
          secretDeps: this.options.secretDeps,
          fetchImpl: this.options.fetchImpl
        })
      const searchProvider = new DeepSeekSearchProvider(() => readConfig().search, {
        fetchImpl: this.options.fetchImpl,
        keyProvider: async () => {
          const cfg = readConfig()
          return getActiveLlmKey(cfg, this.options.secretDeps)
        }
      })
      const searchDeps = { config: () => readConfig().search, provider: searchProvider }
      const searchService: SearchServiceLike = {
        searchFromTool: (args) => searchFromTool(args, searchDeps),
        fetchFromTool: (args) => fetchFromTool(args, searchDeps)
      }
      const reminderService = new ReminderService({
        store: new ReminderStore(db),
        config: () => readConfig().reminders,
        quietHours: () => readConfig().behavior.quiet_hours
      })
      const behaviorEngine = new BehaviorEngine(readConfig().behavior)
      this.reminderService = reminderService
      this.behaviorEngine = behaviorEngine
      const tools = buildDefaultRegistry({
        search: searchService,
        reminders: reminderService,
        memoryBook: memoryBookService,
        disk: new DiskService(),
        system: new SystemService()
      })
      const pipeline = new ChatPipeline({
        providerFactory,
        memories: memoryStore,
        profile,
        petName: () => readConfig().pet.name,
        tools,
        memoryBook: memoryBookService,
        config: readConfig
      })
      const memoryService = new MemoryService({
        providerFactory,
        store: memoryStore,
        profileStore: profile,
        sessions,
        history,
        idleSeconds: readConfig().memory.idle_seconds,
        checkIntervalSeconds: readConfig().memory.check_interval_seconds,
        isForgotten: (text) => memoryBookService.isForgotten(text)
      })
      this.memoryService = memoryService

      const dispatcher = new Dispatcher()
      registerChatHandlers(dispatcher, {
        token,
        appVersion,
        sessions,
        history,
        pipeline,
        engine: behaviorEngine,
        onPetConnected: (conn) => this.bindPetConnection(conn, behaviorEngine, reminderService)
      })
      registerConfigHandlers(dispatcher, settings, async () => {
        const cfg = readConfig()
        await memoryService.updateConfig(cfg.memory)
        await behaviorEngine.updateConfig(cfg.behavior)
        await reminderService.updateConfig(cfg.reminders)
      })
      registerProfileHandlers(dispatcher, {
        profile,
        memoryEnabled: () => {
          try {
            return loadConfig(this.options.configPath).memory.enabled
          } catch {
            return true
          }
        }
      })
      registerPetHandlers(dispatcher, { engine: behaviorEngine })
      registerReminderHandlers(dispatcher, reminderService)
      registerMemoryBookHandlers(dispatcher, memoryBookService)

      const http = createServer((_req, res) => {
        res.statusCode = 404
        res.end('Not Found')
      })
      const wss = new WebSocketServer({ server: http, path: '/ws' })
      wss.on('connection', (ws) => this.handleConnection(ws, dispatcher))
      wss.on('error', (err) => console.error('[local-server] WS 服务错误：', (err as Error).message))
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject)
        http.listen(0, '127.0.0.1', () => resolve())
      })
      const address = http.address() as AddressInfo
      this.db = db
      this.http = http
      this.wss = wss
      this.dispatcher = dispatcher
      this.token = token
      this.appVersion = appVersion
      this.port = address.port
      this.started = true
      if (readConfig().memory.enabled) memoryService.start()
      behaviorEngine.start()
      reminderService.start()
      console.log(`[local-server] 已就绪 127.0.0.1:${this.port} pid=${process.pid}`)
      return this.readyInfo()
    } catch (err) {
      try {
        await db.close()
      } catch {
        /* ignore */
      }
      throw err
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return
    this.started = false
    for (const conn of this.connections) {
      void conn.shutdown()
      conn.close(1001, 'server stopping')
    }
    this.connections.clear()
    const reminderService = this.reminderService
    this.reminderService = null
    if (reminderService) {
      try {
        await reminderService.stop()
      } catch {
        /* ignore */
      }
    }
    const behaviorEngine = this.behaviorEngine
    this.behaviorEngine = null
    if (behaviorEngine) {
      try {
        await behaviorEngine.stop()
      } catch {
        /* ignore */
      }
    }
    const memoryService = this.memoryService
    this.memoryService = null
    if (memoryService) {
      try {
        await memoryService.stop()
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => {
      const wss = this.wss
      this.wss = null
      if (!wss) return resolve()
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      wss.close(finish)
      setTimeout(() => {
        try {
          for (const client of wss.clients) client.terminate()
        } catch {
          /* ignore */
        }
        finish()
      }, 300)
    })
    await new Promise<void>((resolve) => {
      const http = this.http
      this.http = null
      if (!http) return resolve()
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        resolve()
      }
      http.close(finish)
      http.closeAllConnections?.()
      setTimeout(finish, 300)
    })
    const db = this.db
    this.db = null
    if (db) {
      try {
        await db.close()
      } catch {
        /* ignore */
      }
    }
    this.dispatcher = null
  }

  /** 宠物窗 hello 通过后绑定行为/提醒通道（先到者得的逻辑由 BehaviorEngine 自己处理）。 */
  private bindPetConnection(
    conn: Connection,
    engine: BehaviorEngine,
    reminders: ReminderService
  ): void {
    const behaviorSink: BehaviorSink = {
      isClosed: () => conn.isClosed(),
      sendEvent: async (msgType: string, data?: unknown): Promise<boolean> => {
        if (conn.isClosed()) return false
        try {
          await conn.sendEvent(msgType, data ?? {})
          return true
        } catch {
          return false
        }
      }
    }
    engine.setConnection(behaviorSink)
    const reminderSink: ReminderSink = {
      isClosed: () => conn.isClosed(),
      deliver: async (delivery: ReminderDelivery): Promise<boolean> => {
        if (conn.isClosed()) return false
        const first = delivery.items[0] ?? null
        await conn.sendEvent('proactive', {
          message_id: delivery.message_id,
          text: delivery.text,
          emotion: delivery.emotion,
          kind: 'reminder',
          batch_id: delivery.batch_id,
          items: delivery.items.map((item) => ({
            id: item.event_id,
            reminder_id: item.reminder_id,
            text: item.text,
            due_at: item.due_at,
            late: item.late
          })),
          reminder_id: first ? first.reminder_id : null,
          due_at: first ? first.due_at : null,
          late: delivery.late
        })
        if (delivery.voice) {
          const voice = conn.voice
          if (voice && voice.available) {
            try {
              const reply = voice.openReply(
                {
                  error: async (code: string, message: string) => {
                    await conn.sendEvent('error', { code, message })
                  },
                  sendBinary: (frame: Buffer) => conn.sendBinary(frame)
                },
                delivery.message_id
              )
              reply.push(0, delivery.spoken_text)
              reply.markFinal(0)
              await reply.finish()
            } catch (err) {
              console.error(
                '[local-server] 提醒语音播报失败（气泡不受影响）：',
                (err as Error).message
              )
            }
          }
        }
        return true
      }
    }
    reminders.setConnection(reminderSink)
  }

  private readyInfo(): LocalServerReadyInfo {
    return { port: this.port, token: this.token, pid: process.pid, appVersion: this.appVersion }
  }

  private handleConnection(ws: WebSocket, dispatcher: Dispatcher): void {
    const conn = new Connection(ws)
    conn.voice = new VoiceOut({
      providerFactory: () => {
        const cfg = this.readConfig()
        return createTtsProvider(cfg.voice.provider, cfg.voice.voice)
      },
      enabled: () => this.readConfig().voice.enabled
    })
    this.connections.add(conn)
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        conn.enqueue(async () => {
          await conn.sendError('NOT_IMPLEMENTED', '二进制帧（音频）尚未实现')
        })
        return
      }
      const text = rawToText(raw)
      conn.enqueue(async () => {
        let msg
        try {
          msg = parseClientMessage(text)
        } catch (err) {
          if (err instanceof ProtocolError) {
            await conn.sendError(err.code, err.message, { fatal: err.fatal })
            if (err.fatal) {
              try {
                ws.close(1002, 'protocol error')
              } catch {
                /* ignore */
              }
            }
            return
          }
          throw err
        }
        if (!conn.authed && msg.type !== 'hello') {
          await conn.sendError('HELLO_REQUIRED', '请先发送 hello 完成鉴权', {
            replyTo: msg.envelope.id
          })
          return
        }
        await dispatcher.dispatch(conn, msg)
        if (conn.closeRequest) {
          const { code, reason } = conn.closeRequest
          conn.closeRequest = null
          try {
            ws.close(code, reason)
          } catch {
            /* ignore */
          }
        }
      })
    })
    ws.on('close', () => {
      this.connections.delete(conn)
      void conn.shutdown()
    })
    ws.on('error', (err) => {
      console.warn('[local-server] WS 连接错误：', (err as Error).message)
    })
  }
}
