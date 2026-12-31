/**
 * LLM API key 读取链与脱敏（对齐 Python 端 shared/secrets.py）。
 *
 * 读取优先级：环境变量 PET_LLM_KEY → 系统 keyring → 本地文件 llm_secret.json（600）。
 *  - Linux：https://specifications.freedesktop.org/secret-service 协议（经 dbus-next 持久连接，
 *    与 Python keyring 写入的条目同名兼容：service=ai-desktop-pet，username=llm_api_key[:<profileId>]）；
 *  - macOS：security 命令（generic password 条目，与 Python keyring 同名）；
 *  - Windows：暂不支持读系统凭据，回退 llm_secret.json / 环境变量。
 *
 * 安全红线：key 明文不得出现在日志/异常信息里；需要展示时走 maskSecret。
 */
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensureDataDir, getDataDir } from './paths'
import type { AppConfigData } from './config'

export const ENV_KEY_NAME = 'PET_LLM_KEY'
export const KEYRING_SERVICE = 'ai-desktop-pet'
export const KEYRING_USERNAME = 'llm_api_key'
export const SECRET_FILE_NAME = 'llm_secret.json'
export const DEFAULT_PROFILE_ID = 'default'
const SECRET_FILE_MODE = 0o600
/** keyring 读取短缓存（毫秒）：一次 llm-status 轮询里避免每个档案重复建 D-Bus 连接；改 key 后 1.5s 内生效 */
const KEYRING_CACHE_TTL_MS = 1_500
/** Secret Service 读取超时：D-Bus 不可用时 getProxyObject 不会 reject，必须兜底避免卡住任务流程 */
const KEYRING_TIMEOUT_MS = 2_500

export function secretFilePath(): string {
  return join(getDataDir(), SECRET_FILE_NAME)
}

export function maskSecret(secret?: string | null): string {
  if (!secret) return '(未配置)'
  if (secret.length <= 8) return '****'
  return `${secret.slice(0, 3)}****${secret.slice(-4)}`
}

export interface SecretLookupDeps {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** macOS 读取用：执行系统命令并返回 stdout（失败返回 null）；测试注入用 */
  execText?: (command: string, args: string[]) => Promise<string | null>
  /** 测试注入：替代 Linux Secret Service 读取实现（参数为 keyring username） */
  keyringReadImpl?: (username: string) => Promise<string | null>
  cacheTtlMs?: number
}

function defaultExecText(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        args,
        { timeout: 4_000, maxBuffer: 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err) resolve(null)
          else resolve(String(stdout ?? ''))
        }
      )
    } catch {
      resolve(null)
    }
  })
}

function keyringUsername(profileId?: string | null): string {
  const pid = (profileId || '').trim()
  if (!pid || pid === DEFAULT_PROFILE_ID) return KEYRING_USERNAME
  return `${KEYRING_USERNAME}:${pid}`
}

// ---------------------------------------------------------------- Secret Service（Linux，dbus-next）

interface DbusLike {
  sessionBus(): {
    getProxyObject(
      name: string,
      path: string
    ): Promise<{ getInterface(name: string): Record<string, (...args: unknown[]) => Promise<unknown>> }>
    disconnect(): void
  }
  Variant: new (signature: string, value: unknown) => unknown
}

let dbusModule: DbusLike | null | undefined

async function loadDbus(): Promise<DbusLike | null> {
  if (dbusModule !== undefined) return dbusModule
  try {
    // 变量形式模块名：保留运行时 import()（ESM 测试 bundle / CJS 主进程产物都适用）
    const moduleName = 'dbus-next'
    const mod = (await import(moduleName)) as unknown as { default?: DbusLike } & DbusLike
    const candidate = (mod.default ?? mod) as DbusLike
    dbusModule = candidate && typeof candidate.sessionBus === 'function' ? candidate : null
  } catch {
    dbusModule = null
  }
  return dbusModule
}

