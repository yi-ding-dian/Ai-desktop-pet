/**
 * 切换当前 LLM 配置档案 / 模型（原 /internal/llm-switch 端点）。
 *
 * 校验后写回 config.toml（保留注释）；Python 对话进程经 config.toml 变更监听热重装配
 * （见 backend/application/config_watcher.py），下一轮对话 / 新任务生效。
 */
import { loadConfig, updateConfigFile, type TomlEdit } from '../../shared/config'
import type { LlmSwitchRequest, LlmSwitchResult } from '../../shared/types'

export interface LlmSwitchDeps {
  configPath?: string
}

export async function switchLlm(
  request: LlmSwitchRequest,
  deps: LlmSwitchDeps = {}
): Promise<LlmSwitchResult> {
  let activeProfilePatch: string | undefined
  let modelPatch: string | undefined
  if (request.profileId !== undefined && request.profileId !== null) {
    if (typeof request.profileId !== 'string' || !request.profileId.trim()) {
      return { ok: false, error: '配置 id 不合法' }
    }
    activeProfilePatch = request.profileId.trim()
  }
  if (request.model !== undefined && request.model !== null) {
    if (typeof request.model !== 'string' || !request.model.trim()) {
      return { ok: false, error: '模型名不能为空' }
    }
    modelPatch = request.model.trim()
  }
  if (!activeProfilePatch && !modelPatch) {
    return { ok: false, error: '缺少要修改的配置' }
  }

  let config
  try {
    config = loadConfig(deps.configPath)
  } catch {
    return { ok: false, error: '读取配置失败' }
  }
  const ids = config.llm.profiles.map((item) => item.id)
  if (activeProfilePatch && ids.length > 0 && !ids.includes(activeProfilePatch)) {
    return { ok: false, error: '配置不存在' }
  }

  const newActive = activeProfilePatch ?? (config.llm.active_profile || 'default')
  const target =
    config.llm.profiles.find((item) => item.id === newActive) ?? config.llm.profiles[0]
  if (!target) return { ok: false, error: '配置不存在' }
  const newBaseUrl = target.base_url
  const newModel = modelPatch ?? target.model

  const edits: TomlEdit[] = [
    { kind: 'table', table: 'llm', key: 'active_profile', value: newActive },
    { kind: 'table', table: 'llm', key: 'base_url', value: newBaseUrl },
    { kind: 'table', table: 'llm', key: 'model', value: newModel }
  ]
  if (modelPatch) {
    edits.push({
      kind: 'array-table',
      table: 'llm.profiles',
      matchKey: 'id',
      matchValue: target.id,
      key: 'model',
      value: newModel
    })
  }
  try {
    updateConfigFile(edits, deps.configPath)
  } catch {
    return { ok: false, error: '保存失败' }
  }
  return { ok: true, activeProfile: newActive, model: newModel }
}
