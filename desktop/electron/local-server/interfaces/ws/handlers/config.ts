/**
 * 设置面板处理器（阶段 2a：get_config / set_config / test_llm）。
 */
import type { Connection } from '../connection'
import type { HandlerRegistry } from '../dispatcher'
import { ConfigInvalidError, type SettingsService } from '../../../modules/config/settings'

export function registerConfigHandlers(
  registry: HandlerRegistry,
  settings: SettingsService,
  afterApply?: () => Promise<void>
): void {
  registry.register('get_config', async (ctx: Connection, msg) => {
    const snapshot = await settings.snapshot()
    await ctx.sendEvent('config', snapshot, { replyTo: msg.envelope.id })
  })

  registry.register('set_config', async (ctx: Connection, msg) => {
    try {
      const snapshot = await settings.applyPatch(msg.data.patch ?? {})
      if (afterApply) {
        try {
          await afterApply()
        } catch (err) {
          console.error('[local-server] 配置热更新回调失败：', (err as Error).message)
        }
      }
      await ctx.sendEvent('config', snapshot, { replyTo: msg.envelope.id })
    } catch (err) {
      if (err instanceof ConfigInvalidError) {
        await ctx.sendError('CONFIG_INVALID', err.message, { replyTo: msg.envelope.id })
      } else {
        throw err
      }
    }
  })

  registry.register('test_llm', async (ctx: Connection, msg) => {
    const payload = await settings.testLlm({
      base_url: msg.data.base_url as string | null | undefined,
      model: msg.data.model as string | null | undefined,
      key: msg.data.key as string | null | undefined,
      profile_id: msg.data.profile_id as string | null | undefined
    })
    await ctx.sendEvent('llm_test_result', payload, { replyTo: msg.envelope.id })
  })
}