async function readKeyringLinux(username: string): Promise<string | null> {
  const dbus = await loadDbus()
  if (!dbus) return null
  let bus: ReturnType<DbusLike['sessionBus']> | null = null
  let timer: NodeJS.Timeout | undefined
  try {
    bus = dbus.sessionBus()
    const activeBus = bus
    const emitter = activeBus as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void
    }
    // 无桌面会话/总线错误时 MessageBus 会发 error 事件；不监听会变成未捕获异常
    emitter.on?.('error', () => undefined)
    const work = (async (): Promise<string | null> => {
      const serviceObject = await activeBus.getProxyObject('org.freedesktop.secrets', '/org/freedesktop/secrets')
      const service = serviceObject.getInterface('org.freedesktop.Secret.Service') as unknown as {
        OpenSession(algorithm: string, input: unknown): Promise<[unknown, string]>
        SearchItems(attributes: Record<string, string>): Promise<[string[], string[]]>
        Unlock(objects: string[]): Promise<[Record<string, string>, string]>
      }
      const open = await service.OpenSession('plain', new dbus!.Variant('s', ''))
      const sessionPath = Array.isArray(open) ? open[1] : undefined
      if (!sessionPath) return null
      const search = await service.SearchItems({ service: KEYRING_SERVICE, username })
      const unlocked = Array.isArray(search) ? search[0] ?? [] : []
      const locked = Array.isArray(search) ? search[1] ?? [] : []
      let itemPath: string | undefined = unlocked[0]
      if (!itemPath && locked.length > 0) {
        try {
          const unlockResult = await service.Unlock(locked)
          const unlockedMap = Array.isArray(unlockResult) ? unlockResult[0] : undefined
          const promptPath = Array.isArray(unlockResult) ? unlockResult[1] : undefined
          if (promptPath && promptPath !== '/') return null
          itemPath = unlockedMap ? Object.keys(unlockedMap)[0] : undefined
        } catch {
          return null
        }
      }
      if (!itemPath) return null
      const itemObject = await activeBus.getProxyObject('org.freedesktop.secrets', itemPath)
      const item = itemObject.getInterface('org.freedesktop.Secret.Item') as unknown as {
        GetSecret(session: string): Promise<unknown[]>
      }
      const secret = await item.GetSecret(sessionPath)
      const raw = Array.isArray(secret) ? secret[2] : undefined
      if (raw === undefined || raw === null) return null
      let buffer: Buffer
      if (typeof raw === 'string') buffer = Buffer.from(raw, 'utf-8')
      else if (Buffer.isBuffer(raw)) buffer = raw
      else if (raw instanceof Uint8Array) buffer = Buffer.from(raw)
      else if (Array.isArray(raw)) buffer = Buffer.from(raw as number[])
      else return null
      const value = buffer.toString('utf-8').replace(/\u0000+$/g, '').trim()
      return value || null
    })()
    const timeout = new Promise<null>((resolve) => {
      // 不 unref：测试/无其它句柄环境下也要能等到超时结果（结束后会 clearTimeout）
      timer = setTimeout(() => resolve(null), KEYRING_TIMEOUT_MS)
    })
    const result = await Promise.race([work, timeout])
    if (result === null) work.catch(() => undefined)
    return result
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
    try {
      bus?.disconnect()
    } catch {
      /* 断开失败不影响结果 */
    }
  }
}

async function writeKeyringLinux(username: string, key: string | null): Promise<boolean> {
  const dbus = await loadDbus()
  if (!dbus) return false
  let bus: ReturnType<DbusLike['sessionBus']> | null = null
  let timer: NodeJS.Timeout | undefined
  try {
    bus = dbus.sessionBus()
    const activeBus = bus
    const emitter = activeBus as unknown as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void
    }
    emitter.on?.('error', () => undefined)
    const work = (async (): Promise<boolean> => {
      const serviceObject = await activeBus.getProxyObject('org.freedesktop.secrets', '/org/freedesktop/secrets')
      const service = serviceObject.getInterface('org.freedesktop.Secret.Service') as unknown as {
        OpenSession(algorithm: string, input: unknown): Promise<[unknown, string]>
        SearchItems(attributes: Record<string, string>): Promise<[string[], string[]]>
        ReadAlias(alias: string): Promise<string>
      }
      const attributes = { service: KEYRING_SERVICE, username }
      if (key === null) {
        // 删除条目：找到已解锁条目后 Delete（不存在视为成功）
        const search = await service.SearchItems(attributes)
        const unlocked = Array.isArray(search) ? search[0] ?? [] : []
        if (unlocked.length === 0) return true
        for (const itemPath of unlocked) {
          const itemObject = await activeBus.getProxyObject('org.freedesktop.secrets', itemPath)
          const item = itemObject.getInterface('org.freedesktop.Secret.Item') as unknown as {
            Delete(): Promise<unknown>
          }
          await item.Delete()
        }
        return true
      }
      const open = await service.OpenSession('plain', new dbus!.Variant('s', ''))
      const sessionPath = Array.isArray(open) ? open[1] : undefined
      if (!sessionPath) return false
      const collectionPath = await service.ReadAlias('default')
      if (!collectionPath || collectionPath === '/') return false
      const collectionObject = await activeBus.getProxyObject('org.freedesktop.secrets', collectionPath)
      const collection = collectionObject.getInterface('org.freedesktop.Secret.Collection') as unknown as {
        CreateItem(
          properties: Record<string, unknown>,
          secret: unknown[],
          replace: boolean
        ): Promise<[string, string]>
      }
      const properties = {
        'org.freedesktop.Secret.Item.Label': new dbus!.Variant('s', `ai-desktop-pet ${username}`),
        'org.freedesktop.Secret.Item.Attributes': new dbus!.Variant('a{ss}', attributes)
      }
      const secret = [sessionPath, {}, Buffer.from(key, 'utf-8'), 'text/plain']
      const created = await collection.CreateItem(properties, secret, true)
      const itemPath = Array.isArray(created) ? created[0] : undefined
      const promptPath = Array.isArray(created) ? created[1] : undefined
      if (itemPath && itemPath !== '/') return true
      if (promptPath && promptPath !== '/') {
        try {
          const promptObject = await activeBus.getProxyObject('org.freedesktop.secrets', promptPath)
          const prompt = promptObject.getInterface('org.freedesktop.Secret.Prompt') as unknown as {
            Prompt(windowId: string): Promise<unknown>
          }
          await prompt.Prompt('')
          return true
        } catch {
          return false
        }
      }
      return false
    })()
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), KEYRING_TIMEOUT_MS)
    })
    const result = await Promise.race([work, timeout])
    if (!result) work.catch(() => undefined)
    return result
  } catch {
    return false
  } finally {
    if (timer) clearTimeout(timer)
    try {
      bus?.disconnect()
    } catch {
      /* 断开失败不影响结果 */
    }
  }
}

