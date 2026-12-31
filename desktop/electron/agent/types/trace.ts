import type { BashSandboxMode, ExecutionMode } from './core'

/**
 * 任务轨迹记录（2026-12-25）：userData/agent-traces/<taskId>.jsonl 每行一条，全量不裁剪。
 * round = 用户轮（首次提问=1，每次追问/按此执行 +1）；turn = 模型调用序号（与 AgentStep.turn 对齐）。
 */
type AgentTraceRecordBody =
  | {
      type: 'task_start'
      at: number
      round: number
      task: string
      workspace: string
      model: string
      mode: ExecutionMode
      systemPrompt: string
    }
  | { type: 'user_message'; at: number; round: number; text: string; attachments?: string[] }
  | {
      type: 'follow_up'
      at: number
      round: number
      text: string
      attachments?: string[]
      steer?: boolean
    }
  | { type: 'turn_start'; at: number; round: number; turn: number }
  | {
      type: 'llm_response'
      at: number
      round: number
      turn: number
      durationMs: number
      input: number
      output: number
      cacheRead: number
      cacheWrite?: number
      cost?: number
      thinking?: string
      text?: string
      stopReason?: string
      errorMessage?: string
      /** 本次调用后的上下文占用（token）/ 上下文窗口（2026-12-25） */
      contextUsed?: number
      contextWindow?: number
    }
  | {
      type: 'tool_call'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      args: unknown
      /** bash 的实际执行位置（2026-12-25；非 bash 或缺省） */
      sandbox?: BashSandboxMode
    }
  | {
      type: 'tool_result'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      isError: boolean
      durationMs?: number
      output: string
      /** bash 的实际执行位置（取自工具返回的 details.sandbox） */
      sandbox?: BashSandboxMode
    }
  | {
      type: 'tool_decision'
      at: number
      round: number
      turn: number
      toolCallId: string
      name: string
      action: 'allow' | 'deny' | 'confirm'
      allowed?: boolean
      reason?: string
      /** bash 的执行位置（决策时按沙箱状态与 network/outside 参数计算） */
      sandbox?: BashSandboxMode
    }
  | { type: 'question'; at: number; round: number; id: string; question: string; options: string[] }
  | { type: 'question_answer'; at: number; round: number; id: string; answer: string | null }
  | {
      type: 'skill_loaded'
      at: number
      round: number
      name: string
      source: 'builtin' | 'user' | 'project'
      trigger: 'tool' | 'slash' | 'rule'
    }
  | { type: 'reminder'; at: number; round: number; kind: string; text: string }
  | {
      type: 'reflection'
      at: number
      round: number
      status: 'done' | 'failed'
      trigger?: string
      summary?: string
      model?: string
      durationMs?: number
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
      appliedCount?: number
      skippedCount?: number
      error?: string
    }
  | {
      type: 'todo'
      at: number
      round: number
      items: Array<{ text: string; status: string }>
    }
  | {
      type: 'round_end'
      at: number
      round: number
      turn: number
      status: string
      durationMs: number
      error?: string
      /** 本轮统计（与任务面板「本轮统计」一致；旧记录可能缺失，展示层可按 llm_response 聚合） */
      calls?: number
      genMs?: number
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
      contextUsed?: number
      contextWindow?: number
    }
  | {
      /** 上下文压缩（2026-12-25）：手动「压缩上下文」或超阈值自动压缩（摘要替换较早对话） */
      type: 'compact'
      at: number
      round: number
      reason: 'manual' | 'auto'
      beforeUsed?: number
      beforeWindow?: number
      afterUsed?: number
      keptRecent?: number
      /** 保留原文的轮数（按 user 消息切分；2026-12-25 加入，旧记录缺省按 1 轮理解） */
      keptTurns?: number
      dropped?: number
      /** 压缩方式（2026-12-30）：结构化摘要 / 简要摘要；旧记录缺省 structured */
      mode?: 'structured' | 'brief'
      /** 摘要正文（2026-12-30） */
      summary: string
      durationMs?: number
      /** 摘要调用本身的用量（计入该段（压缩前旧段）的用量/费用） */
      input?: number
      output?: number
      cacheRead?: number
      cost?: number
      /** 压缩后开始的新段号（2026-12-30） */
      nextSegment?: number
    }
  | {
      type: 'task_summary'
      at: number
      round: number
      status: string
      mode: ExecutionMode
      model?: string
      calls: number
      tools: Record<string, number>
      errors: number
      input: number
      output: number
      cacheRead: number
      cost?: number
      durationMs: number
      /** 生成总时长（各次模型调用 durationMs 之和）与最终上下文占用（2026-12-25） */
      genMs?: number
      contextUsed?: number
      contextWindow?: number
    }
  | {
      /** 压缩切段开始（2026-12-30）：新段第一条记录，标记接续自哪一段、保留原文轮数 */
      type: 'continuation'
      at: number
      /** 新段尚无轮次，记 0 */
      round: number
      fromSegment: number
      keptTurns?: number
      keptRecent?: number
    }

/** 任务轨迹记录：外层统一带所属压缩段（1 起；写入时自动标注；缺省/1 = 第 1 段；2026-12-30） */
export type AgentTraceRecord = AgentTraceRecordBody & { segment?: number }
