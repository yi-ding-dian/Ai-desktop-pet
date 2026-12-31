/**
 * 压缩中卡片（2026-12-30）：放在消息流区域，压缩期间显示动态效果 + 已用时间。
 *  - spinner 旋转 + 底部流光条（不确定进度，模型返回时长不可预测）
 *  - 计时：startedAt（主进程记录）到 now（TaskPanel 每秒刷新），切走再回来仍准确
 *  - 压缩完成后卡片消失，改为常显的「上下文已压缩，已开始新一轮对话」提示
 */
import type { ReactElement } from 'react'

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export interface CompactProgressCardProps {
  /** 本次压缩开始时间（ms；缺省按 0 计时） */
  startedAt?: number
  /** 当前时间（TaskPanel 每秒刷新） */
  now: number
}

export default function CompactProgressCard({
  startedAt,
  now
}: CompactProgressCardProps): ReactElement {
  const elapsed = typeof startedAt === 'number' && startedAt > 0 ? Math.max(0, now - startedAt) : 0
  return (
    <div className="task-compact-progress" role="status" aria-live="polite">
      <span className="task-spinner task-compact-progress-spinner" aria-hidden="true" />
      <div className="task-compact-progress-main">
        <div className="task-compact-progress-title">
          正在压缩上下文…
          <span className="task-compact-progress-time" title="本次压缩已用时间">
            已用 {formatElapsed(elapsed)}
          </span>
        </div>
        <div className="task-compact-progress-sub">压缩完成后继续当前任务，从新一轮开始</div>
      </div>
      <div className="task-compact-progress-bar" aria-hidden="true">
        <span className="task-compact-progress-bar-fill" />
      </div>
    </div>
  )
}