// ---------------------------------------------------------------- macOS（security 命令）

async function readKeyringMac(
  username: string,
  execText: (cmd: string, args: string[]) => Promise<string | null>
): Promise<string | null> {
  const out = await execText('security', [
    'find-generic-password',
    '-s',
    KEYRING_SERVICE,
    '-a',
    username,
    '-w'
  ])
  return out ? out.replace(/\r?\n$/, '') : null
}

// ---------------------------------------------------------------- keyring 读取（带短缓存）

const keyringCache = new Map<string, { value: string | null; at: number }>()

async function keyringRead(username: string, deps?: SecretLookupDeps): Promise<string | null> {
  const platform = deps?.platform ?? process.platform
  const execText = deps?.execText ?? defaultExecText
  const useCache = !deps?.keyringReadImpl && !deps?.execText
  const ttl = deps?.cacheTtlMs ?? KEYRING_CACHE_TTL_MS
  if (useCache && ttl > 0) {
    const hit = keyringCache.get(username)
    if (hit && Date.now() - hit.at < ttl) return hit.value
  }
  let value: string | null = null
  try {
    if (platform === 'linux') {
      value = deps?.keyringReadImpl
        ? await deps.keyringReadImpl(username)
        : await readKeyringLinux(username)
    } else if (platform === 'darwin') {
      value = await readKeyringMac(username, execText)
    }
  } catch {
    value = null
  }
  if (value !== null) value = value.trim() || null
  if (useCache && ttl > 0) keyringCache.set(username, { value, at: Date.now() })
  return value
}

// ---------------------------------------------------------------- 文件兜底

interface SecretFileData {
  llm_api_key?: string
  profiles?: Record<string, string>
}

