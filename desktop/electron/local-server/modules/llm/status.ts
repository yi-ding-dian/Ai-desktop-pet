/**
 * 模型 + DeepSeek 账户余额状态（原 /internal/llm-status 端点）。
 *
 * 余额只对官方端点可用；自定义端点返回 custom_endpoint 不抛错。
 * 失败也返回 code/message（由主进程保留上一次成功的余额）。
 */
import { loadConfig, type AppConfigData } from '../../shared/config'
import {
  DEFAULT_PROFILE_ID,
  getActiveLlmKey,
  getLlmKeyForProfile,
  hasLlmKeyForProfile,
  type SecretLookupDeps
} from '../../shared/secrets'
import type { LlmProfileStatusItem, LlmStatusPayload } from '../../shared/types'

export interface LlmStatusDeps {
  configPath?: string
  secrets?: SecretLookupDeps
  /** 测试注入 fetch；缺省用全局 fetch */
  fetchImpl?: typeof fetch
  /** 余额接口超时（毫秒；默认 8s，与 Python 一致） */
  balanceTimeoutMs?: number
}

/** 官方 DeepSeek 端点才支持 /user/balance；自定义兼容端点返回 null。 */
export function balanceOrigin(baseUrl: string): string | null {
  const raw = (baseUrl || '').trim()
  if (!raw) return 'https://api.deepseek.com'
  try {
    const url = new URL(raw)
    const host = url.host.toLowerCase()
    if (host !== 'api.deepseek.com' && !host.endsWith('.api.deepseek.com')) return null
    return `${url.protocol}//${host}`
  } catch {
    return null
  }
}

function toNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function emptyPayload(model: string, baseUrl: string): LlmStatusPayload {
  return {
    configured: false,
    model,
    baseUrl,
    showBalance: false,
    showModel: false,
    showCost: false,
    thinkingLevel: 'high',
    balanceSupported: false,
    currency: '',
    total: null,
    granted: null,
    toppedUp: null,
    code: '',
    message: ''
  }
}

export async function getLlmStatusPayload(deps: LlmStatusDeps = {}): Promise<LlmStatusPayload> {
  let config: AppConfigData | null = null
  try {
    config = loadConfig(deps.configPath)
  } catch {
    config = null
  }

  let payload: LlmStatusPayload
  let key: string | null
  if (config) {
    payload = {
      ...emptyPayload(config.llm.model, config.llm.base_url),
      showBalance: config.agent.show_balance,
      showModel: config.agent.show_model,
      showCost: config.agent.show_cost,
      thinkingLevel: config.agent.thinking_level
    }
    const profiles: LlmProfileStatusItem[] = config.llm.profiles.map((item) => ({
      id: item.id,
      name: item.name,
      model: item.model,
      baseUrl: item.base_url,
      configured: false
    }))
    await Promise.all(
      profiles.map(async (item) => {
        item.configured = await hasLlmKeyForProfile(item.id, deps.secrets)
      })
    )
    payload.profiles = profiles
    payload.activeProfile = config.llm.active_profile || 'default'
    key = await getActiveLlmKey(config, deps.secrets)
  } else {
    payload = emptyPayload('', '')
    key = await getLlmKeyForProfile(DEFAULT_PROFILE_ID, deps.secrets)
  }
  payload.configured = Boolean(key)

  if (config && !payload.showBalance) return payload
  if (!key) {
    payload.code = 'no_key'
    payload.message = '还没有配置聊天模型'
    return payload
  }

  const origin = balanceOrigin(payload.baseUrl)
  if (origin === null) {
    payload.code = 'custom_endpoint'
    payload.message = '自定义端点不支持查询余额'
    return payload
  }

  payload.balanceSupported = true
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.balanceTimeoutMs ?? 8_000
  try {
    const response = await fetchImpl(`${origin}/user/balance`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (response.status !== 200) {
      payload.code = 'http_error'
      payload.message = `余额查询失败（HTTP ${response.status}）`
      return payload
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      payload.code = 'bad_response'
      payload.message = '余额响应解析失败'
      return payload
    }
    const rawInfos =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>).balance_infos
        : undefined
    const infos = Array.isArray(rawInfos)
      ? rawInfos.filter(
          (item): item is Record<string, unknown> =>
            typeof item === 'object' && item !== null && !Array.isArray(item)
        )
      : []
    if (infos.length === 0) {
      payload.code = 'bad_response'
      payload.message = '余额响应为空'
      return payload
    }
    const chosen =
      infos.find((item) => String(item.currency ?? '').toUpperCase() === 'CNY') ?? infos[0]
    payload.currency = String(chosen.currency ?? '')
    payload.total = toNumberOrNull(chosen.total_balance)
    payload.granted = toNumberOrNull(chosen.granted_balance)
    payload.toppedUp = toNumberOrNull(chosen.topped_up_balance)
    return payload
  } catch (err) {
    const name = (err as Error | undefined)?.name ?? ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      payload.code = 'timeout'
      payload.message = '余额查询超时'
    } else {
      payload.code = 'network'
      payload.message = '连不上 DeepSeek 余额接口'
    }
    return payload
  }
}
