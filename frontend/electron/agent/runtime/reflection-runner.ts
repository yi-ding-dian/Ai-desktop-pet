/**
 * 任务结束自动复盘执行器（2026-12-28 从 service.ts 抽出）：
 * 读轨迹 → 触发判断/摘要 → 单次模型补全 → 解析并写记忆 → 保存复盘记录/轨迹/审计。
 * 依赖全部通过构造参数注入，便于离线单测。
 */
import { completePrompt } from '../core/pi'
import { sanitizeError } from '../core/session'
import { estimateCost, priceForModel } from '../model/pricing'
import { buildMemoryIndexBlock } from '../memory/memory'
import {
  applyReflectionMemories,
  buildReflectionDigest,
  buildReflectionUserText,
  checkReflectionTrigger,
  hasReflectedTask,
  parseReflectionOutput,
  readReflectionEnabled,
  saveReflectionRecord,
  REFLECTION_SYSTEM_PROMPT
} from '../memory/reflection'
import { listAvailableSkills } from '../memory/skills'
import { hasTrace, loadTrace } from '../trace/trace'
import type { AgentReflectionRecord, AgentTraceRecord } from '../types'

export interface ReflectionSnapshot {
  taskId: string
  taskTitle: string
  workspace: string
  status: string
  mode: string
  round: number
}

export interface ReflectionLlmKey {
  key: string
  baseUrl: string
  model: string
}

export interface ReflectionRunnerDeps {
  getUserDataDir: () => string
  traceRoot: () => string
  appendTrace: (taskId: string, record: AgentTraceRecord) => void
  audit: (event: string, data: Record<string, unknown>) => void
  /** 取模型 Key（主进程传 fetchLlmKey；单测可注入假实现） */
  fetchKey: () => Promise<ReflectionLlmKey>
  /** 单测注入：文本补全（缺省用 pi.completePrompt） */
  complete?: typeof completePrompt
}

export class ReflectionRunner {
  private readonly inFlight = new Set<string>()

  constructor(private readonly deps: ReflectionRunnerDeps) {}

  /** 启动后台复盘（同任务并发去重；外部不必 await） */
  start(snapshot: ReflectionSnapshot): void {
    void this.run(snapshot).catch((err) => {
      console.warn('[agent] 复盘异常：', (err as Error)?.message ?? String(err))
    })
  }

  isRunning(taskId: string): boolean {
    return this.inFlight.has(taskId)
  }

  /** 后台自动复盘：轨迹摘要 → 模型提炼记忆候选 → 去重写 memory → 记录结果与独立费用 */
  async run(snapshot: ReflectionSnapshot): Promise<void> {
    const userData = this.deps.getUserDataDir()
    const { taskId } = snapshot
    if (!readReflectionEnabled(userData)) {
      this.deps.audit('reflection-skip', { id: taskId, reason: 'disabled' })
      return
    }
    if (hasReflectedTask(userData, taskId) || this.inFlight.has(taskId)) return
    this.inFlight.add(taskId)
    try {
      const records = hasTrace(this.deps.traceRoot(), taskId)
        ? loadTrace(this.deps.traceRoot(), taskId)
        : []
      const check = checkReflectionTrigger(records, snapshot.workspace)
      if (!check.reflect) {
        this.deps.audit('reflection-skip', { id: taskId, reason: check.reason ?? 'no-trigger' })
        return
      }
      const digest = buildReflectionDigest(records, {
        status: snapshot.status,
        mode: snapshot.mode,
        taskTitle: snapshot.taskTitle
      })
      let memoryIndex = ''
      try {
        memoryIndex = buildMemoryIndexBlock(userData, snapshot.workspace)
      } catch {
        memoryIndex = ''
      }
      const skillsText = listAvailableSkills(snapshot.workspace, userData)
        .map((item) => `- ${item.name}：${item.description}`)
        .join('\n')
      const getKey = this.deps.fetchKey
      const complete = this.deps.complete ?? completePrompt
      const key = await getKey()
      const usageAt = Date.now()
      const result = await complete({
        apiKey: key.key,
        baseUrl: key.baseUrl,
        model: key.model,
        systemPrompt: REFLECTION_SYSTEM_PROMPT,
        userText: buildReflectionUserText(digest, memoryIndex, skillsText)
      })
      const price = priceForModel(key.model)
      const cost = price
        ? estimateCost(
            price,
            {
              input: result.usage.input,
              cacheRead: result.usage.cacheRead,
              output: result.usage.output
            },
            usageAt
          ).total
        : undefined
      const parsed = parseReflectionOutput(result.text)
      const applied = applyReflectionMemories(userData, snapshot.workspace, taskId, parsed.memories)
      const record: AgentReflectionRecord = {
        taskId,
        taskTitle: snapshot.taskTitle,
        workspace: snapshot.workspace,
        at: Date.now(),
        trigger: check.trigger ?? '',
        status: 'done',
        model: key.model,
        durationMs: result.durationMs,
        usage: {
          input: result.usage.input,
          output: result.usage.output,
          cacheRead: result.usage.cacheRead,
          ...(cost !== undefined ? { cost } : {})
        },
        summary: parsed.summary,
        digestChars: digest.length,
        digest,
        candidates: applied.candidates,
        appliedCount: applied.appliedCount,
        skippedCount: applied.skippedCount
      }
      saveReflectionRecord(userData, record)
      this.deps.appendTrace(taskId, {
        type: 'reflection',
        at: record.at,
        round: snapshot.round,
        status: 'done',
        trigger: record.trigger,
        summary: record.summary,
        model: key.model,
        durationMs: result.durationMs,
        input: result.usage.input,
        output: result.usage.output,
        cacheRead: result.usage.cacheRead,
        ...(cost !== undefined ? { cost } : {}),
        appliedCount: applied.appliedCount,
        skippedCount: applied.skippedCount
      })
      this.deps.audit('reflection', {
        id: taskId,
        status: 'done',
        applied: applied.appliedCount,
        skipped: applied.skippedCount,
        cost,
        durationMs: result.durationMs
      })
    } catch (err) {
      const message = sanitizeError((err as Error)?.message ?? String(err))
      const record: AgentReflectionRecord = {
        taskId,
        taskTitle: snapshot.taskTitle,
        workspace: snapshot.workspace,
        at: Date.now(),
        trigger: '',
        status: 'failed',
        error: message
      }
      saveReflectionRecord(userData, record)
      this.deps.appendTrace(taskId, {
        type: 'reflection',
        at: record.at,
        round: snapshot.round,
        status: 'failed',
        error: message
      })
      this.deps.audit('reflection-failed', { id: taskId, error: message })
    } finally {
      this.inFlight.delete(taskId)
    }
  }
}
