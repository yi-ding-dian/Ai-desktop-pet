// 任务模式类型统一从 channels 出口，渲染侧无需直接依赖主进程目录
export type {
  AgentApprovalRequest,
  AgentApprovePayload,
  AgentAttachment,
  AgentAttention,
  AgentExecutePlanPayload,
  AgentFileChange,
  AgentFileChangeKind,
  AgentFollowUpPayload,
  AgentLlmStatus,
  AgentQuestionAnswerPayload,
  AgentQuestionRequest,
  AgentSetModePayload,
  AgentStartPayload,
  AgentState,
  AgentStep,
  AgentStepDiff,
  AgentStepDiffLine,
  AgentStepDiffLineKind,
  AgentTaskDraftPayload,
  AgentTaskSummary,
  AgentTodoItem,
  AgentWaitingKind,
  AgentWorkspaceCheck,
  ExecutionMode,
  LineOperator,
  OpenWithApp,
  OpenWithAppsResult,
  OpenWithLaunchResult,
  WorkspaceContentHit,
  WorkspaceContentResult,
  WorkspaceDirEntry,
  WorkspaceDirListing,
  WorkspaceDirResult,
  WorkspaceDirSizeResult,
  WorkspaceLineMatch,
  WorkspaceLineScanResult,
  WorkspaceFileRead,
  WorkspaceFileWriteResult,
  WorkspaceSearchItem,
  WorkspaceSearchResult
} from '../../agent/types'
export type {
  AgentMemoryGroup,
  AgentMemoryItem,
  MemoryScope,
  MemoryType
} from '../../agent/types'
export type { AgentTraceRecord } from '../../agent/types'
// MCP 配置/状态类型（2026-12-26）：设置页与渲染层通过 window.pet.agent 读写
export type { McpConfig, McpServerConfig, McpServerStatus, McpToolSummary, McpTrust } from '../../mcp/config'
