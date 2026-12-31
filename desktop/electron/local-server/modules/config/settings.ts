/**
 * 设置面板用例（对齐 Python 端 application/settings_service.py）：
 * 配置快照（key 只回掩码）、patch 校验/持久化/key 写入、测试连接（test_llm）。
 */
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  cloneConfig,
  ConfigError,
  defaultConfig,
  loadConfig,
  validateConfigObject,
  writeConfig,
  type AppConfigData
} from '../../shared/config'
import {
  DEFAULT_PROFILE_ID,
  deleteLlmKeyForProfile,
  getLlmKeyForProfile,
  maskSecret,
  setLlmKeyForProfile,
  type SecretLookupDeps,
  type SecretWriteDeps
} from '../../shared/secrets'

const ALLOWED_SECTIONS = [
  'llm',
  'pet',
  'voice',
  'behavior',
  'memory',
  'files',
  'reminders',
  'agent'
] as const
const KEY_FIELD = 'key'
const KEY_FIELD_IN_LLM = 'api_key'
const NOT_CONFIGURED_MESSAGE = '还没有配置 AI 服务，打开设置里选一个服务商即可'
const PROBE_TIMEOUT_MS = 10_000

export class ConfigInvalidError extends Error {}

export interface SettingsDeps {
  configPath?: string
  secrets?: SecretLookupDeps
  secretWrites?: SecretWriteDeps
  /** 测试注入 fetch（test_llm 探针） */
  fetchImpl?: typeof fetch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractKey(patch: Record<string, unknown>): string | null {
  let raw: unknown = patch[KEY_FIELD]
  if (raw === undefined) {
    const llmValues = patch.llm
    if (isRecord(llmValues)) raw = llmValues[KEY_FIELD_IN_LLM]
  }
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') throw new ConfigInvalidError('key 必须是字符串')
  const text = raw.trim()
  if (!text || text.includes('****')) return null
  return text
}

function safeDetail(text: string, key: string): string {
  let out = text
  if (key && key.length >= 8) out = out.split(key).join(maskSecret(key))
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > 160 ? `${out.slice(0, 160)}…` : out
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text()
    try {
      const data = JSON.parse(text) as unknown
      if (isRecord(data)) {
        const error = data.error
        if (typeof error === 'string') return error
        if (isRecord(error) && typeof error.message === 'string') return error.message
      }
    } catch {
      /* 非 JSON 错误体 */
    }
    return text
  } catch {
    return ''
  }
}

export class SettingsService {
  constructor(private readonly deps: SettingsDeps = {}) {}

  /** 配置快照：全量结构 + 各档案 LLM key 掩码（绝不回明文）。 */
  async snapshot(): Promise<Record<string, unknown>> {
    const config = loadConfig(this.deps.configPath)
    const data = cloneConfig(config) as unknown as Record<string, unknown>
    const llm = data.llm as Record<string, unknown>
    const activeId = String(llm.active_profile || DEFAULT_PROFILE_ID)
    const masked = maskSecret(await getLlmKeyForProfile(activeId, this.deps.secrets))
    llm.api_key = masked
    llm.key = masked
    const profiles = llm.profiles
    if (Array.isArray(profiles)) {
      for (const item of profiles) {
        if (isRecord(item) && typeof item.id === 'string') {
          item.api_key = maskSecret(await getLlmKeyForProfile(item.id, this.deps.secrets))
        }
      }
    }
    return data
  }

