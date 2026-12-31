/**
 * 宠物交互 / 行为事件处理器（阶段 2a 最小实现；完整行为引擎在阶段 3 接入）。
 */
import type { HandlerRegistry } from '../dispatcher'

export function registerPetHandlers(registry: HandlerRegistry): void {
  registry.register('pet_event', async (ctx, msg) => {
    const kind = String(msg.data.kind ?? '')
    if (kind === 'tap_head') {
      // 轻量情绪回应（与 Python v1 一致：不调 LLM）
      await ctx.sendEvent('emotion', {
        message_id: '',
        emotion: 'happy',
        intensity: 0.9
      })
    }
  })
  registry.register('behavior_done', () => {
    /* 阶段 2a：未装配行为引擎，忽略 */
  })
  registry.register('env_update', () => {
    /* 阶段 2a：未装配行为引擎，忽略（阶段 3 接入行为调度） */
  })
}
