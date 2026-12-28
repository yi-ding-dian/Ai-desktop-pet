/**
 * 任务轨迹落盘（2026-12-25）：userData/agent-traces/<taskId>.jsonl。
 *
 * 与 store.ts / transcript.ts 的分工：
 *  - store.ts：给人看的回看视图（步骤已截断）；
 *  - transcript.ts：给模型续聊的上下文（按预算裁剪）；
 *  - 本模块：**全量、只追加、不裁剪**的执行轨迹（思考全文、完整工具参数/结果、耗时、token、
 *    用户决策），供事后观察评估与导出。保留最近 MAX_TRACE_FILES 个任务（按 mtime 清理）。
 *
 * 纯 Node 模块（不碰 electron），离线单测直接跑。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import type { AgentTraceRecord } from '../types'

/** 保留的最近任务轨迹个数（超出按文件修改时间淘汰最旧） */
export const MAX_TRACE_FILES = 50

export type AgentTraceSummaryRecord = Extract<AgentTraceRecord, { type: 'task_summary' }>
export type AgentTraceRoundEnd = Extract<AgentTraceRecord, { type: 'round_end' }>

export function traceDir(userData: string): string {
  return join(userData, 'agent-traces')
}

export function traceFile(dir: string, taskId: string): string {
  return join(dir, `${taskId}.jsonl`)
}

export function hasTrace(dir: string, taskId: string): boolean {
  return Boolean(taskId) && existsSync(traceFile(dir, taskId))
}

/** 追加一条轨迹记录（目录懒建；失败抛错由调用方兜底） */
export function appendTrace(dir: string, taskId: string, record: AgentTraceRecord): void {
  mkdirSync(dir, { recursive: true })
  appendFileSync(traceFile(dir, taskId), `${JSON.stringify(record)}\n`, 'utf8')
}

/** 读一个任务的全部轨迹（损坏行跳过；文件不存在返回空数组） */
export function loadTrace(dir: string, taskId: string): AgentTraceRecord[] {
  const file = traceFile(dir, taskId)
  if (!existsSync(file)) return []
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const records: AgentTraceRecord[] = []
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (!text) continue
    try {
      const parsed = JSON.parse(text) as AgentTraceRecord
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        records.push(parsed)
      }
    } catch {
      /* 损坏行（写一半/手改）：跳过，不影响其余记录 */
    }
  }
  return records
}

export function deleteTrace(dir: string, taskId: string): void {
  try {
    unlinkSync(traceFile(dir, taskId))
  } catch {
    /* 文件不存在/已删：忽略 */
  }
}

/** 清理超出 keep 的旧轨迹文件（按 mtime 降序保留最新 keep 个）；返回被删的 taskId */
export function pruneTraces(dir: string, keep: number = MAX_TRACE_FILES): string[] {
  if (!existsSync(dir)) return []
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return []
  }
  if (names.length <= keep) return []
  const items = names
    .map((name) => {
      let mtime = 0
      try {
        mtime = statSync(join(dir, name)).mtimeMs
      } catch {
        mtime = 0
      }
      return { name, mtime }
    })
    .sort((a, b) => b.mtime - a.mtime)
  const removed: string[] = []
  for (const item of items.slice(Math.max(keep, 0))) {
    try {
      unlinkSync(join(dir, item.name))
      removed.push(item.name.replace(/\.jsonl$/, ''))
    } catch {
      /* 删除失败：下次清理再试 */
    }
  }
  return removed
}

/** 轨迹里出现过的最大用户轮次（重启续聊时用来接着编号；无记录返回 0） */
export function maxRoundOf(records: AgentTraceRecord[]): number {
  let max = 0
  for (const record of records) {
    const round = (record as { round?: unknown }).round
    if (typeof round === 'number' && round > max) max = round
  }
  return max
}

/**
 * 从轨迹记录汇总任务统计（纯函数；写入 task_summary 与离线分析共用）。
 * 无任何记录返回 null。
 */
export function buildTraceSummary(
  records: AgentTraceRecord[],
  at: number = Date.now(),
  statusOverride?: string
): AgentTraceSummaryRecord | null {
  if (records.length === 0) return null
  let mode: AgentTraceSummaryRecord['mode'] = 'standard'
  let model: string | undefined
  let status = 'done'
  let round = 1
  let calls = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cost = 0
  let hasCost = false
  let errors = 0
  let genMs = 0
  let contextUsed: number | undefined
  let contextWindow: number | undefined
  const tools: Record<string, number> = {}
  let startedAt = records[0].at
  for (const record of records) {
    if (typeof record.round === 'number' && record.round > round) round = record.round
    switch (record.type) {
      case 'task_start':
        mode = record.mode
        model = record.model
        startedAt = record.at
        break
      case 'llm_response':
        calls += 1
        input += record.input
        output += record.output
        cacheRead += record.cacheRead
        genMs += record.durationMs
        if (typeof record.cost === 'number') {
          cost += record.cost
          hasCost = true
        }
        if (typeof record.contextUsed === 'number') contextUsed = record.contextUsed
        if (typeof record.contextWindow === 'number') contextWindow = record.contextWindow
        if (record.stopReason === 'error') errors += 1
        break
      case 'tool_call':
        tools[record.name] = (tools[record.name] ?? 0) + 1
        break
      case 'tool_result':
        if (record.isError) errors += 1
        break
      case 'compact':
        // 压缩摘要调用也计入模型调用次数/用量/费用（2026-12-25）
        calls += 1
        input += record.input ?? 0
        output += record.output ?? 0
        cacheRead += record.cacheRead ?? 0
        genMs += record.durationMs ?? 0
        if (typeof record.cost === 'number') {
          cost += record.cost
          hasCost = true
        }
        if (typeof record.afterUsed === 'number') contextUsed = record.afterUsed
        if (typeof record.beforeWindow === 'number' && record.beforeWindow > 0) {
          contextWindow = record.beforeWindow
        }
        break
      case 'round_end':
        status = record.status
        break
      default:
        break
    }
  }
  return {
    type: 'task_summary',
    at,
    round,
    status: statusOverride ?? status,
    mode,
    model,
    calls,
    tools,
    errors,
    input,
    output,
    cacheRead,
    cost: hasCost ? cost : undefined,
    durationMs: Math.max(0, at - startedAt),
    genMs,
    contextUsed,
    contextWindow: contextWindow || undefined
  }
}