  /** 应用设置 patch：校验 → key 写入 → 写回 config.toml → 返回新快照（回执）。 */
  async applyPatch(patch: unknown): Promise<Record<string, unknown>> {
    let current: AppConfigData
    try {
      current = loadConfig(this.deps.configPath)
    } catch (err) {
      throw new ConfigInvalidError((err as Error).message)
    }
    const oldProfiles = new Set(current.llm.profiles.map((item) => item.id))
    const newConfig = this.mergeAndValidate(patch, current)
    if (!isRecord(patch)) throw new ConfigInvalidError('patch 必须是 JSON 对象')
    const newKey = extractKey(patch)
    if (newKey !== null) {
      const where = await setLlmKeyForProfile(
        newConfig.llm.active_profile,
        newKey,
        this.deps.secretWrites
      )
      console.log(
        `[local-server] LLM key 已更新（档案：${newConfig.llm.active_profile}，落点：${where}，明文不落日志）`
      )
    }
    const newIds = new Set(newConfig.llm.profiles.map((item) => item.id))
    for (const removed of Array.from(oldProfiles).sort()) {
      if (removed !== DEFAULT_PROFILE_ID && !newIds.has(removed)) {
        await deleteLlmKeyForProfile(removed, this.deps.secretWrites)
      }
    }
    try {
      writeConfig(newConfig, this.deps.configPath)
    } catch (err) {
      throw new ConfigInvalidError(`保存配置失败：${(err as Error).message}`)
    }
    return this.snapshot()
  }

  /** 测试连接：最小 chat 请求验证鉴权与地址 + 尽力拉 /models 列表。 */
  async testLlm(input: {
    base_url?: string | null
    model?: string | null
    key?: string | null
    profile_id?: string | null
  }): Promise<{ ok: boolean; message: string; models?: string[] }> {
    let config: AppConfigData
    try {
      config = loadConfig(this.deps.configPath)
    } catch {
      config = defaultConfig()
    }
    const baseUrl = String(input.base_url || config.llm.base_url || '').trim()
    const model = String(input.model || config.llm.model || '').trim()
    if (!baseUrl) return { ok: false, message: NOT_CONFIGURED_MESSAGE }
    let key = String(input.key ?? '').trim()
    if (!key) {
      const pid = input.profile_id || config.llm.active_profile || DEFAULT_PROFILE_ID
      key = (await getLlmKeyForProfile(pid, this.deps.secrets)) ?? ''
      if (!key) return { ok: false, message: '未配置 LLM API key，请在设置中填写后再试' }
    }
    const base = baseUrl.replace(/\/+$/, '')
    const fetchImpl = this.deps.fetchImpl ?? fetch
    let ok = false
    let message = ''
    try {
      const response = await fetchImpl(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1
        }),
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (response.status >= 200 && response.status < 300) {
        ok = true
        message = `连接成功（model=${model}）`
      } else if (response.status === 401) {
        message = 'API key 无效或无权限（401），请检查设置中的 key'
      } else if (response.status === 403) {
        message = 'API key 被拒绝（403），请检查该 key 的权限'
      } else if (response.status === 429) {
        message = '触发服务商限流（429），请稍后重试'
      } else if ([400, 404, 422].includes(response.status)) {
        const detail = safeDetail(await errorDetail(response), key)
        message = `请求被服务商拒绝：${detail || `HTTP ${response.status}`}`
      } else {
        const detail = safeDetail(await errorDetail(response), key)
        message = `上游服务错误（HTTP ${response.status}）：${detail}`
      }
    } catch (err) {
      const name = (err as Error | undefined)?.name ?? ''
      if (name === 'TimeoutError' || name === 'AbortError') {
        message = '请求超时（10s），请检查网络或稍后重试'
      } else if (err instanceof TypeError) {
        message = '无法连接 LLM 服务，请检查网络与服务地址'
      } else {
        message = `LLM 调用失败：${safeDetail(String((err as Error)?.message ?? err), key)}`
      }
    }

