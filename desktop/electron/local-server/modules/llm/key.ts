/**
 * 任务模式读取聊天 LLM 配置（原 /internal/llm-key 端点）。
 *
 * 返回当前生效档案的 key / 端点 / 模型名；key 只在内存中交给主进程，
 * 不落盘、不写日志、不下发渲染层。
 */
import { loadConfig } from '../../shared/config'
import { DEFAULT_PROFILE_ID, getActiveLlmKey, getLlmKeyForProfile, type SecretLookupDeps } from '../../shared/secrets'
import type { LlmKeyConfig } from '../../shared/types'

export interface LlmKeyDeps {
  configPath?: string
  secrets?: SecretLookupDeps
}

export async function readLlmKeyConfig(deps: LlmKeyDeps = {}): Promise<LlmKeyConfig> {
  let baseUrl = ''
  let model = ''
  let key: string | null = null
  try {
    const config = loadConfig(deps.configPath)
    baseUrl = config.llm.base_url
    model = config.llm.model
    key = await getActiveLlmKey(config, deps.secrets)
  } catch {
    // 配置损坏不影响端点（返回未配置态）；key 读取链回退默认档案
    key = await getLlmKeyForProfile(DEFAULT_PROFILE_ID, deps.secrets)
  }
  return { configured: Boolean(key), key: key ?? '', baseUrl, model }
}