function loadSecretData(): SecretFileData {
  try {
    const raw = JSON.parse(readFileSync(secretFilePath(), 'utf-8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as SecretFileData
    return {}
  } catch {
    return {}
  }
}

function fileKeyFor(profileId?: string | null): string | null {
  const pid = (profileId || '').trim()
  const data = loadSecretData()
  if (!pid || pid === DEFAULT_PROFILE_ID) {
    const value = typeof data.llm_api_key === 'string' ? data.llm_api_key.trim() : ''
    return value || null
  }
  const profiles = data.profiles
  if (!profiles || typeof profiles !== 'object') return null
  const value = typeof profiles[pid] === 'string' ? profiles[pid].trim() : ''
  return value || null
}

/** 写 key 到兜底文件（保留其它档案；600 权限，原子替换）。 */
function writeSecretData(data: SecretFileData): string {
  const path = secretFilePath()
  const tmp = join(getDataDir(), `.secret-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  mkdirSync(getDataDir(), { recursive: true })
  writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf-8', mode: SECRET_FILE_MODE })
  chmodSync(tmp, SECRET_FILE_MODE)
  renameSync(tmp, path)
  return path
}

export function writeSecretFile(key: string, profileId?: string | null): string {
  ensureDataDir()
  const data = loadSecretData()
  const pid = (profileId || '').trim() || DEFAULT_PROFILE_ID
  if (pid === DEFAULT_PROFILE_ID) {
    data.llm_api_key = key
  } else {
    if (!data.profiles || typeof data.profiles !== 'object') data.profiles = {}
    data.profiles[pid] = key
  }
  return writeSecretData(data)
}

export interface SecretWriteDeps {
  platform?: NodeJS.Platform
  /** 测试注入：写入/删除系统 keyring 实现（key=null 表示删除）；缺省真实 keyring */
  keyringWriteImpl?: (username: string, key: string | null) => Promise<boolean>
  execText?: (command: string, args: string[]) => Promise<string | null>
}

async function keyringWrite(
  username: string,
  key: string | null,
  deps?: SecretWriteDeps
): Promise<boolean> {
  const platform = deps?.platform ?? process.platform
  const execText = deps?.execText ?? defaultExecText
  try {
    if (deps?.keyringWriteImpl) return await deps.keyringWriteImpl(username, key)
    if (platform === 'linux') return await writeKeyringLinux(username, key)
    if (platform === 'darwin') {
      if (key === null) {
        const out = await execText('security', [
          'delete-generic-password',
          '-s',
          KEYRING_SERVICE,
          '-a',
          username
        ])
        void out
        return true
      }
      const out = await execText('security', [
        'add-generic-password',
        '-s',
        KEYRING_SERVICE,
        '-a',
        username,
        '-w',
        key,
        '-U'
      ])
      return out !== null
    }
    return false
  } catch {
    return false
  }
}

/** 持久化指定档案的 key（keyring 优先，失败落 600 文件）；返回落点描述（不含 key 本身）。 */
export async function setLlmKeyForProfile(
  profileId: string | null | undefined,
  key: string,
  deps: SecretWriteDeps = {}
): Promise<string> {
  const text = (key ?? '').trim()
  if (!text) throw new Error('key 不能为空')
  const username = keyringUsername(profileId)
  const ok = await keyringWrite(username, text, deps)
  keyringCache.clear()
  if (ok) return 'keyring'
  return `file:${writeSecretFile(text, profileId)}`
}

/** 删除某个非默认档案的 key（default 不删；删除档案时调用）。 */
export async function deleteLlmKeyForProfile(
  profileId: string | null | undefined,
  deps: SecretWriteDeps = {}
): Promise<void> {
  const pid = (profileId || '').trim()
  if (!pid || pid === DEFAULT_PROFILE_ID) return
  await keyringWrite(keyringUsername(pid), null, deps)
  keyringCache.clear()
  if (!existsSync(secretFilePath())) return
  const data = loadSecretData()
  if (data.profiles && typeof data.profiles === 'object') {
    delete data.profiles[pid]
    try {
      writeSecretData(data)
    } catch {
      /* 文件清理失败忽略 */
    }
  }
}

// ---------------------------------------------------------------- 对外读取链

/** 按优先级读取指定档案的 key（空 / default 走旧条目；其它按档案）；未配置返回 null。 */
export async function getLlmKeyForProfile(
  profileId?: string | null,
  deps?: SecretLookupDeps
): Promise<string | null> {
  const env = deps?.env ?? process.env
  const envKey = (env[ENV_KEY_NAME] ?? '').trim()
  if (envKey) return envKey
  const ring = await keyringRead(keyringUsername(profileId), deps)
  if (ring) return ring
  return fileKeyFor(profileId)
}

/** 当前生效档案的 LLM API key（对话/搜索/任务共用）。 */
export async function getActiveLlmKey(config: AppConfigData, deps?: SecretLookupDeps): Promise<string | null> {
  const pid = (config.llm.active_profile || '').trim() || DEFAULT_PROFILE_ID
  if (pid === DEFAULT_PROFILE_ID) return getLlmKeyForProfile(DEFAULT_PROFILE_ID, deps)
  return getLlmKeyForProfile(pid, deps)
}

/** 某档案是否配置了 key（不读出明文；仅供 llm-status 的配置列表用）。 */
export async function hasLlmKeyForProfile(
  profileId?: string | null,
  deps?: SecretLookupDeps
): Promise<boolean> {
  const env = deps?.env ?? process.env
  if ((env[ENV_KEY_NAME] ?? '').trim()) return true
  const ring = await keyringRead(keyringUsername(profileId), deps)
  if (ring) return true
  return fileKeyFor(profileId) !== null
}

/** 清理 keyring 读取缓存（测试/手动切换后强制刷新用）。 */
export function clearKeyringCache(): void {
  keyringCache.clear()
}

/** 当前生效档案 id（读配置失败回退 default）。 */
export function activeProfileId(config: AppConfigData | null): string {
  const pid = config?.llm?.active_profile ? String(config.llm.active_profile).trim() : ''
  return pid || DEFAULT_PROFILE_ID
}

export function secretFileExists(): boolean {
  return existsSync(secretFilePath())
}
