/** 读取聊天 Key / 端点 / 模型名（任务模式复用；数据来自 local-server，渲染层拿不到这条通道）。 */
import { readLlmKeyConfig } from '../../local-server/modules/llm'
import type { LlmKeyPayload } from '../core/session'

export async function fetchLlmKey(): Promise<LlmKeyPayload> {
  let data
  try {
    data = await readLlmKeyConfig()
  } catch (err) {
    throw new Error(`读取聊天配置失败：${(err as Error).message}`)
  }
  if (!data.configured || !data.key) {
    throw new Error('还没有配置聊天模型，请先到「设置 → LLM」里配置 Key')
  }
  return { key: data.key, baseUrl: data.baseUrl, model: data.model }
}
