/** 命令执行工具（每次调用由 service 决定是否弹确认卡；Linux 默认在沙箱内执行）。 */
import { Type } from 'typebox'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { isSandboxedMode, resolveBashSandbox } from '../sandbox/plan'
import { BASH_DEFAULT_TIMEOUT, BASH_MAX_TIMEOUT, runCommand } from './shell'
import type { ToolContext } from './common'

const BASH_DESCRIPTION =
  '在工作区目录下执行一条 shell 命令（跑测试、构建、运行脚本、git 等）。' +
  '列目录/读文件/搜内容请用 list_files / read_file / search_text，不要用 ls/find/cat/grep/sed 等替代；' +
  '改文件用 edit_file / write_file。当前目录已经是任务工作区根目录，' +
  '直接用相对路径，不要重复 `cd <工作区> && ...`；需要子目录时再 cd 子目录。' +
  'Linux 上默认在沙箱内执行：系统只读、仅工作区可写、/tmp 独立、默认断网；' +
  '需要联网（装依赖/下载）时传 network=true，需要离开沙箱（启动 GUI 程序、系统级操作）时传 outside=true，' +
  '两者都会请用户确认。超时默认 120 秒。'

export function createBashTool(root: string, ctx: ToolContext): AgentTool {
  const bash: AgentTool = {
    name: 'bash',
    executionMode: 'sequential',
    label: '执行命令',
    description: BASH_DESCRIPTION,
    parameters: Type.Object({
      command: Type.String({ description: '要执行的完整命令' }),
      timeout_ms: Type.Optional(
        Type.Number({ description: '超时毫秒数，默认 120000，上限 600000' })
      ),
      network: Type.Optional(
        Type.Boolean({
          description: '沙箱内允许联网（默认断网；沙箱内因断网失败时再传，会请用户确认）'
        })
      ),
      outside: Type.Optional(
        Type.Boolean({
          description: '离开沙箱在宿主执行（默认沙箱内；需要 GUI 程序/系统级操作时传，会请用户确认）'
        })
      )
    }),
    execute: async (_id, params, signal, onUpdate) => {
      const p = params as {
        command: string
        timeout_ms?: number
        network?: boolean
        outside?: boolean
      }
      const command = (p.command ?? '').trim()
      if (!command) throw new Error('命令不能为空')
      const timeout = Math.min(
        Math.max(Math.trunc(p.timeout_ms ?? BASH_DEFAULT_TIMEOUT), 1_000),
        BASH_MAX_TIMEOUT
      )
      // 执行位置：默认沙箱内断网；network/outside 提权；沙箱关闭/不可用则宿主执行
      const sandboxState = ctx.bashSandbox?.state() ?? { enabled: false, available: false }
      const requested = resolveBashSandbox(
        { network: p.network === true, outside: p.outside === true },
        sandboxState
      )
      const spawnSpec =
        isSandboxedMode(requested) && ctx.bashSandbox
          ? ctx.bashSandbox.build(command, root, requested as 'sandbox' | 'sandbox-net')
          : null
      const actual = isSandboxedMode(requested) && spawnSpec === null ? 'host' : requested
      const startedAt = Date.now()
      const progress = setInterval(() => {
        const seconds = Math.round((Date.now() - startedAt) / 1000)
        onUpdate?.({
          content: [{ type: 'text', text: `已运行 ${seconds} 秒…` }],
          details: { seconds }
        })
      }, 1000)
      let result
      try {
        result = await runCommand(command, root, timeout, signal, spawnSpec ?? undefined)
      } finally {
        clearInterval(progress)
      }
      if (result.aborted) throw new Error('命令已被中止')
      if (result.timedOut) {
        throw new Error(
          `命令超时（${Math.round(timeout / 1000)} 秒）已终止\n${result.output.slice(-2000)}`
        )
      }
      const text = result.output || '（无输出）'
      if (result.code !== 0) {
        throw new Error(`命令退出码 ${result.code}\n${text}`)
      }
      return {
        content: [{ type: 'text', text }],
        details: { sandbox: actual }
      }
    }
  }
  return bash
}
