/**
 * 行为引擎软状态（对齐 Python 端 modules/behavior/mood.py）：mood / energy 0–1（v1 内存态）。
 */

export const IDLE_DECAY_AFTER_SECONDS = 30 * 60
export const IDLE_DECAY_PER_MINUTE = 0.02
export const MOOD_FLOOR = 0.2

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

export class MoodState {
  mood = 0.6
  energy = 0.8
  lastInteractionTs = Date.now() / 1000
  private lastDecayTs = Date.now() / 1000

  touch(nowSeconds?: number): void {
    this.lastInteractionTs = nowSeconds ?? Date.now() / 1000
  }

  onPetTapped(nowSeconds?: number): void {
    this.touch(nowSeconds)
    this.mood = clamp(this.mood + 0.15, MOOD_FLOOR, 1.0)
    this.energy = clamp(this.energy + 0.03, 0.0, 1.0)
  }

  onConversation(nowSeconds?: number): void {
    this.touch(nowSeconds)
    this.mood = clamp(this.mood + 0.08, MOOD_FLOOR, 1.0)
    this.energy = clamp(this.energy - 0.02, 0.0, 1.0)
  }

  onUserReturned(nowSeconds?: number): void {
    this.touch(nowSeconds)
    this.mood = clamp(this.mood + 0.05, MOOD_FLOOR, 1.0)
  }

  applyEnergyDelta(delta: number): void {
    this.energy = clamp(this.energy + delta, 0, 1)
  }

  applyIdleDecay(nowSeconds?: number): number {
    const ts = nowSeconds ?? Date.now() / 1000
    if (ts - this.lastInteractionTs < IDLE_DECAY_AFTER_SECONDS) {
      this.lastDecayTs = ts
      return 0
    }
    const elapsed = Math.max(0, ts - this.lastDecayTs)
    this.lastDecayTs = ts
    const decay = (elapsed / 60) * IDLE_DECAY_PER_MINUTE
    if (decay <= 0) return 0
    const before = this.mood
    this.mood = clamp(this.mood - decay, MOOD_FLOOR, 1.0)
    return before - this.mood
  }

  snapshot(): { mood: number; energy: number } {
    return {
      mood: Math.round(this.mood * 10000) / 10000,
      energy: Math.round(this.energy * 10000) / 10000
    }
  }
}
