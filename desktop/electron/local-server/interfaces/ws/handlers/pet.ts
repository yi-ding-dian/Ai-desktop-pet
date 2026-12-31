/**
 * 宠物交互 / 行为事件处理器（阶段 3：接入 BehaviorEngine）。
 */
import type { HandlerRegistry } from '../dispatcher'
import type { BehaviorEngine } from '../../../modules/behavior/engine'

export interface PetHandlerDeps {
  engine?: BehaviorEngine | null
}

export function registerPetHandlers(
  registry: HandlerRegistry,
  deps: PetHandlerDeps = {}
): void {
  const engine = deps.engine ?? null
  registry.register('pet_event', async (ctx, msg) => {
    const kind = String(msg.data.kind ?? '')
    engine?.notePetEvent(kind)
    if (kind === 'tap_head') {
      await ctx.sendEvent('emotion', {
        message_id: '',
        emotion: 'happy',
        intensity: 0.9
      })
    }
  })
  registry.register('behavior_done', (_ctx, msg) => {
    const id = String(msg.data.id ?? '')
    const interrupted = Boolean(msg.data.interrupted)
    engine?.onBehaviorDone(id, interrupted)
  })
  registry.register('env_update', (_ctx, msg) => {
    engine?.updateEnv(msg.data)
  })
}
