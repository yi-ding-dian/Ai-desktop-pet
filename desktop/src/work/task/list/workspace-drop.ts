/**
 * 拖文件到任务侧栏 → 解析出目标工作区目录（2026-12-28）。
 * 解析逻辑统一在 ../task-drop.ts（目录/普通文件/自定义 MIME），这里保留旧导出名兼容调用方。
 */
export {
  dragHasTaskDrop as dragHasWorkspacePayload,
  resolveTaskDrop as resolveDropWorkspace
} from '../task-drop'
export type { TaskDropResolved as DropWorkspaceResult } from '../task-drop'
