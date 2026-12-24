/**
 * 工作窗折叠/展开特效（2026-12-24）：轻量魔法球（空球，不载窗口剪影）。
 *
 * 折叠（最小化）：窗口中心凝聚 → 飞向右缘折叠角标 → 抵达爆散 → 淡出；
 * 展开（恢复）：角标处凝聚 → 飞向窗口展开位置 → 爆散释放 → 淡出。
 * 窗口矩形缓动由调用方（work 域）通过 moveWindow 提供，与光球飞行并行。
 * 复用球窗与粒子视觉（../animation、../window）；时长见 config.workFx（约 640ms）。
 */
import type { BrowserWindow } from 'electron'
import { BALL_ANIMATION_CONFIG } from '../config'
import { assertLive, boundsAround, centerOf, easeInOutCubic, sleep, type FlowContext } from '../math'
import { flyBallArc } from '../animation'
import { sendCommand } from '../window'
import type { Point, Rect } from '../../window'

function placeBall(ball: BrowserWindow, center: Point): void {
  if (ball.isDestroyed()) return
  const size = BALL_ANIMATION_CONFIG.ballWindowSize
  ball.setBounds(boundsAround(center, size, size))
}

export async function workFxFlow(opts: {
  ball: BrowserWindow
  /** 光球起点矩形（取中心） */
  fromRect: Rect
  /** 光球终点矩形（取中心） */
  toRect: Rect
  wa: Rect
  /** 抵达爆散的表现（折叠用 capture-burst，展开用 release-burst） */
  burstType: 'capture-burst' | 'release-burst'
  /** 窗口动作（调用方提供；只在流程内调用一次）：折叠=缓动到角标；展开=隐藏并准备好目标矩形 */
  moveWindow: () => Promise<void>
  /** 展开专用：光球飞到目标后显示窗口（此时渲染已完成，避免透明大窗 resize 黑块） */
  revealWindow?: () => void
  ctx: FlowContext
}): Promise<void> {
  const { ball, fromRect, toRect, wa, burstType, moveWindow, revealWindow, ctx } = opts
  const fx = BALL_ANIMATION_CONFIG.workFx
  const from = centerOf(fromRect)
  const to = centerOf(toRect)

  // ① 起点原地凝聚（光点从无到有）
  placeBall(ball, from)
  sendCommand(ball, { type: 'spawn', durationMs: fx.spanMs })
  await sleep(fx.spanMs, ctx)
  assertLive(ctx)

  // ② 光球沿弧线飞向目标；窗口缓动同时开始
  const moving = moveWindow().catch(() => undefined)
  sendCommand(ball, { type: 'flight', cargo: false })
  await flyBallArc(ball, from, to, wa, fx.flightMs, ctx, easeInOutCubic)
  assertLive(ctx)

  // ③ 抵达：展开方向先显示已就绪的窗口，再爆闪 → 淡出收窗（等窗口动作也收尾）
  if (revealWindow) revealWindow()
  if (burstType === 'capture-burst') {
    sendCommand(ball, { type: 'capture-burst', holdMs: fx.burstMs })
  } else {
    sendCommand(ball, { type: 'release-burst' })
  }
  await sleep(fx.burstMs, ctx)
  sendCommand(ball, { type: 'fade-out', durationMs: fx.fadeMs })
  await Promise.all([sleep(fx.fadeMs, ctx), moving])
}