    let models: string[] | undefined
    try {
      const response = await fetchImpl(`${base}/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (response.status >= 200 && response.status < 300) {
        const data = (await response.json()) as unknown
        if (isRecord(data) && Array.isArray(data.data)) {
          const ids = data.data
            .map((item) => (isRecord(item) && typeof item.id === 'string' ? item.id : ''))
            .filter(Boolean)
          if (ids.length > 0) models = ids
        }
      }
    } catch {
      /* 拉模型列表失败不影响 ok 结论 */
    }
    return models ? { ok, message, models } : { ok, message }
  }

  // ---------------------------------------------------------------- 内部实现

  private mergeAndValidate(patch: unknown, current: AppConfigData): AppConfigData {
    if (!isRecord(patch)) throw new ConfigInvalidError('patch 必须是 JSON 对象')
    const allowed = new Set<string>([...ALLOWED_SECTIONS, KEY_FIELD])
    const unknown = Object.keys(patch)
      .filter((key) => !allowed.has(key))
      .sort()
    if (unknown.length > 0) {
      throw new ConfigInvalidError(`不支持的配置项：${unknown.join(', ')}`)
    }

    const merged = cloneConfig(current) as unknown as Record<string, Record<string, unknown>>
    for (const [section, values] of Object.entries(patch)) {
      if (section === KEY_FIELD) continue
      if (!isRecord(values)) {
        throw new ConfigInvalidError(`${section} 必须是对象（如 {"${section}": {...}}）`)
      }
      const configValues: Record<string, unknown> = { ...values }
      if (section === 'llm') delete configValues[KEY_FIELD_IN_LLM]
      const known = new Set(Object.keys(merged[section] ?? {}))
      const unknownFields = Object.keys(configValues)
        .filter((key) => !known.has(key))
        .sort()
      if (unknownFields.length > 0) {
        throw new ConfigInvalidError(
          `${section} 下不支持的字段：${unknownFields.join(', ')}`
        )
      }
      if (section === 'llm') {
        const mergedLlm = merged.llm
        if (Array.isArray(configValues.profiles)) {
          const profiles = configValues.profiles
          const ids = profiles
            .filter(isRecord)
            .map((item) => (typeof item.id === 'string' ? item.id : ''))
            .filter(Boolean)
          const requested = configValues.active_profile
          let activeId =
            typeof requested === 'string' && requested
              ? requested
              : String(mergedLlm.active_profile || 'default')
          if (!ids.includes(activeId)) {
            activeId = ids.includes('default') ? 'default' : ids[0] ?? 'default'
          }
          const activeItem = profiles.find(
            (item): item is Record<string, unknown> => isRecord(item) && item.id === activeId
          )
          if (activeItem) {
            if ('base_url' in activeItem) mergedLlm.base_url = activeItem.base_url
            if ('model' in activeItem) mergedLlm.model = activeItem.model
          }
        } else {
          const profiles = Array.isArray(mergedLlm.profiles)
            ? (mergedLlm.profiles as Array<Record<string, unknown>>)
            : []
          const requested = configValues.active_profile
          const activeId =
            typeof requested === 'string' && requested
              ? requested
              : String(mergedLlm.active_profile || 'default')
          const target = profiles.find((item) => item.id === activeId)
          if (target) {
            if ('base_url' in configValues) target.base_url = configValues.base_url
            else mergedLlm.base_url = target.base_url ?? mergedLlm.base_url ?? ''
            if ('model' in configValues) target.model = configValues.model
            else mergedLlm.model = target.model ?? mergedLlm.model ?? ''
          }
          mergedLlm.profiles = profiles
        }
      }
      for (const [key, value] of Object.entries(configValues)) {
        merged[section][key] = value
      }
      if (section === 'llm' && Array.isArray(configValues.profiles)) {
        // configValues.profiles 已在上面赋值；确保主字段同步使用校验后的值
        merged.llm.profiles = configValues.profiles as unknown as Record<string, unknown>[]
      }
    }

    const agentValues = patch.agent
    if (isRecord(agentValues)) {
      const workspace = agentValues.default_workspace
      if (typeof workspace === 'string' && workspace.trim()) {
        const target = workspace.trim()
        if (isAbsolute(target)) {
          let isDir = false
          try {
            isDir = statSync(target).isDirectory()
          } catch {
            isDir = false
          }
          if (!isDir) {
            throw new ConfigInvalidError('默认工作区不存在或不是文件夹，请重新选择')
          }
        }
      }
    }

    try {
      return validateConfigObject(merged)
    } catch (err) {
      if (err instanceof ConfigError) throw new ConfigInvalidError(err.message)
      throw err
    }
  }
}
