/**
 * 用户画像摘要（启动称呼引导：get_profile）。
 */
import type { Connection } from '../connection'
import type { HandlerRegistry } from '../dispatcher'
import type { ProfileStore } from '../../../modules/memory/profile'

const USER_NAME_PROFILE_KEYS = ['称呼', '姓名', '昵称', '用户名']

export interface ProfileHandlerDeps {
  profile: ProfileStore
  memoryEnabled: () => boolean
}

export function registerProfileHandlers(
  registry: HandlerRegistry,
  deps: ProfileHandlerDeps
): void {
  registry.register('get_profile', async (ctx: Connection, msg) => {
    let name: string | null = null
    for (const key of USER_NAME_PROFILE_KEYS) {
      try {
        const value = await deps.profile.get(key)
        if (value && value.trim()) {
          name = value.trim()
          break
        }
      } catch (err) {
        console.error(`[local-server] 画像读取失败（get_profile，key=${key}）：`, (err as Error).message)
      }
    }
    let enabled = true
    try {
      enabled = Boolean(deps.memoryEnabled())
    } catch {
      enabled = true
    }
    await ctx.sendEvent(
      'profile',
      { has_name: name !== null, name, memory_enabled: enabled },
      { replyTo: msg.envelope.id }
    )
  })
}
