/**
 * 任务模式配置（原 /internal/agent-config GET/POST 端点）：
 * 默认工作区、思考强度、自动压缩开关的读取与写回（保留 config.toml 注释）。
 */
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { loadConfig, updateConfigFile, type TomlEdit } from '../../shared/config'
import type { AgentConfigPayload, AgentConfigSaveResult } from '../../shared/types'

function configErrorPayload(): AgentConfigPayload {
  return {
    defaultWorkspace: '',
    thinkingLevel: 'high',
    autoCompact: true,
    configError: true
  }
}

/** 读取任务模式配置；配置损坏时标记 configError（由主进程报错，不静默换目录）。 */
export function getAgentConfig(configPath?: string): AgentConfigPayload {
  try {
    const config = loadConfig(configPath)
    return {
      defaultWorkspace: config.agent.default_workspace,
      thinkingLevel: config.agent.thinking_level,
      autoCompact: config.agent.auto_compact
    }
  } catch {
    return configErrorPayload()
  }
}

export interface AgentConfigPatch {
  defaultWorkspace?: unknown
  thinkingLevel?: unknown
}

/** 写回任务模式配置（两个字段都可选；只传哪个就只改哪个）。 */
export function setAgentConfig(
  patch: AgentConfigPatch,
  configPath?: string
): AgentConfigSaveResult {
  const hasWorkspace = patch.defaultWorkspace !== undefined && patch.defaultWorkspace !== null
  const hasThinking = patch.thinkingLevel !== undefined && patch.thinkingLevel !== null
  if (!hasWorkspace && !hasThinking) {
    return { ok: false, code: 'INVALID_PATCH', message: '没有要保存的配置' }
  }

  let workspaceText: string | null = null
  if (hasWorkspace) {
    if (typeof patch.defaultWorkspace !== 'string') {
      return { ok: false, code: 'INVALID_PATH', message: '工作区路径格式不正确' }
    }
    workspaceText = patch.defaultWorkspace.trim()
    if (workspaceText) {
      if (workspaceText.includes('\x00') || workspaceText.startsWith('\\\\')) {
        return { ok: false, code: 'INVALID_PATH', message: '不支持这个工作区路径' }
      }
      if (!isAbsolute(workspaceText) || dirname(workspaceText) === workspaceText) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: '工作区必须是绝对路径，且不能是磁盘根目录'
        }
      }
      let validDir = false
      try {
        validDir = existsSync(workspaceText) && statSync(workspaceText).isDirectory()
      } catch {
        validDir = false
      }
      if (!validDir) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          message: '这个目录不存在或不是文件夹，请重新选择～'
        }
      }
    }
  }

  let thinkingText: 'low' | 'high' | 'max' | null = null
  if (hasThinking) {
    if (
      patch.thinkingLevel !== 'low' &&
      patch.thinkingLevel !== 'high' &&
      patch.thinkingLevel !== 'max'
    ) {
      return {
        ok: false,
        code: 'INVALID_THINKING',
        message: '思考强度只能是 low / high / max'
      }
    }
    thinkingText = patch.thinkingLevel
  }

  try {
    const config = loadConfig(configPath)
    const edits: TomlEdit[] = []
    if (workspaceText !== null) {
      edits.push({ kind: 'table', table: 'agent', key: 'default_workspace', value: workspaceText })
    }
    if (thinkingText !== null) {
      edits.push({ kind: 'table', table: 'agent', key: 'thinking_level', value: thinkingText })
    }
    if (edits.length > 0) updateConfigFile(edits, configPath)
    return {
      ok: true,
      defaultWorkspace:
        workspaceText !== null ? workspaceText : config.agent.default_workspace,
      thinkingLevel: thinkingText !== null ? thinkingText : config.agent.thinking_level
    }
  } catch {
    return { ok: false, code: 'SAVE_FAILED', message: '保存失败，请稍后再试～' }
  }
}
