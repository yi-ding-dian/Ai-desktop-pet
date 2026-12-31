/**
 * 任务累计执行时长状态机（2026-12-28 从 service.ts 抽出）：
 * 只统计 preparing/running，等待确认/提交、排队、轮次间隔不计入。
 */
import type { AgentState } from '../types'

export interface ActiveTiming {
  activeMs: number
  /** 当前执行段起点（0 = 未在计时） */
  activeSince: number
}

/** 按状态切换计算下一个计时状态（纯函数；now 可注入便于单测） */
export function nextActiveTiming(
  current: ActiveTiming,
  nextStatus: AgentState['status'],
  now: number = Date.now()
): ActiveTiming {
  const counting = nextStatus === 'preparing' || nextStatus === 'running'
  const wasCounting = current.activeSince > 0
  if (counting && !wasCounting) {
    return { activeMs: current.activeMs, activeSince: now }
  }
  if (!counting && wasCounting) {
    return {
      activeMs: current.activeMs + Math.max(0, now - current.activeSince),
      activeSince: 0
    }
  }
  return { activeMs: current.activeMs, activeSince: current.activeSince }
}
