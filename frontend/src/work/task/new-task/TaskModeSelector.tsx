/** 执行模式选择（2026-10-24；全自动 2026-12-25）：标准 / 自动 / 全自动 / 计划。 */
import type { ReactElement } from 'react'
import type { ExecutionMode } from '../../../../electron/ipc/channels'

export const MODE_LABELS: Record<ExecutionMode, string> = {
  standard: '标准',
  auto: '自动',
  full: '全自动',
  plan: '计划'
}

export const MODE_HINTS: Record<ExecutionMode, string> = {
  standard: '工作区内读/写/删免确认；工作区外写/删需确认；命令每次确认',
  auto: '工作区内自动；工作区外写/删与命令联网/出沙箱需确认；致命命令确认；提问/讨论时只调研不动手',
  full: '完全信任：不弹确认、一路做完；系统目录与危险命令仍拒绝（直接拒绝不打断）',
  plan: '只读：先交流/调研，明确要做才出计划，不动文件不执行命令'
}

const MODES: ExecutionMode[] = ['standard', 'auto', 'full', 'plan']

export interface TaskModeSelectorProps {
  mode: ExecutionMode
  onChange: (mode: ExecutionMode) => void
  /** 紧凑版（任务 header 用） */
  compact?: boolean
  disabled?: boolean
}

export default function TaskModeSelector({
  mode,
  onChange,
  compact = false,
  disabled = false
}: TaskModeSelectorProps): ReactElement {
  return (
    <div
      className={`task-mode-switch${compact ? ' task-mode-switch-compact' : ''}`}
      role="group"
      aria-label="执行模式"
    >
      {MODES.map((item) => (
        <button
          key={item}
          type="button"
          className={`task-mode-option${item === mode ? ' task-mode-option-on' : ''}`}
          aria-pressed={item === mode}
          title={MODE_HINTS[item]}
          disabled={disabled}
          onClick={() => onChange(item)}
        >
          {MODE_LABELS[item]}
        </button>
      ))}
    </div>
  )
}
