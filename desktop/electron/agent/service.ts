/**
 * 任务模式服务（2026-10-23）：多任务的完整生命周期。
 *
 * 职责：
 *  - 校验工作区 → 向后端内部端点取聊天 Key → 建 pi-agent-core Agent；
 *  - 每个任务一个 Session：步骤、待办、确认卡、Agent 上下文各自独立；
 *  - 把 Agent 事件流翻译成面板步骤，节流推给渲染层；
 *  - 按执行模式（标准/自动/全自动/计划）决定确认与拒绝（beforeToolCall → policy）；
 *  - bash 默认在 Linux 沙箱（bwrap）内执行，network/outside 提权；沙箱不可用自动降级；
 *  - 最多 2 个任务真并行，其余排队；同工作区互斥；
 *  - 支持 ask_user 提问卡、计划模式「按此执行」；
 *  - 中止、超时、审计、错误脱敏；任务记录落盘，重启后可回看。
 *
 * 目录分工：session（会话模型与常量）/ queue（并发队列纯逻辑）/ policy（权限）/
 * attachments / events（事件翻译）/ llm-key / store（落盘）。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { app, shell } from 'electron'
import type { Agent, AgentTool } from '@earendil-works/pi-agent-core'
import type { ImageContent } from '@earendil-works/pi-ai'
import {
  buildAgent,
  normalizeThinkingLevel,
  summarizeConversation,
  thinkingLevelsForModel,
  type BuiltAgent
} from './core/pi'
import { estimateCost, priceForModel } from './model/pricing'
import {
  buildCompactedMessages,
  COMPACT_INPUT_KEEP_TOOL_RESULTS,
  COMPACT_KEEP_RECENT_TURNS,
  compactSystemPrompt,
  compactTooShortReason,
  estimateMessagesTokens,
  formatCompactTokens,
  microcompactMessages,
  normalizeCompactKeepTurns,
  shouldAutoCompact,
  stripLeadingSystem
} from './core/compact'
import { createTools, describeToolCall, type ApprovalDescription } from './tools'
import { decideToolCall, MUTATION_TOOL_NAMES } from './core/policy'
import { MAX_PARALLEL_TASKS, findRunnableIndex, type QueueItem } from './core/queue'
import { resolveWorkspace } from './workspace/workspace'
import {
  dropLastFailureMessage,
  isRetryableModelFailure,
  lastAssistantFailure
} from './model/model-failure'
import { loadSessions, saveSessions, type PersistedSession, type PersistedState } from './conversation/store'
import {
  archiveTranscript,
  deleteTranscript,
  hasTranscript,
  loadTranscript,
  pruneTranscripts,
  saveTranscript,
  transcriptDir
} from './conversation/transcript'
import {
  deleteSegments,
  loadSegments,
  pruneSegments,
  saveSegments
} from './conversation/segments'
import { buildPrompt, normalizeAttachments } from './conversation/attachments'
import {
  buildMemoryIndexBlock,
  deleteMemoryFileAt,
  deleteProjectMemoryDir,
  listAllMemoryGroups
} from './memory/memory'
import { AgentEventTranslator } from './core/events'
import { fetchLlmKey } from './model/llm-key'
import { getAgentConfig } from '../local-server/modules/config'
import { extractDocument as extractDocumentLocal } from '../local-server/modules/files'
import { fetchFromTool, searchFromTool } from '../local-server/modules/search'
import { deletePastedImages } from '../file-picker'
import {
  appendCurrentTimeNote,
  buildAgentSystemPrompt,
  buildModeInstruction
} from './core/prompt'
import { buildSkillsIndexBlock, listAvailableSkills } from './memory/skills'
import { isExplicitStartIntent } from './core/start-intent'
import {
  clearReflectionRecords,
  loadReflectionRecords,
  readReflectionEnabled,
  reflectionTotals,
  writeReflectionEnabled
} from './memory/reflection'
import { nextActiveTiming } from './runtime/active-timer'
import { SessionSkills } from './runtime/session-skills'
import { ReminderBridge, injectUserNotice } from './runtime/reminders-bridge'
import { ReflectionRunner } from './runtime/reflection-runner'
import { mcpManager } from '../mcp/manager'
import { MCP_SYSTEM_HINT } from '../mcp/tools'
import { buildBashSpawn, getAgentSandboxState } from './sandbox'
import {
  resolveBashSandbox,
  sandboxModeLabel,
  type BashSandboxArgs
} from './sandbox/plan'
import {
  appendTrace,
  buildTraceSummary,
  deleteTrace,
  hasTrace,
  loadTrace,
  maxRoundOf,
  pruneTraces,
  traceDir
} from './trace/trace'
import {
  APPROVAL_TIMEOUT_MS,
  MAX_LIVE_AGENTS,
  PUSH_THROTTLE_MS,
  SAVE_DEBOUNCE_MS,
  TASK_TIMEOUT_MS,
  clipText,
  createSession,
  emptyState,
  finalizeRunningSteps,
  normalizeMode,
  restoreSession,
  sanitizeError,
  uiRoundOf,
  zeroUsage,
  type Session,
  type StateListener,
  type TasksListener
} from './core/session'
import type {
  AgentAckChangesPayload,
  AgentApprovalRequest,
  AgentAttachment,
  AgentAttention,
  AgentCompactMode,
  AgentCompactPayload,
  AgentExecutePlanPayload,
  AgentGetSegmentPayload,
  AgentGetSegmentResult,
  AgentFollowUpPayload,
  AgentLearningState,
  AgentQuestionAnswerPayload,
  AgentRetractFollowUpPayload,
  AgentRetractFollowUpResult,
  AgentSetModePayload,
  AgentUnackChangesPayload,
  AgentStartPayload,
  AgentState,
  AgentStep,
  AgentTaskSegment,
  AgentTaskSegmentSummary,
  AgentTaskSummary,
  AgentTraceRecord,
  ExecutionMode
} from './types'

/** 模型请求临时失败时的整轮自动重试间隔（2026-12-29）：前三次 3 分钟，第 4 次 5 分钟，第 5 次 10 分钟 */
const TURN_RETRY_DELAYS_MS = [180_000, 180_000, 180_000, 300_000, 600_000]
const TURN_MAX_RETRIES = TURN_RETRY_DELAYS_MS.length

export class AgentService {
  private sessions = new Map<string, Session>()
  private activeId: string | null = null
  /** 正在执行的任务（最多 MAX_PARALLEL_TASKS 个） */
  private runningIds = new Set<string>()
  /** 工作区 realpath → 正在使用它的任务 id（同工作区互斥） */
  private workspaceRuns = new Map<string, string>()
  /** 等待执行的任务（start / continue 各一条） */
  private queue: QueueItem[] = []
  private stateListeners = new Set<StateListener>()
  private tasksListeners = new Set<TasksListener>()
  private attentionListeners = new Set<(event: AgentAttention) => void>()
  private pushTimer: NodeJS.Timeout | null = null
  private saveTimer: NodeJS.Timeout | null = null
  private loaded = false
  /** 正在读附件的追问（同一任务并发追问时防止慢的那条被后一条插队） */
  private readonly preparingFollowUps = new Set<string>()
  /** 当前模型（面板副标题用） */
  private modelId = ''
  /** 任务面板是否正在显示（且工作窗可见）——决定完成时是否标未读 */
  private panelActive = false
  /** 任务级技能按需加载（2026-12-28 抽到 runtime/session-skills） */
  private readonly sessionSkills = new SessionSkills({
    userDataDir: () => app.getPath('userData'),
    onLoaded: (info) => {
      this.recordTrace(info.sessionId, {
        type: 'skill_loaded',
        at: Date.now(),
        round: Math.max(1, info.round),
        name: info.name,
        source: info.source,
        trigger: info.trigger
      })
      this.audit('skill-load', {
        id: info.sessionId,
        name: info.name,
        source: info.source,
        trigger: info.trigger
      })
    }
  })
  /** 防绕路提醒桥（2026-12-28 抽到 runtime/reminders-bridge） */
  private readonly reminderBridge = new ReminderBridge({
    getSession: (taskId) => this.sessions.get(taskId),
    appendTrace: (taskId, record) => this.appendTraceRecord(taskId, record),
    audit: (event, data) => this.audit(event, data)
  })
  /** 自动复盘执行器（2026-12-28 抽到 runtime/reflection-runner） */
  private readonly reflectionRunner = new ReflectionRunner({
    getUserDataDir: () => app.getPath('userData'),
    traceRoot: () => this.traceRoot(),
    appendTrace: (taskId, record) => this.appendTraceRecord(taskId, record),
    audit: (event, data) => this.audit(event, data),
    fetchKey: fetchLlmKey
  })
  /** Agent 事件 → 步骤（思考/回复/工具/待办） */
  private readonly translator = new AgentEventTranslator({
    touch: (session) => this.touch(session),
    audit: (event, data) => this.audit(event, data),
    trace: (taskId, record) => this.recordTrace(taskId, record),
    sandboxState: () => getAgentSandboxState()
  })

  // ---------------- 对外 API ----------------

  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  onTasks(listener: TasksListener): () => void {
    this.tasksListeners.add(listener)
    return () => this.tasksListeners.delete(listener)
  }

  /** 后台任务进入等待（确认/回答）时提醒主进程弹通知 */
  onAttention(listener: (event: AgentAttention) => void): () => void {
    this.attentionListeners.add(listener)
    return () => this.attentionListeners.delete(listener)
  }

  /** 当前任务状态（没有任务时返回空态） */
  getState(): AgentState {
    this.ensureLoaded()
    return this.snapshotOf(this.activeSession())
  }

  /** 左侧列表（按更新时间倒序） */
  listTasks(): AgentTaskSummary[] {
    this.ensureLoaded()
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((session) => {
        const queueIndex = this.queue.findIndex((item) => item.sessionId === session.state.id)
        return {
          id: session.state.id,
          task: session.state.task,
          ...(session.state.title ? { title: session.state.title } : {}),
          workspace: session.state.workspace,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          status: session.state.status,
          mode: session.state.mode,
          waitingFor:
            session.pending !== null
              ? ('approval' as const)
              : session.pendingQuestion !== null
                ? ('question' as const)
                : undefined,
          queuePosition: queueIndex >= 0 ? queueIndex + 1 : undefined,
          hasUpdate: session.hasUpdate
        }
      })
  }

  /** 切换当前任务 */
  select(id: string): { ok: boolean; error?: string } {
    this.ensureLoaded()
    if (!this.sessions.has(id)) return { ok: false, error: '任务不存在' }
    this.activeId = id
    const session = this.sessions.get(id)
    if (session?.hasUpdate) session.hasUpdate = false
    this.flush()
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /**
   * 重命名任务（2026-12-25）：只改列表显示名，不改任务原话 task（AgentFlow/上下文仍用原话）。
   * 不更新 updatedAt，避免任务列表按时间排序时改名导致位置跳变。
   */
  renameTask(id: string, rawTitle: string): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = this.sessions.get(id ?? '')
    if (!session) return { ok: false, error: '任务不存在' }
    const title = (rawTitle ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
    if (!title) return { ok: false, error: '标题不能为空' }
    const previous = session.state.title
    // 改回原话文本 = 清除自定义名（列表显示回 task）
    const nextTitle = title === session.state.task ? undefined : title
    if (nextTitle === previous) return { ok: true }
    if (nextTitle === undefined) delete session.state.title
    else session.state.title = nextTitle
    this.audit('task-rename', { id, title })
    if (session.state.id === this.activeId) this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /**
   * 压缩任务上下文（2026-12-25，手动）：生成摘要替换较早对话（摘要 + 最近若干轮原文）；
   * 2026-12-30 支持选压缩方式（结构化/简要摘要/仅清理工具结果）与保留轮数。
   * 任务正在执行/等待确认时拒绝——等这一轮结束再压，避免压到半轮工具调用。
   */
  async compactTask(raw: AgentCompactPayload | string): Promise<{ ok: boolean; error?: string }> {
    this.ensureLoaded()
    const payload: AgentCompactPayload =
      typeof raw === 'string' ? { id: raw } : raw && typeof raw === 'object' ? raw : { id: '' }
    const id = typeof payload.id === 'string' ? payload.id : ''
    const mode: AgentCompactMode = payload.mode === 'brief' ? 'brief' : 'structured'
    const keepTurns = normalizeCompactKeepTurns(payload.keepTurns)
    const session = this.sessions.get(id)
    if (!session) return { ok: false, error: '任务不存在' }
    if (session.compacting) return { ok: false, error: '正在压缩中，请稍候' }
    if (
      session.running ||
      session.state.status === 'waiting' ||
      session.state.status === 'preparing' ||
      session.state.status === 'queued'
    ) {
      return { ok: false, error: '任务正在执行或等待确认，等这一轮结束后再压缩' }
    }
    if (!session.agent) {
      if (!session.hasTranscript) return { ok: false, error: '任务上下文已释放，无法压缩' }
      const resumed = await this.attachAgent(session)
      if (!resumed.ok) return { ok: false, error: resumed.error }
    }
    return this.compactSession(session, 'manual', { mode, keepTurns })
  }

  /**
   * 任务面板显隐（渲染侧上报）：只作为"完成时是否标未读"的判断依据。
   * 未读标记只在用户**点开具体任务**（select）时清除——回到任务页不自动清。
   */
  setPanelActive(active: boolean): void {
    this.panelActive = active
  }

  /** 删除一个任务（运行中的先中止）；删掉当前任务后自动切到最近的一条 */
  deleteTask(id: string): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = this.sessions.get(id)
    if (!session) return { ok: false, error: '任务不存在' }

    this.dropQueue(id)
    this.clearTaskTimer(session)
    this.setTaskStatus(session, 'cancelled')
    finalizeRunningSteps(session.state.steps, Date.now())
    session.agent?.abort()
    this.resolveApproval(session, false)
    this.resolveQuestion(session, null)
    session.state.approval = undefined
    session.state.question = undefined
    session.agent = null
    this.sessions.delete(id)
    deleteTranscript(id, this.transcriptRoot())
    deleteSegments(id, this.segmentsRoot())
    deleteTrace(this.traceRoot(), id)
    this.sessionSkills.clear(id)
    this.reminderBridge.clear(id)
    // 粘贴图片是主进程落盘的副本：任务删除后一并清理（仍被其他任务引用的保留）
    const stillReferenced = new Set<string>()
    for (const other of this.sessions.values()) {
      for (const path of other.attachmentPaths) stillReferenced.add(path)
    }
    deletePastedImages(session.attachmentPaths.filter((path) => !stillReferenced.has(path)))
    this.audit('delete', { id })
    if (this.activeId === id) {
      const next = [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)[0]
      this.activeId = next ? next.state.id : null
    }
    this.releaseExecution(session)
    this.pumpQueue()
    this.flush()
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /** 开始新任务：校验通过即入队；有空槽位时立即启动 */
  start(payload: AgentStartPayload): { ok: boolean; error?: string } {
    this.ensureLoaded()
    // 轨迹保留最近 50 个任务：新任务开始时顺带清理旧文件
    try {
      pruneTraces(this.traceRoot())
    } catch {
      /* 清理失败不影响任务 */
    }
    const task = (payload?.task ?? '').trim()
    if (!task) return { ok: false, error: '任务描述不能为空' }
    if (task.length > 2000) return { ok: false, error: '任务描述过长（上限 2000 字）' }

    let workspace: string
    try {
      workspace = resolveWorkspace(payload?.workspace ?? '')
    } catch (err) {
      return { ok: false, error: (err as Error).message }
    }

    const attachments = normalizeAttachments(payload?.attachments)
    const id = randomUUID()
    const now = Date.now()
    const requestedMode = normalizeMode(payload?.mode)
    // 2026-12-28：用户首句明确说「开始…」→ 直接用自动模式，不再停在只读计划
    const mode: ExecutionMode =
      requestedMode === 'plan' && isExplicitStartIntent(task) ? 'auto' : requestedMode
    const session: Session = createSession(id, task, workspace, now, mode)
    session.attachmentPaths.push(...attachments.map((item) => item.path))
    // 首轮附件元数据（2026-12-25）：展示用（任务开始区缩略图/文件名；重启后恢复）
    session.attachments = attachments.map((item) => ({ ...item }))
    if (session.attachments.length > 0) session.state.attachments = session.attachments
    session.roundStartedAt = now
    session.roundCalls = 0
    session.roundInput = 0
    session.roundOutput = 0
    session.roundCache = 0
    this.sessions.set(id, session)
    this.activeId = id
    this.queue.push({ sessionId: id, workspace, kind: 'start', enqueuedAt: now, attachments })
    this.push(true)
    this.pushTasks()
    this.scheduleSave()
    this.pumpQueue()
    return { ok: true }
  }

  /**
   * 继续追问：作用于**当前任务**，沿用同一个 Agent（带上下文）。
   *
   * 运行中作为插话（steer）；排队中拒绝；有槽位立即执行，否则排队。
   */
  async followUp(
    payload: AgentFollowUpPayload | string
  ): Promise<{ ok: boolean; error?: string }> {
    this.ensureLoaded()
    const session = this.activeSession()
    if (!session) return { ok: false, error: '还没有任务，先开始一个' }
    // 压缩上下文期间禁止追问（含运行中插话；2026-12-30）
    if (session.compacting) return { ok: false, error: '正在压缩上下文，请稍候' }
    if (!session.agent && !session.hasTranscript) {
      return { ok: false, error: '这个任务的上下文已释放（应用重启或超出保留数），点「新任务」重新开始' }
    }
    const text = typeof payload === 'string' ? payload : (payload?.text ?? '')
    const trimmed = text.trim()
    if (!trimmed) return { ok: false, error: '内容不能为空' }
    if (trimmed.length > 2000) return { ok: false, error: '内容过长（上限 2000 字）' }
    if (session.state.status === 'queued') {
      return { ok: false, error: '任务在排队，开始后再发送' }
    }
    if (session.state.status === 'waiting') {
      return { ok: false, error: '请先处理上方的确认/提问' }
    }
    const sessionId = session.state.id
    if (this.preparingFollowUps.has(sessionId)) {
      return { ok: false, error: '上一条还在读取附件，请稍后再发' }
    }

    const attachments = normalizeAttachments(
      typeof payload === 'string' ? [] : payload?.attachments
    )
    // 2026-12-28：计划模式下用户明确说「开始」→ 自动切到自动模式（不用手动点模式/按此执行）
    const autoStartIntent =
      !session.running && session.state.mode === 'plan' && isExplicitStartIntent(trimmed)
    if (autoStartIntent && session.state.status === 'planned' && attachments.length === 0) {
      return this.startPlannedExecution(session, 'auto', 'start-intent')
    }
    for (const item of attachments) {
      if (!session.attachmentPaths.includes(item.path)) session.attachmentPaths.push(item.path)
    }
    // 附件抽取是异步的（PDF/Office 走后端）：先占住本任务的准备位，保证后发不先到
    let prompt: { text: string; images: ImageContent[] }
    this.preparingFollowUps.add(sessionId)
    try {
      prompt = await buildPrompt(trimmed, attachments, extractDocumentLocal)
      // 重启/超出保留数/被释放后没有 Agent：按 transcript 懒重建上下文再继续
      if (!session.agent) {
        const resumed = await this.attachAgent(session)
        if (!resumed.ok) return { ok: false, error: resumed.error }
      }
    } finally {
      this.preparingFollowUps.delete(sessionId)
    }

    // 文档抽取可能耗时；期间任务可能被删掉，不能再往旧 Agent 里塞插话
    if (!session.agent) {
      return { ok: false, error: '任务刚刚结束，请重新开始' }
    }

    if (autoStartIntent) {
      const switched = this.setMode({ id: sessionId, mode: 'auto' })
      if (!switched.ok) return switched
      prompt.text +=
        '\n\n（系统提示：用户已明确说「开始」，已自动切换到自动模式；请直接按前面的讨论开始执行，不要再问是否开始。）'
    }
    // 自动压缩（2026-12-30 前移）：压缩切段后再准备本轮 → 本轮即新段第 1 轮；
    // 运行中插话（steer）不开始新轮，不触发压缩
    if (!session.running) await this.maybeAutoCompactBeforeTurn(session)
    const autoSkills = this.sessionSkills.collectAutoForSession(
      session.state.id,
      session.state.workspace,
      session.round,
      trimmed
    )
    if (autoSkills) prompt.text += `\n\n${autoSkills}`
    prompt.text = appendCurrentTimeNote(prompt.text)

    session.round += 1
    const stepId = `round-${session.round}`
    this.recordTrace(sessionId, {
      type: 'follow_up',
      at: Date.now(),
      round: uiRoundOf(session),
      text: trimmed,
      attachments: attachments.length > 0 ? attachments.map((item) => basename(item.path)) : undefined,
      steer: session.running
    })
    this.translator.pushStep(session, {
      id: stepId,
      kind: 'round',
      title: trimmed,
      // 这一轮追问的附件（2026-12-25；steps 落盘，重启后可回看）
      ...(attachments.length > 0
        ? { attachments: attachments.map((item) => ({ ...item })) }
        : {}),
      // 运行中插话：模型尚未处理前标记「等待模型处理」，可撤回（2026-12-30）
      ...(session.running ? { pendingSteer: true } : {}),
      status: 'done',
      startedAt: Date.now(),
      endedAt: Date.now()
    })
    this.audit('follow-up', {
      id: session.state.id,
      text: trimmed.slice(0, 200),
      attachments: attachments.length,
      steer: session.running
    })

    if (session.running) {
      // 运行中：作为插话交给 steering 队列，当前工具批次结束后注入；
      // 记下消息对象引用，注入事件（message_start）到来时清 pendingSteer 标记（2026-12-30）
      const message = {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: prompt.text }, ...prompt.images],
        timestamp: Date.now()
      }
      session.agent.steer(message)
      session.pendingSteers.set(stepId, {
        stepId,
        message,
        text: trimmed,
        attachments: attachments.map((item) => ({ ...item }))
      })
      return { ok: true }
    }

    return this.enqueueContinue(session, prompt.text, prompt.images)
  }

  /** 计划任务「按此执行」：切到标准/自动后在同一 Agent 上下文继续。 */
  async executePlan(payload: AgentExecutePlanPayload): Promise<{ ok: boolean; error?: string }> {
    this.ensureLoaded()
    const session = this.sessions.get(payload?.id ?? '')
    if (!session) return { ok: false, error: '任务不存在' }
    const mode: ExecutionMode =
      payload.mode === 'full' ? 'full' : payload.mode === 'auto' ? 'auto' : 'standard'
    return this.startPlannedExecution(session, mode, 'button')
  }

  /** 待执行计划开始执行（2026-12-28：按钮「按此执行」/ 用户明确说「开始」自动切换共用） */
  private async startPlannedExecution(
    session: Session,
    mode: ExecutionMode,
    source: 'button' | 'start-intent'
  ): Promise<{ ok: boolean; error?: string }> {
    if (session.state.status !== 'planned') {
      return { ok: false, error: '这个任务当前不是「待执行」状态' }
    }
    if (!session.agent && !session.hasTranscript) {
      return { ok: false, error: '任务上下文已释放，无法按此执行；请新开任务' }
    }
    if (!session.agent) {
      const resumed = await this.attachAgent(session)
      if (!resumed.ok) return { ok: false, error: resumed.error }
    }
    const switched = this.setMode({ id: session.state.id, mode })
    if (!switched.ok) return switched
    // 用户已经点过「按此执行」/明确说开始，这一次动手不再重复弹首次确认
    session.firstWriteConfirmed = true
    // 自动压缩（2026-12-30 前移）：压缩切段后再准备本轮
    await this.maybeAutoCompactBeforeTurn(session)
    session.round += 1
    this.recordTrace(session.state.id, {
      type: 'follow_up',
      at: Date.now(),
      round: uiRoundOf(session),
      text:
        source === 'start-intent'
          ? '（用户说「开始」→ 自动切换到自动模式并按计划执行）'
          : '（用户点击「按此执行」→ 按计划开始执行）'
    })
    return this.enqueueContinue(
      session,
      appendCurrentTimeNote(
        source === 'start-intent'
          ? '用户已明确说「开始」并自动切换到自动模式。请按上面的计划开始执行：先用 todo 更新进度，再逐步完成；完成后给出改了什么/怎么验证/剩余风险。'
          : '用户已批准上面的计划。请按计划开始执行：先用 todo 更新进度，再逐步完成；完成后给出改了什么/怎么验证/剩余风险。'
      )
    )
  }

  /** 中止指定任务：关掉 Agent、拒掉在途确认/提问、清理定时器 */
  cancel(id: string, reason: 'user' | 'timeout' = 'user'): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = this.sessions.get(id)
    if (!session) return { ok: false, error: '任务不存在' }
    const status = session.state.status
    if (status === 'done' || status === 'failed' || status === 'cancelled') {
      return { ok: false, error: '任务已经结束' }
    }

    this.dropQueue(id)
    this.clearTaskTimer(session)
    session.agent?.abort()
    this.resolveApproval(session, false)
    this.resolveQuestion(session, null)
    session.state.approval = undefined
    session.state.question = undefined
    this.setTaskStatus(session, 'cancelled')
    session.state.endedAt = Date.now()
    finalizeRunningSteps(session.state.steps, session.state.endedAt)
    session.state.error = reason === 'timeout' ? '任务超过 30 分钟上限，已自动中止' : undefined
    this.markFinished(session)
    // 被 abort 的 Agent 不能续跑：清掉，继续聊需要重新开始任务
    session.agent = null
    // 未送达的插话随 Agent 一起丢弃（2026-12-30）
    this.dropPendingSteers(session)
    this.releaseExecution(session)
    this.pumpQueue()
    this.maybeReflect(session)
    this.audit('cancel', { id: session.state.id, reason })
    // 轨迹：取消也记一次任务汇总（排队/准备阶段取消没有 executeTurn finally）
    if (hasTrace(this.traceRoot(), id)) {
      const summary = buildTraceSummary(loadTrace(this.traceRoot(), id), Date.now(), 'cancelled')
      if (summary) this.recordTrace(id, summary)
    }
    if (session.state.id === this.activeId) this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /** 用户对确认卡的选择（按 pending id 找所属任务，可能在后台任务上） */
  respondApproval(id: string, allow: boolean): void {
    for (const session of this.sessions.values()) {
      const pending = session.pending
      if (!pending || pending.id !== id) continue
      this.resolveApproval(session, allow)
      session.state.approval = undefined
      if (session.state.status === 'waiting') this.setTaskStatus(session, 'running')
      this.audit('approval', { id: session.state.id, approvalId: id, allow })
      if (session.state.id === this.activeId) this.push(true)
      this.pushTasks()
      return
    }
  }

  /** 用户回答提问（按 pending id 找所属任务） */
  respondQuestion(payload: AgentQuestionAnswerPayload): { ok: boolean; error?: string } {
    const answer = (payload?.answer ?? '').trim()
    for (const session of this.sessions.values()) {
      const pending = session.pendingQuestion
      if (!pending || pending.id !== payload?.id) continue
      // 对话流留痕（2026-12-31）：在模型继续输出前追加一条「你提交」，随 state 落盘可回看
      if (answer) {
        const now = Date.now()
        this.translator.pushStep(session, {
          id: `qanswer-${pending.id}`,
          kind: 'question_answer',
          title: answer,
          status: 'done',
          startedAt: now,
          endedAt: now
        })
      }
      this.resolveQuestion(session, answer || null)
      session.state.question = undefined
      if (session.state.status === 'waiting') this.setTaskStatus(session, 'running')
      this.audit('question-answer', {
        id: session.state.id,
        questionId: pending.id,
        answered: answer.length > 0
      })
      this.recordTrace(session.state.id, {
        type: 'question_answer',
        at: Date.now(),
        round: uiRoundOf(session),
        id: pending.id,
        answer: answer || null
      })
      if (session.state.id === this.activeId) this.push(true)
      this.pushTasks()
      return { ok: true }
    }
    return { ok: false, error: '问题已经结束' }
  }

  /** 任务内切换执行模式：从下一次工具调用起生效 */
  setMode(payload: AgentSetModePayload): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = this.sessions.get(payload?.id ?? '')
    if (!session) return { ok: false, error: '任务不存在' }
    const mode = normalizeMode(payload.mode)
    if (session.state.mode === mode) return { ok: true }

    // 切到只读前先把在途确认按拒绝收尾，避免切完还执行旧确认
    if (mode === 'plan' && session.pending) {
      this.resolveApproval(session, false)
      session.state.approval = undefined
      if (session.state.status === 'waiting') this.setTaskStatus(session, 'running')
    }
    // 切到全自动：在途确认直接放行（用户已完全信任，不再等确认）
    if (mode === 'full' && session.pending) {
      const pending = session.pending
      this.resolveApproval(session, true)
      session.state.approval = undefined
      if (session.state.status === 'waiting') this.setTaskStatus(session, 'running')
      this.audit('approval', {
        id: session.state.id,
        approvalId: pending.id,
        allow: true,
        reason: 'mode-full'
      })
    }

    session.mode = mode
    session.state.mode = mode
    // 换了模式就重新给一次「首次动手」确认（从计划切到标准时尤其需要）
    session.firstWriteConfirmed = false
    this.audit('mode-change', { id: session.state.id, mode })
    if (session.agent) {
      // 尾部 user 提醒：中途 system 消息会被 pi-ai 折叠到开头，打穿 DeepSeek 前缀缓存
      injectUserNotice(session, buildModeInstruction(mode, process.platform))
    }
    if (session.state.id === this.activeId) this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /**
   * 撤回一条尚未被模型处理的插话（2026-12-30）：从 pi-agent steering 队列移除该消息 +
   * 删除对应 round 步骤，返回原文与附件（渲染层回填输入框）。已被模型处理则拒绝。
   */
  retractFollowUp(payload: AgentRetractFollowUpPayload): AgentRetractFollowUpResult {
    this.ensureLoaded()
    const session = payload?.id ? this.sessions.get(payload.id) : this.activeSession()
    if (!session) return { ok: false, error: '任务不存在' }
    const stepId = String(payload?.stepId ?? '')
    const pending = session.pendingSteers.get(stepId)
    if (!pending) return { ok: false, error: '这条追问已被模型处理，无法撤回' }
    // pi-agent 的 steering 队列没有按条移除 API：直接操作内部消息数组，保留其余排队顺序
    const queue = (
      session.agent as unknown as { steeringQueue?: { messages?: unknown[] } } | null
    )?.steeringQueue?.messages
    if (Array.isArray(queue)) {
      const index = queue.indexOf(pending.message)
      if (index >= 0) queue.splice(index, 1)
    }
    session.pendingSteers.delete(stepId)
    session.state.steps = session.state.steps.filter((step) => step.id !== stepId)
    this.audit('retract-follow-up', {
      id: session.state.id,
      stepId,
      text: pending.text.slice(0, 200),
      attachments: pending.attachments.length
    })
    this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return {
      ok: true,
      text: pending.text,
      attachments: pending.attachments.map((item) => ({ ...item }))
    }
  }

  /** 清掉未送达的插话（Agent 被清空/任务取消/失败时；2026-12-30） */
  private dropPendingSteers(session: Session): void {
    if (session.pendingSteers.size > 0) {
      session.pendingSteers.clear()
      session.state.steps = session.state.steps.filter((step) => !step.pendingSteer)
    }
    try {
      session.agent?.clearSteeringQueue()
    } catch {
      /* ignore */
    }
  }

  /**
   * 取消最近一次「标记本轮次已处理」（2026-12-30）：弹出最后一个 ack 批次、ackedRound 回退；
   * 更早的已处理不可撤销（再点一次「标记」会形成新批次，然后可再次取消）。
   */
  unacknowledgeChanges(payload: AgentUnackChangesPayload): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = payload?.id ? this.sessions.get(payload.id) : this.activeSession()
    if (!session) return { ok: false, error: '任务不存在' }
    const batches = session.state.ackedBatches ?? []
    if (batches.length === 0) {
      // 旧数据只有 ackedRound（没有批次记录）：只能整体回退到 0
      if ((session.state.ackedRound ?? 0) > 0) {
        session.state.ackedRound = 0
      } else {
        return { ok: false, error: '没有可取消的已处理记录' }
      }
    } else {
      const next = batches.slice(0, -1)
      session.state.ackedBatches = next.length > 0 ? next : undefined
      session.state.ackedRound = next.length > 0 ? next[next.length - 1].toRound : 0
    }
    this.audit('unack-changes', { id: session.state.id, ackedRound: session.state.ackedRound })
    this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  /**
   * 标记文件改动已处理到第 N 轮（2026-12-29）：已处理轮次从「当前改动」统计里隐藏，
   * 步骤/diff 数据保留可回溯。只前进不后退（传更小的值直接视为已完成）。
   */
  acknowledgeChanges(payload: AgentAckChangesPayload): { ok: boolean; error?: string } {
    this.ensureLoaded()
    const session = payload?.id ? this.sessions.get(payload.id) : this.activeSession()
    if (!session) return { ok: false, error: '任务不存在' }
    // 用户可见轮次：首轮 1 + 每条 round 追问步骤各算一轮
    const maxRound = 1 + session.state.steps.filter((step) => step.kind === 'round').length
    const requested = Math.floor(Number(payload?.round))
    if (!Number.isFinite(requested) || requested < 0) return { ok: false, error: '轮次无效' }
    const next = Math.min(requested, maxRound)
    if ((session.state.ackedRound ?? 0) >= next) return { ok: true }
    session.state.ackedRound = next
    // 批次记录（2026-12-29）：每次点击保留一条，供按「已处理批次」回看
    const batches = Array.isArray(session.state.ackedBatches)
      ? [...session.state.ackedBatches]
      : []
    batches.push({ toRound: next, at: Date.now() })
    session.state.ackedBatches = batches
    if (session.state.id === this.activeId) this.push(true)
    this.pushTasks()
    this.scheduleSave()
    return { ok: true }
  }

  // ---------------- 执行与并发 ----------------

  /** 把一轮「继续」放进队列；有空槽位会立即被 pumpQueue 拉起。 */
  private enqueueContinue(
    session: Session,
    text: string,
    images?: ImageContent[]
  ): { ok: boolean; error?: string } {
    // 压缩上下文期间禁止排队新的一轮（2026-12-30）
    if (session.compacting) {
      return { ok: false, error: '正在压缩上下文，请稍候' }
    }
    if (this.queue.some((item) => item.sessionId === session.state.id)) {
      return { ok: false, error: '这个任务已经有一轮在排队' }
    }
    session.roundStartedAt = Date.now()
    session.roundCalls = 0
    session.roundInput = 0
    session.roundOutput = 0
    session.roundCache = 0
    session.roundCost = 0
    this.setTaskStatus(session, 'queued')
    session.state.error = undefined
    session.state.endedAt = undefined
    session.state.approval = undefined
    session.state.question = undefined
    this.queue.push({
      sessionId: session.state.id,
      workspace: session.state.workspace,
      kind: 'continue',
      enqueuedAt: Date.now(),
      text,
      images
    })
    if (session.state.id === this.activeId) this.push(true)
    this.pushTasks()
    this.scheduleSave()
    this.pumpQueue()
    return { ok: true }
  }

  /** 尝试按队列启动任务；槽位或工作区不满足时停止。 */
  private pumpQueue(): void {
    while (this.runningIds.size < MAX_PARALLEL_TASKS) {
      const index = findRunnableIndex(this.queue, new Set(this.workspaceRuns.keys()))
      if (index < 0) break
      const [item] = this.queue.splice(index, 1)
      const session = this.sessions.get(item.sessionId)
      if (!session) continue
      const status = session.state.status
      if (status === 'cancelled' || status === 'failed' || status === 'done') continue

      this.runningIds.add(session.state.id)
      this.workspaceRuns.set(session.state.workspace, session.state.id)
      session.running = true
      this.setTaskStatus(session, item.kind === 'start' ? 'preparing' : 'running')
      if (item.kind === 'continue') {
        session.roundGenMs = 0
        session.turnStartedAt = 0
      }
      if (session.state.id === this.activeId) this.push(true)
      this.pushTasks()
      if (item.kind === 'start') {
        void this.launch(session, item.attachments ?? [])
      } else {
        void this.executeTurn(session, item.text ?? '', item.images)
      }
    }
  }

  /** 释放执行槽位并尝试拉起队列里的下一个（幂等）。 */
  private releaseExecution(session: Session): void {
    const id = session.state.id
    const released = this.runningIds.delete(id)
    if (this.workspaceRuns.get(session.state.workspace) === id) {
      this.workspaceRuns.delete(session.state.workspace)
    }
    session.running = false
    if (released) this.pumpQueue()
  }

  /** 移除某个任务尚未开始的排队项。 */
  private dropQueue(id: string): void {
    this.queue = this.queue.filter((item) => item.sessionId !== id)
  }

  /**
   * 按当前配置建 Agent（新任务与重启后恢复共用）。
   *
   * 恢复时把 transcript 里的历史消息追加到新 system 提示之后；
   * 文件损坏直接报错，不静默按空上下文继续（否则模型会「失忆」还照常回答）。
   */
  private async createSessionAgent(session: Session): Promise<BuiltAgent> {
    const workspace = session.state.workspace
    // 记忆根目录（userData）：memory 工具读写 agent-memory/；建 Agent 时注入全局 + 当前项目的记忆索引
    const memoryBaseDir = app.getPath('userData')
    const memoryIndex = buildMemoryIndexBlock(memoryBaseDir, workspace)
    // 技能索引（内置 + 用户级 + 项目 .pet/skills；正文由 load_skill 按需加载，2026-12-28）
    const skillsIndex = buildSkillsIndexBlock(listAvailableSkills(workspace, memoryBaseDir))
    // Key 与任务配置并行取；配置失败只影响思考强度（回退 high），不阻断任务
    const [key, agentConfig] = await Promise.all([
      fetchLlmKey(),
      Promise.resolve()
        .then(() => getAgentConfig())
        .catch((err) => {
          console.warn('[agent] 读取任务配置失败，思考强度按 high：', (err as Error).message)
          return null
        })
    ])
    const tools = createTools({
      workspace,
      // 数组原地追加：后续追问附上的文件也能被 read_file 读到
      extraReadPaths: session.attachmentPaths,
      onTodo: (items) => this.translator.applyTodo(session, items),
      // 联网搜索/抓取与文档抽取：由 local-server 本地模块承载（设置 → 搜索 / 文件限额统一口径）
      webSearch: (query) => searchFromTool({ query }),
      webFetch: (url) => fetchFromTool({ url }),
      extractDocument: (filePath, pages) => extractDocumentLocal(filePath, pages),
      askUser: (question, options) => this.askQuestion(session, question, options),
      trashPath: (abs) => shell.trashItem(abs),
      memoryBaseDir,
      mode: () => session.state.mode,
      loadSkill: (name) =>
        this.sessionSkills.loadForSession(
          session.state.id,
          session.state.workspace,
          session.round,
          name,
          'tool'
        ),
      bashSandbox: {
        state: () => getAgentSandboxState(),
        build: (command, cwd, mode) => buildBashSpawn(command, cwd, mode)
      }
    })
    // MCP 工具（2026-12-26）：按 mcp.json 启动已启用的 MCP 服务器并注入工具；失败不阻断任务
    let mcpTools: AgentTool[] = []
    try {
      mcpTools = await mcpManager.getAgentTools()
    } catch (err) {
      console.warn('[agent] 获取 MCP 工具失败：', (err as Error).message)
    }
    if (mcpTools.length > 0) tools.push(...mcpTools)
    const history = session.hasTranscript
      ? loadTranscript(session.state.id, this.transcriptRoot())
      : []
    if (history === null) {
      throw new Error('任务对话记录损坏，无法恢复上下文；请新开一个任务')
    }
    // 配置里的强度若不被当前模型支持（如 v4-pro 的 low），回退 high
    const configuredThinking = normalizeThinkingLevel(agentConfig?.thinkingLevel)
    const thinkingLevel = thinkingLevelsForModel(key.model).includes(configuredThinking)
      ? configuredThinking
      : 'high'
    // 自动压缩上下文开关（设置 → 任务；缺省开）：用于 executeTurn 开始前的阈值检查
    session.autoCompact = agentConfig?.autoCompact !== false

    return buildAgent({
      apiKey: key.key,
      baseUrl: key.baseUrl,
      model: key.model,
      mode: session.state.mode,
      thinkingLevel,
      tools,
      history,
      memoryIndex,
      skillsIndex,
      ...(mcpTools.length > 0 ? { mcpHint: MCP_SYSTEM_HINT } : {}),
      beforeToolCall: async ({ toolCall, args }) => {
        const sandboxState = getAgentSandboxState()
        let decision = decideToolCall({
          mode: session.state.mode,
          toolName: toolCall.name,
          args,
          workspace,
          sandbox: sandboxState,
          mcpTrust: (name) => mcpManager.trustForTool(name)
        })
        // bash 执行位置（确认卡 / 轨迹 / 审计）：按当前沙箱状态与 network/outside 参数算
        const bashArgs = (args ?? {}) as BashSandboxArgs
        const bashSandbox =
          toolCall.name === 'bash'
            ? resolveBashSandbox(
                { network: bashArgs.network === true, outside: bashArgs.outside === true },
                sandboxState
              )
            : undefined
        // 标准模式：本任务第一次写/改/删强制确认一次（2026-10-26）。
        // 用户只是在讨论时，模型不该默默改文件；确认后本任务内不再打扰。
        if (
          decision.action === 'allow' &&
          session.state.mode === 'standard' &&
          !session.firstWriteConfirmed &&
          MUTATION_TOOL_NAMES.has(toolCall.name)
        ) {
          decision = {
            action: 'confirm',
            dangerous: false,
            reason: '这是本任务第一次动手修改文件；确认后本任务内写/改/删不再询问。'
          }
        }
        // 轨迹：每个工具调用的权限决策（自动放行 / 用户确认 / 拒绝）
        const traceDecision = (
          action: 'allow' | 'deny' | 'confirm',
          allowed: boolean,
          reason?: string
        ): void => {
          this.recordTrace(session.state.id, {
            type: 'tool_decision',
            at: Date.now(),
            round: uiRoundOf(session),
            turn: session.turn,
            toolCallId: toolCall.id,
            name: toolCall.name,
            action,
            allowed,
            reason,
            ...(bashSandbox ? { sandbox: bashSandbox } : {})
          })
        }
        if (decision.action === 'allow') {
          traceDecision('allow', true)
          return undefined
        }
        if (decision.action === 'deny') {
          this.audit('tool-denied', {
            id: session.state.id,
            tool: toolCall.name,
            mode: session.state.mode,
            reason: decision.reason,
            ...(bashSandbox ? { sandbox: bashSandbox } : {})
          })
          traceDecision('deny', false, decision.reason)
          return { block: true, reason: decision.reason }
        }
        const desc = describeToolCall(toolCall.name, args, workspace)
        const allowed = await this.askApproval(session, toolCall.name, {
          ...desc,
          dangerous: decision.dangerous || desc.dangerous,
          preview:
            [
              decision.reason,
              bashSandbox ? `执行位置：${sandboxModeLabel(bashSandbox)}` : '',
              desc.preview
            ]
              .filter(Boolean)
              .join('\n\n') || undefined
        })
        if (allowed) {
          if (
            session.state.mode === 'standard' &&
            MUTATION_TOOL_NAMES.has(toolCall.name)
          ) {
            session.firstWriteConfirmed = true
          }
          this.audit('tool-auto', {
            id: session.state.id,
            tool: toolCall.name,
            mode: session.state.mode,
            decision: 'confirmed',
            ...(bashSandbox ? { sandbox: bashSandbox } : {})
          })
          traceDecision('confirm', true, decision.reason)
          return undefined
        }
        traceDecision('confirm', false, decision.reason ?? '用户拒绝了这次操作')
        return {
          block: true,
          reason: '用户拒绝了这次操作。不要原样重试，换方案或停下来问用户。'
        }
      }
    })
  }

  /** 把建好的 Agent 挂到会话上（模型信息 / 事件订阅）。 */
  private installAgent(session: Session, built: BuiltAgent): void {
    session.agent = built.agent
    this.modelId = built.modelId
    session.state.model = built.modelId
    // 费用估算按模型单价；自定义/未知模型为 null，面板不显示费用
    session.price = priceForModel(built.modelId)
    // 上下文占用：重启恢复时没有真实 usage（不落盘），先按消息字符粗估，避免显示 0；
    // 下一次模型调用后由真实 usage 覆盖
    session.state.context = {
      used: estimateMessagesTokens(built.agent.state.messages),
      window: built.contextWindow
    }
    session.agent.subscribe((event) => this.translator.onAgentEvent(session, event))
  }

  /** 懒恢复：重启 / Agent 被释放后，第一次追问时按 transcript 重建上下文。 */
  private async attachAgent(session: Session): Promise<{ ok: boolean; error?: string }> {
    if (session.agent) return { ok: true }
    if (!session.hasTranscript) return { ok: false, error: '任务上下文已释放，请新开任务' }
    // 标记后文件被人为删掉：宁可报错，也不要按空上下文继续（模型会「失忆」）
    if (!hasTranscript(session.state.id, this.transcriptRoot())) {
      session.hasTranscript = false
      return { ok: false, error: '任务对话记录已丢失，无法恢复；请新开任务' }
    }
    try {
      const built = await this.createSessionAgent(session)
      // 建 Agent 期间任务可能已被删除
      if (this.sessions.get(session.state.id) !== session) {
        return { ok: false, error: '任务已被删除' }
      }
      this.installAgent(session, built)
      // 轨迹轮次与已有文件对齐（重启后 round 重新计时会与旧记录撞号）
      if (hasTrace(this.traceRoot(), session.state.id)) {
        // 只按当前压缩段的轨迹对齐轮次（分段后旧段轮次不参与；2026-12-30）
        const curSegment = session.state.segmentIndex ?? 1
        const segRecords = loadTrace(this.traceRoot(), session.state.id).filter(
          (record) => (record.segment ?? 1) === curSegment
        )
        const maxRound = maxRoundOf(segRecords)
        if (maxRound - 1 > session.round) session.round = maxRound - 1
      }
      this.audit('resume', {
        id: session.state.id,
        messages: built.agent.state.messages.length,
        attachments: session.attachmentPaths.length
      })
      this.scheduleSave()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: sanitizeError((err as Error)?.message ?? String(err)) }
    }
  }

  private async launch(session: Session, attachments: AgentAttachment[]): Promise<void> {
    const workspace = session.state.workspace
    try {
      const built = await this.createSessionAgent(session)

      // 准备期间任务可能已被取消/删除
      if (session.state.status === 'cancelled' || !this.sessions.has(session.state.id)) {
        this.releaseExecution(session)
        return
      }
      this.installAgent(session, built)
      this.audit('start', {
        id: session.state.id,
        task: session.state.task,
        workspace,
        mode: session.state.mode,
        model: this.modelId,
        attachments: session.attachmentPaths.length
      })
      // 全量轨迹（2026-12-25）：任务开始记录系统提示词快照 + 用户首条消息
      // MCP 提示只在本次 Agent 确实带 MCP 工具时出现，保证轨迹里的 systemPrompt 与实际请求一致
      const hasMcpTools = Boolean(
        (session.agent as unknown as { state?: { tools?: AgentTool[] } } | null)?.state?.tools?.some(
          (tool) => typeof tool?.name === 'string' && tool.name.startsWith('mcp__')
        )
      )
      const traceSystemPrompt = buildAgentSystemPrompt(
        session.state.mode,
        buildMemoryIndexBlock(app.getPath('userData'), workspace),
        hasMcpTools ? MCP_SYSTEM_HINT : undefined,
        { skillsIndex: buildSkillsIndexBlock(listAvailableSkills(workspace, app.getPath('userData'))) }
      )
      this.recordTrace(session.state.id, {
        type: 'task_start',
        at: Date.now(),
        round: 1,
        task: session.state.task,
        workspace,
        model: this.modelId,
        mode: session.state.mode,
        systemPrompt: traceSystemPrompt
      })
      this.recordTrace(session.state.id, {
        type: 'user_message',
        at: Date.now(),
        round: 1,
        text: session.state.task,
        attachments:
          session.attachmentPaths.length > 0
            ? session.attachmentPaths.map((path) => basename(path))
            : undefined
      })
      const prompt = await buildPrompt(session.state.task, attachments, extractDocumentLocal)
      const autoSkills = this.sessionSkills.collectAutoForSession(
        session.state.id,
        session.state.workspace,
        session.round,
        session.state.task
      )
      if (autoSkills) prompt.text += `\n\n${autoSkills}`
      prompt.text = appendCurrentTimeNote(prompt.text)
      await this.executeTurn(session, prompt.text, prompt.images)
    } catch (err) {
      // 走到这里只可能是准备阶段失败（取 Key / 建 Agent）
      if (session.state.status === 'cancelled') {
        this.releaseExecution(session)
        return
      }
      this.setTaskStatus(session, 'failed')
      session.state.error = sanitizeError((err as Error)?.message ?? String(err))
      session.state.endedAt = Date.now()
      finalizeRunningSteps(session.state.steps, session.state.endedAt)
      this.markFinished(session)
      session.agent = null
      this.dropPendingSteers(session)
      this.audit('failed', { id: session.state.id, error: session.state.error })
      this.releaseExecution(session)
      this.push(true)
      this.pushTasks()
      this.scheduleSave()
      this.clearTaskTimer(session)
      this.maybeReflect(session)
    }
  }

  /**
   * 新一轮准备前的自动压缩检查（2026-12-30 前移）：在写本轮 round 步骤/轨迹/入队之前执行。
   * 压缩成功会切到新段，本轮自然成为新段第 1 轮（旧段步骤/轨迹不沾本轮）；失败不阻断本轮。
   */
  private async maybeAutoCompactBeforeTurn(session: Session): Promise<void> {
    const ctx = session.state.context
    if (!session.autoCompact || session.compacting || !shouldAutoCompact(ctx?.used, ctx?.window)) return
    console.log(
      `[agent] 自动压缩上下文：${ctx?.used ?? 0}/${ctx?.window ?? 0}（task=${session.state.id}，段 ${session.state.segmentIndex ?? 1}）`
    )
    const compacted = await this.compactSession(session, 'auto')
    if (!compacted.ok) console.warn('[agent] 自动压缩失败（继续本轮）：', compacted.error)
  }

  /**
   * 整段压缩（2026-12-25）：调用一次模型生成摘要 → 同一任务切段（2026-12-30）。
   *
   * 压缩前当前段快照归档为旧段（独立存储：段快照 / 轨迹按段标注 / 旧段 transcript / 该段用量），
   * 新段从第 1 轮重新计数（上下文 = 摘要 + 保留的最近若干轮原文）。
   * 手动（compactTask）与自动（新一轮准备前 maybeAutoCompactBeforeTurn）共用；
   * 摘要调用费用计入被压缩的旧段；各段用量/费用独立，任务总费用跨段累计。
   */
  private async compactSession(
    session: Session,
    reason: 'manual' | 'auto',
    options: { mode?: AgentCompactMode; keepTurns?: number } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const agent = session.agent
    if (!agent) return { ok: false, error: '任务上下文不可用' }
    if (session.compacting) return { ok: false, error: '正在压缩中，请稍候' }
    // 自动压缩固定结构化摘要 + 默认保留轮数
    const mode: AgentCompactMode = reason === 'auto' ? 'structured' : options.mode ?? 'structured'
    const keepTurns =
      reason === 'auto' ? COMPACT_KEEP_RECENT_TURNS : normalizeCompactKeepTurns(options.keepTurns)
    const messages = agent.state.messages
    const rawBefore = session.state.context?.used
    // 压缩前占用：有真实 usage 用真实值；重启恢复/刚建 Agent 时 usage 为 0 → 用消息字符估算
    const beforeUsed =
      typeof rawBefore === 'number' && rawBefore > 0 ? rawBefore : estimateMessagesTokens(messages)
    const beforeWindow = session.state.context?.window
    // 手动压缩阈值（2026-12-30）：上下文太短不给压（自动压缩由 95% 阈值触发，不检查）
    if (reason === 'manual') {
      const tooShort = compactTooShortReason(beforeUsed, beforeWindow)
      if (tooShort) return { ok: false, error: tooShort }
    }
    session.compacting = true
    session.state.compacting = true
    session.state.compactStartedAt = Date.now()
    this.push(true)
    this.audit('compact-start', { id: session.state.id, reason, mode, beforeUsed, beforeWindow })
    try {
      const key = await fetchLlmKey()
      const modelId = session.state.model || key.model
      // 摘要输入：去掉开头 system + 轻清理旧工具结果（保留更少，省摘要自身 token）
      const prepared = stripLeadingSystem(
        microcompactMessages(messages, {
          keepRecentToolResults: COMPACT_INPUT_KEEP_TOOL_RESULTS
        }).messages
      )
      const result = await summarizeConversation({
        apiKey: key.key,
        baseUrl: key.baseUrl,
        model: modelId,
        messages: prepared,
        systemPrompt: compactSystemPrompt(mode)
      })
      const built = buildCompactedMessages(messages, result.summary, {
        maxRecentTurns: keepTurns,
        // 再次压缩：只保留上次压缩之后（本段）的新轮次原文；旧段继承的原文轮次跳过、进摘要
        skipAfterSummaryTurns: session.state.compactKeptTurns ?? 0
      })
      // 摘要调用用量/费用：计入被压缩的旧段（2026-12-30）
      const usage = result.usage
      const cost = session.price
        ? estimateCost(
            session.price,
            { input: usage.input, cacheRead: usage.cacheRead, output: usage.output },
            Date.now()
          ).total
        : 0
      const now = Date.now()
      const oldIndex = session.state.segmentIndex ?? 1
      const newIndex = oldIndex + 1
      // 1) 压缩前上下文先落盘为当前 transcript，再归档为旧段文件（<id>.seg{旧段号}.json）
      this.persistTranscript(session, agent)
      archiveTranscript(session.state.id, oldIndex, this.transcriptRoot())
      // 2) 旧段完整快照（含摘要调用费用；计划卡/已处理/该段用量留在旧段）
      const todosCleared = (session.state.todos ?? []).length > 0
      const oldUsage = {
        calls: session.state.usage.calls + 1,
        input: session.state.usage.input + usage.input,
        output: session.state.usage.output + usage.output,
        cacheRead: session.state.usage.cacheRead + usage.cacheRead,
        cost: session.state.usage.cost + cost
      }
      const segment: AgentTaskSegment = {
        index: oldIndex,
        startedAt: session.state.segmentStartedAt ?? session.state.startedAt ?? session.createdAt,
        endedAt: now,
        usage: oldUsage,
        roundCount: Math.max(0, uiRoundOf(session)),
        keptTurns: built.keptTurns,
        compactedAt: now,
        mode,
        steps: [...session.state.steps],
        todos: [...(session.state.todos ?? [])],
        ...(session.state.summary ? { summary: session.state.summary } : {}),
        ...(session.state.ackedRound ? { ackedRound: session.state.ackedRound } : {}),
        ...(session.state.ackedBatches && session.state.ackedBatches.length > 0
          ? { ackedBatches: session.state.ackedBatches.map((item) => ({ ...item })) }
          : {})
      }
      session.segments = [...session.segments, segment]
      saveSegments(session.state.id, this.segmentsRoot(), session.segments)
      // 3) 旧段轨迹末尾：压缩完成（segment 由 appendTraceRecord 自动注入当前=旧段）
      this.recordTrace(session.state.id, {
        type: 'compact',
        at: now,
        round: Math.max(1, uiRoundOf(session)),
        reason,
        mode,
        beforeUsed,
        beforeWindow,
        afterUsed: estimateMessagesTokens(built.messages),
        keptRecent: built.keptRecent,
        keptTurns: built.keptTurns,
        dropped: built.dropped,
        summary: result.summary,
        durationMs: result.durationMs,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cost: session.price ? cost : undefined,
        nextSegment: newIndex
      })
      // 4) 切换当前段到新段：当前段数据清零（各段用量/文件改动/已处理/计划卡/轮次独立）
      const afterUsed = estimateMessagesTokens(built.messages)
      agent.state.messages = built.messages
      session.state.segmentIndex = newIndex
      session.state.segmentStartedAt = now
      session.round = 0
      session.state.usage = zeroUsage()
      session.state.todos = []
      session.state.ackedRound = undefined
      session.state.ackedBatches = undefined
      session.state.compactKeptTurns = built.keptTurns
      session.state.context = { used: afterUsed, window: beforeWindow ?? 0 }
      // 新段状态干净（可继续）：旧的错误/总结/待确认清掉；状态回 done
      session.state.status = 'done'
      session.state.endedAt = now
      session.state.summary = undefined
      session.state.error = undefined
      session.state.approval = undefined
      session.state.question = undefined
      const modeLabel = mode === 'brief' ? '简要摘要' : '结构化摘要'
      const detail =
        `${modeLabel}；较早对话已归档` +
        (built.keptTurns > 0
          ? `，保留最近 ${built.keptTurns} 轮原文（${built.keptRecent} 条消息）`
          : '（未保留原文）') +
        `${
          beforeUsed > 0
            ? `（上下文 ${formatCompactTokens(beforeUsed)} → 约 ${formatCompactTokens(afterUsed)}）`
            : `（上下文 约 ${formatCompactTokens(afterUsed)}）`
        }` +
        `${session.price ? `；摘要费用 ≈¥${cost.toFixed(4)}` : ''}` +
        `${todosCleared ? '；原计划已清空' : ''}` +
        '；下一轮首次请求会全量重算缓存'
      session.state.steps = [
        {
          id: `notice-${now}`,
          kind: 'notice',
          // 常显：过程精简模式下不被折叠（用户要求压缩完成后直接看到；2026-12-30）
          pinned: true,
          title: '上下文已压缩，已开始新一轮对话',
          detail,
          status: 'done',
          startedAt: now,
          endedAt: now
        }
      ]
      // 5) 新段轨迹首条：接续来源（供轨迹抽屉/导出按段展示）
      this.recordTrace(session.state.id, {
        type: 'continuation',
        at: now,
        round: 0,
        fromSegment: oldIndex,
        keptTurns: built.keptTurns,
        keptRecent: built.keptRecent
      })
      // 6) 落盘新段上下文（当前 transcript = 摘要 + 保留原文；旧段文件已归档）
      this.persistTranscript(session, agent)
      this.audit('compact', {
        id: session.state.id,
        reason,
        mode,
        segment: newIndex,
        beforeUsed,
        afterUsed,
        keptRecent: built.keptRecent,
        keptTurns: built.keptTurns,
        dropped: built.dropped
      })
      this.scheduleSave()
      return { ok: true }
    } catch (err) {
      const message = sanitizeError((err as Error)?.message ?? String(err))
      this.audit('compact-failed', { id: session.state.id, reason, mode, error: message })
      return { ok: false, error: message }
    } finally {
      session.compacting = false
      session.state.compacting = false
      session.state.compactStartedAt = undefined
      if (session.state.id === this.activeId) this.push(true)
    }
  }

  /**
   * 读取压缩段快照（2026-12-30）：旧段只读回看（任务页段切换 / 历史按段查看）；
   * index = 当前段时返回当前段快照。
   */
  getSegment(payload: AgentGetSegmentPayload): AgentGetSegmentResult {
    this.ensureLoaded()
    const id = typeof payload?.id === 'string' && payload.id ? payload.id : (this.activeId ?? '')
    const session = this.sessions.get(id)
    if (!session) return { ok: false, error: '任务不存在' }
    const index = Math.floor(Number(payload?.index))
    if (!Number.isFinite(index) || index < 1) return { ok: false, error: '段号无效' }
    if (index === (session.state.segmentIndex ?? 1)) {
      return {
        ok: true,
        segment: {
          index,
          startedAt: session.state.segmentStartedAt ?? session.state.startedAt ?? session.createdAt,
          endedAt: Date.now(),
          usage: { ...session.state.usage },
          roundCount: Math.max(0, uiRoundOf(session)),
          steps: [...session.state.steps],
          todos: [...(session.state.todos ?? [])],
          ...(session.state.ackedRound ? { ackedRound: session.state.ackedRound } : {}),
          ...(session.state.ackedBatches && session.state.ackedBatches.length > 0
            ? { ackedBatches: session.state.ackedBatches.map((item) => ({ ...item })) }
            : {})
        }
      }
    }
    const segment = session.segments.find((item) => item.index === index)
    if (!segment) return { ok: false, error: '这条历史对话记录不存在' }
    return { ok: true, segment }
  }

  /** 往消息流推一条系统提示步骤（上下文压缩等，2026-12-25） */
  private pushNoticeStep(session: Session, title: string, detail?: string): void {
    const now = Date.now()
    this.translator.pushStep(session, {
      id: `notice-${now}`,
      kind: 'notice',
      title,
      detail,
      status: 'done',
      startedAt: now,
      endedAt: now
    })
    if (session.state.id === this.activeId) this.push(true)
  }

  /**
   * 重试前等待：期间暂停任务总超时计时（重试等待不算执行时长，结束后重新计时）；
   * 用户取消或任务被删除时返回 false。
   */
  private async waitBeforeRetry(session: Session, delayMs: number): Promise<boolean> {
    this.clearTaskTimer(session)
    const deadline = Date.now() + delayMs
    for (;;) {
      if ((session.state.status as AgentState['status']) === 'cancelled') return false
      if (!this.sessions.has(session.state.id)) return false
      const left = deadline - Date.now()
      if (left <= 0) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 250)))
    }
    session.taskTimer = setTimeout(() => {
      this.cancel(session.state.id, 'timeout')
    }, TASK_TIMEOUT_MS)
    return true
  }

  /** 跑一轮对话：首轮与继续追问共用（定时器、完成/失败收尾、槽位释放） */
  private async executeTurn(
    session: Session,
    text: string,
    images?: ImageContent[]
  ): Promise<void> {
    const agent = session.agent
    if (!agent) {
      this.releaseExecution(session)
      return
    }
    this.setTaskStatus(session, 'running')
    // 每轮重新累计生成时长（首轮与继续追问共用）
    session.roundGenMs = 0
    session.roundPlanned = false
    session.turnStartedAt = 0
    this.push(true)
    this.clearTaskTimer(session)
    session.taskTimer = setTimeout(() => {
      this.cancel(session.state.id, 'timeout')
    }, TASK_TIMEOUT_MS)
    try {
      if ((session.state.status as AgentState['status']) === 'cancelled') return
      await agent.prompt(text, images && images.length > 0 ? images : undefined)
      // 中止可能发生在 await 期间：状态被 cancel() 改成 cancelled 时不覆盖
      if ((session.state.status as AgentState['status']) === 'cancelled') return
      // pi-agent 把 API/鉴权错误放在最后一条 assistant 消息的 stopReason=error 上正常返回，
      // 不抛异常；不检查会把失败误标成「已完成」，界面也不会提示（2026-10-26 DeepSeek 401）。
      // 临时性失败（超时/网络/429/5xx）自动整轮重试（2026-12-29）：去掉末尾失败消息后
      // agent.continue() 用同一份历史重发，前缀不变、缓存继续命中。
      let failure = readTurnFailure(agent)
      let retried = 0
      while (failure && isRetryableModelFailure(failure) && retried < TURN_MAX_RETRIES) {
        const delay = TURN_RETRY_DELAYS_MS[retried]
        if (!dropLastFailureMessage(agent.state.messages)) break
        retried += 1
        this.pushNoticeStep(
          session,
          `模型请求失败，${Math.max(1, Math.round(delay / 1000))} 秒后自动重试（${retried}/${TURN_MAX_RETRIES}）`,
          sanitizeError(failure)
        )
        this.audit('model-retry', {
          id: session.state.id,
          attempt: retried,
          error: sanitizeError(failure)
        })
        if (!(await this.waitBeforeRetry(session, delay))) return
        try {
          await agent.continue()
        } catch (err) {
          failure = (err as Error)?.message ?? String(err)
          break
        }
        if ((session.state.status as AgentState['status']) === 'cancelled') return
        failure = readTurnFailure(agent)
      }
      if (failure) {
        this.failTurn(session, retried > 0 ? `${failure}（已自动重试 ${retried} 次）` : failure)
        return
      }
      session.state.summary = this.translator.extractSummary(agent)
      // 计划模式只有本轮真的用 todo 列了步骤才停在「待执行」；
      // 纯聊天/答疑正常结束为 done，避免每句话都弹「计划已完成」卡。
      this.setTaskStatus(
        session,
        session.state.mode === 'plan' && session.roundPlanned ? 'planned' : 'done'
      )
      session.state.endedAt = Date.now()
      this.markFinished(session)
      this.audit(session.state.status === 'planned' ? 'planned' : 'done', {
        id: session.state.id,
        steps: session.state.steps.length
      })
      this.push(true)
      this.pushTasks()
      this.scheduleSave()
    } catch (err) {
      if ((session.state.status as AgentState['status']) === 'cancelled') return
      this.failTurn(session, (err as Error)?.message ?? String(err))
    } finally {
      this.clearTaskTimer(session)
      // 本轮结束（含中止/失败）把模型上下文落盘：重启后据此续聊
      this.persistTranscript(session, agent)
      const traceStartedAt = session.roundStartedAt || Date.now()
      // 本轮统计在 finishRound 会清零：先快照给轨迹的 round_end（与面板「本轮统计」一致）
      const roundStats = {
        calls: session.roundCalls,
        genMs: session.roundGenMs,
        input: session.roundInput,
        output: session.roundOutput,
        cacheRead: session.roundCache,
        cost: session.price ? session.roundCost : undefined,
        contextUsed: session.state.context?.used,
        contextWindow: session.state.context?.window
      }
      this.finishRound(session)
      this.closeTraceRound(session, Date.now() - traceStartedAt, roundStats)
      this.releaseExtraAgents()
      this.releaseExecution(session)
      // 任务进入终态后后台复盘一次（同任务只一次；不阻塞/不影响任务结果，2026-12-28）
      this.maybeReflect(session)
    }
  }

  /** 一轮失败收尾：异常与 stopReason=error 共用，保证状态/错误文案/推送一致。 */
  private failTurn(session: Session, message: string): void {
    this.setTaskStatus(session, 'failed')
    session.state.error = sanitizeError(message)
    session.state.endedAt = Date.now()
    // 队列里未送达的插话一并清掉（失败后 Agent 可能保留供续聊，旧插话不能留到下次）
    this.dropPendingSteers(session)
    finalizeRunningSteps(session.state.steps, session.state.endedAt)
    this.markFinished(session)
    this.audit('failed', { id: session.state.id, error: session.state.error })
    this.push(true)
    this.pushTasks()
    this.scheduleSave()
  }

  /** 把模型上下文落盘（裁剪规则在 transcript.ts）。 */
  private persistTranscript(session: Session, agent: Agent): void {
    // 任务已删除（abort 引发的 finally 晚于删除）：别把刚删的记录又写回来
    if (!this.sessions.has(session.state.id)) return
    try {
      const outcome = saveTranscript(
        session.state.id,
        agent.state.messages,
        this.transcriptRecap(session),
        this.transcriptRoot()
      )
      if (outcome.saved) session.hasTranscript = true
      if (outcome.dropped > 0) {
        this.audit('transcript-trim', { id: session.state.id, dropped: outcome.dropped })
      }
    } catch (err) {
      // 落盘失败只影响续聊，不影响本次任务结果
      console.warn('[agent] 对话记录保存失败：', (err as Error).message)
    }
  }

  /** 历史被裁剪时给模型的概要：只用已有的任务/步骤/总结，不编造细节。 */
  private transcriptRecap(session: Session): string {
    const rounds = session.state.steps
      .filter((step) => step.kind === 'round')
      .slice(-8)
      .map((step) => `- ${clipText(step.title, 160)}`)
    const lines = [
      '【较早的对话已被省略，下面是任务概要与用户后续要求；细节需要时请重新查看文件】',
      `任务：${clipText(session.state.task, 500)}`
    ]
    if (session.state.summary) lines.push(`最近总结：${clipText(session.state.summary, 1500)}`)
    if (rounds.length > 0) lines.push('用户后续要求：', ...rounds)
    return lines.join('\n')
  }

  /** 本轮收尾：在步骤流末尾追加一条统计（耗时 / 调用 / token） */
  private finishRound(session: Session): void {
    if (session.roundCalls <= 0) return
    const endedAt = Date.now()
    const startedAt = session.roundStartedAt || endedAt
    session.roundStartedAt = 0
    this.translator.pushStep(session, {
      id: `stats-${session.turn}-${endedAt}`,
      kind: 'stats',
      title: '本轮统计',
      status: 'done',
      startedAt,
      endedAt,
      stats: {
        calls: session.roundCalls,
        input: session.roundInput,
        output: session.roundOutput,
        cacheRead: session.roundCache,
        cost: session.price ? session.roundCost : undefined,
        generationMs: session.roundGenMs,
        contextUsed: session.state.context?.used,
        contextWindow: session.state.context?.window,
        // 任务累计快照：底部「任务累计」只显示最下方一轮；必须在每轮结束时固化，
        // 否则回看历史统计行会显示成最新的累计值
        task: {
          input: session.state.usage.input,
          output: session.state.usage.output,
          cacheRead: session.state.usage.cacheRead,
          cost: session.price ? session.state.usage.cost : undefined
        }
      }
    })
    session.roundCost = 0
    session.roundCalls = 0
    session.roundInput = 0
    session.roundOutput = 0
    session.roundCache = 0
    session.roundGenMs = 0
    session.turnStartedAt = 0
  }

  // ---------------- 确认与提问 ----------------

  private askApproval(
    session: Session,
    toolName: string,
    desc: ApprovalDescription
  ): Promise<boolean> {
    // 一批里可能有多个待确认调用：排队逐个弹，避免后一个覆盖前一个的 pending
    const task = session.interactionChain.then(() =>
      this.waitForApproval(session, toolName, desc)
    )
    session.interactionChain = task.catch(() => false)
    return task
  }

  private waitForApproval(
    session: Session,
    toolName: string,
    desc: ApprovalDescription
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      // 排队等待确认期间任务已被取消：不再弹卡
      if (session.state.status === 'cancelled') {
        resolve(false)
        return
      }
      const id = randomUUID()
      const request: AgentApprovalRequest = {
        ...desc,
        id,
        tool: toolName,
        expiresAt: Date.now() + APPROVAL_TIMEOUT_MS
      }
      const timer = setTimeout(() => {
        if (session.pending?.id !== id) return
        session.pending = null
        session.state.approval = undefined
        if (session.state.status === 'waiting') this.setTaskStatus(session, 'running')
        this.audit('approval', {
          id: session.state.id,
          approvalId: id,
          allow: false,
          reason: 'timeout'
        })
        this.touch(session)
        resolve(false)
      }, APPROVAL_TIMEOUT_MS)

      session.pending = { id, timer, resolve }
      session.state.approval = request
      this.setTaskStatus(session, 'waiting')
      this.touch(session)
      this.notifyAttention(session, 'approval')
    })
  }

  private resolveApproval(session: Session, allow: boolean): void {
    const pending = session.pending
    if (!pending) return
    clearTimeout(pending.timer)
    session.pending = null
    pending.resolve(allow)
  }

  /** ask_user：与确认卡共用 interactionChain，保证同一任务不会同时出现两张卡。 */
  private askQuestion(
    session: Session,
    question: string,
    options: string[]
  ): Promise<string | null> {
    const task = session.interactionChain.then(() =>
      this.waitForAnswer(session, question, options)
    )
    session.interactionChain = task.catch(() => null)
    return task
  }

  private waitForAnswer(
    session: Session,
    question: string,
    options: string[]
  ): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
      // 排队等待回答期间任务已被取消：直接按未回答结束
      if (session.state.status === 'cancelled') {
        resolve(null)
        return
      }
      const id = randomUUID()
      session.pendingQuestion = { id, resolve }
      this.recordTrace(session.state.id, {
        type: 'question',
        at: Date.now(),
        round: uiRoundOf(session),
        id,
        question,
        options: [...options]
      })
      session.state.question = {
        id,
        question,
        options,
        createdAt: Date.now()
      }
      this.setTaskStatus(session, 'waiting')
      this.touch(session)
      this.notifyAttention(session, 'question')
    })
  }

  private resolveQuestion(session: Session, answer: string | null): void {
    const pending = session.pendingQuestion
    if (!pending) return
    session.pendingQuestion = null
    pending.resolve(answer)
  }

  /** 后台任务进入等待时提醒主进程（当前正在看的任务不打扰）。 */
  private notifyAttention(session: Session, kind: 'approval' | 'question'): void {
    if (this.panelActive && this.activeId === session.state.id) return
    const event: AgentAttention = {
      id: session.state.id,
      task: session.state.title ?? session.state.task,
      kind
    }
    for (const listener of this.attentionListeners) listener(event)
  }

  // ---------------- 生命周期杂项 ----------------

  private activeSession(): Session | null {
    if (!this.activeId) return null
    return this.sessions.get(this.activeId) ?? null
  }

  /** 任务记忆列表（设置 → 记忆 页展示用：全局 + 所有项目分组） */
  listMemories(): ReturnType<typeof listAllMemoryGroups> {
    return listAllMemoryGroups(app.getPath('userData'))
  }

  /** 设置页右键删除单个记忆文件（2026-12-28） */
  deleteMemoryFile(filePath: unknown): { ok: boolean; error?: string } {
    return deleteMemoryFileAt(app.getPath('userData'), typeof filePath === 'string' ? filePath : '')
  }

  /** 设置页右键删除整个项目记忆（2026-12-28） */
  deleteProjectMemories(dir: unknown): { ok: boolean; error?: string } {
    return deleteProjectMemoryDir(app.getPath('userData'), typeof dir === 'string' ? dir : '')
  }

  /** 自动复盘记录 + 累计费用 + 开关（设置 → 记忆页；2026-12-28） */
  getLearningState(): AgentLearningState {
    const userData = app.getPath('userData')
    const records = loadReflectionRecords(userData)
    return {
      enabled: readReflectionEnabled(userData),
      records,
      totals: reflectionTotals(records)
    }
  }

  /** 自动复盘开关（设置页） */
  setReflectionEnabled(enabled: boolean): { ok: boolean; enabled: boolean } {
    const userData = app.getPath('userData')
    writeReflectionEnabled(userData, enabled === true)
    this.audit('reflection-config', { enabled: enabled === true })
    return { ok: true, enabled: readReflectionEnabled(userData) }
  }

  /** 清空自动复盘历史（设置页） */
  clearReflections(): { ok: boolean } {
    clearReflectionRecords(app.getPath('userData'))
    return { ok: true }
  }

  /** 任务进入终态后触发后台自动复盘（不阻塞任务；同任务只复盘一次） */
  private maybeReflect(session: Session): void {
    const status = session.state.status
    if (status !== 'done' && status !== 'failed' && status !== 'cancelled') return
    this.reflectionRunner.start({
      taskId: session.state.id,
      taskTitle: session.state.title || session.state.task,
      workspace: session.state.workspace,
      status,
      mode: session.state.mode,
      round: Math.max(1, session.round)
    })
  }

  /** transcript 根目录（userData/agent-transcripts） */
  private transcriptRoot(): string {
    return transcriptDir(app.getPath('userData'))
  }

  /** 旧段（压缩前）快照根目录（userData/agent-segments；2026-12-30） */
  private segmentsRoot(): string {
    return join(app.getPath('userData'), 'agent-segments')
  }

  /** 全量轨迹目录（userData/agent-traces；保留最近 50 个任务） */
  private traceRoot(): string {
    return traceDir(app.getPath('userData'))
  }

  /**
   * 状态切换 + 累计执行时长（2026-12-28）：只统计 preparing/running，
   * 等待确认/提交、排队、轮次间隔不计入；waiting→running 重新计时。
   */
  private setTaskStatus(session: Session, next: AgentState['status']): void {
    const timing = nextActiveTiming(
      { activeMs: session.state.activeMs ?? 0, activeSince: session.activeSince },
      next
    )
    session.state.activeMs = timing.activeMs
    session.activeSince = timing.activeSince
    session.state.status = next
  }

  /** 追加一条全量轨迹记录（失败只告警，不影响任务） */
  private recordTrace(taskId: string, record: AgentTraceRecord): void {
    this.reminderBridge.handleRecord(taskId, record)
    this.appendTraceRecord(taskId, record)
  }

  /** 只写轨迹（不再触发提醒检查；供提醒等内部记录避免递归） */
  private appendTraceRecord(taskId: string, record: AgentTraceRecord): void {
    try {
      // 标注所属压缩段（1 起；2026-12-30）：轨迹抽屉/导出按段过滤
      const session = this.sessions.get(taskId)
      const segment = session?.state.segmentIndex ?? 1
      appendTrace(this.traceRoot(), taskId, { ...record, segment })
    } catch (err) {
      console.warn('[agent] 轨迹写入失败：', (err as Error).message)
    }
  }

  /** 写本轮结束（round_end）；任务进入终态时再追加 task_summary */
  private closeTraceRound(
    session: Session,
    durationMs: number,
    stats?: {
      calls: number
      genMs: number
      input: number
      output: number
      cacheRead: number
      cost?: number
      contextUsed?: number
      contextWindow?: number
    }
  ): void {
    const id = session.state.id
    if (!hasTrace(this.traceRoot(), id)) return
    this.recordTrace(id, {
      type: 'round_end',
      at: Date.now(),
      round: uiRoundOf(session),
      turn: session.turn,
      status: session.state.status,
      durationMs: Math.max(0, durationMs),
      error: session.state.error,
      ...(stats ?? {})
    })
    const status = session.state.status
    if (status === 'done' || status === 'failed' || status === 'cancelled' || status === 'planned') {
      const summary = buildTraceSummary(loadTrace(this.traceRoot(), id))
      if (summary) this.recordTrace(id, summary)
    }
  }

  /** 读取任务的全量轨迹（无记录返回 []） */
  getTrace(id: string): AgentTraceRecord[] {
    return loadTrace(this.traceRoot(), id)
  }

  /** 进入结束态：用户没在看这个任务时标未读完成（点开/回到面板即清除） */
  private markFinished(session: Session): void {
    if (this.panelActive && this.activeId === session.state.id) return
    session.hasUpdate = true
  }

  /** 任务状态变化：更新更新时间（落盘排序用）+ 只在当前任务上推送 */
  private touch(session: Session): void {
    session.updatedAt = Date.now()
    if (session.state.id === this.activeId) this.push(false)
    this.scheduleSave()
  }

  /** 释放超出上限的 Agent（只影响续聊；运行中/排队中/当前任务不释放） */
  private releaseExtraAgents(): void {
    const pinned = new Set<string>(this.runningIds)
    for (const item of this.queue) pinned.add(item.sessionId)
    if (this.activeId) pinned.add(this.activeId)
    const alive = [...this.sessions.values()]
      .filter((session) => session.agent !== null && !pinned.has(session.state.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    for (const session of alive.slice(MAX_LIVE_AGENTS)) {
      session.agent = null
      this.dropPendingSteers(session)
    }
  }

  /** 懒加载：首次使用时读盘（避免 import 期访问 app.getPath） */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    const persisted = loadSessions()
    for (const record of persisted.sessions) {
      const session = restoreSession(record)
      // transcript 在不在决定这个任务重启后能不能继续聊
      session.hasTranscript = hasTranscript(record.id, this.transcriptRoot())
      // 旧段（压缩前）完整快照（任务页/历史/轨迹按段回看；2026-12-30）
      session.segments = loadSegments(record.id, this.segmentsRoot())
      this.sessions.set(record.id, session)
    }
    // 被 MAX_SESSIONS 裁掉/删除失败留下的 transcript 一并清理。
    // 索引缺失/损坏时不清理：这时空列表不代表任务真的没了。
    if (persisted.healthy) {
      pruneTranscripts([...this.sessions.keys()], this.transcriptRoot())
      pruneSegments([...this.sessions.keys()], this.segmentsRoot())
    }
    this.activeId =
      persisted.activeId && this.sessions.has(persisted.activeId)
        ? persisted.activeId
        : (persisted.sessions[0]?.id ?? null)
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      const data: PersistedState = {
        activeId: this.activeId,
        sessions: [...this.sessions.values()].map(
          (session): PersistedSession => ({
            id: session.state.id,
            task: session.state.task,
            ...(session.state.title ? { title: session.state.title } : {}),
            workspace: session.state.workspace,
            model: session.state.model,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            activeMs: session.state.activeMs,
            status: session.state.status,
            mode: session.state.mode,
            steps: session.state.steps,
            todos: session.state.todos,
            usage: session.state.usage,
            sources: session.state.sources,
            attachmentPaths: session.attachmentPaths,
            ...(session.attachments.length > 0 ? { attachments: session.attachments } : {}),
            summary: session.state.summary,
            error: session.state.error,
            ...(session.state.ackedRound ? { ackedRound: session.state.ackedRound } : {}),
            ...(session.state.ackedBatches && session.state.ackedBatches.length > 0
              ? { ackedBatches: session.state.ackedBatches.map((item) => ({ ...item })) }
              : {}),
            // 压缩段与上次保留的旧段原文轮数（2026-12-30）
            ...(session.state.segmentIndex && session.state.segmentIndex > 1
              ? { segmentIndex: session.state.segmentIndex }
              : {}),
            ...(session.state.segmentStartedAt && session.state.segmentStartedAt > 0
              ? { segmentStartedAt: session.state.segmentStartedAt }
              : {}),
            ...(typeof session.state.compactKeptTurns === 'number'
              ? { compactKeptTurns: session.state.compactKeptTurns }
              : {})
          })
        )
      }
      saveSessions(data)
    }, SAVE_DEBOUNCE_MS)
  }

  // ---------------- 推送 / 审计 ----------------

  private push(immediate: boolean): void {
    if (immediate) {
      this.flush()
      return
    }
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      this.flush()
    }, PUSH_THROTTLE_MS)
  }

  /** 对外快照：补上运行期才有的 resumable，并复制可变数组（避免渲染侧改到内部状态） */
  private snapshotOf(session: Session | null): AgentState {
    const state = session ? session.state : emptyState()
    return {
      ...state,
      // 压缩分段（2026-12-30）：当前段号 + 已归档旧段摘要（不含当前段）
      segmentIndex: state.segmentIndex ?? 1,
      segments: session ? session.segments.map((seg) => toSegmentSummary(seg)) : [],
      // 当前执行段起点（仅执行中；前端用 activeMs + (now - activeSince) 实时显示；2026-12-28）
      ...(session && session.activeSince > 0 ? { activeSince: session.activeSince } : {}),
      // 有 Agent 可直接续；只有 transcript 也能在下次追问时懒重建
      resumable: session !== null && (session.agent !== null || session.hasTranscript),
      steps: state.steps.map((step) => ({ ...step })),
      todos: state.todos.map((item) => ({ ...item })),
      approval: state.approval ? { ...state.approval } : undefined,
      question: state.question
        ? { ...state.question, options: [...state.question.options] }
        : undefined
    }
  }

  private flush(): void {
    const snapshot = this.snapshotOf(this.activeSession())
    for (const listener of this.stateListeners) {
      try {
        listener(snapshot)
      } catch (err) {
        console.error('[agent] 状态推送失败：', (err as Error).message)
      }
    }
  }

  private pushTasks(): void {
    const tasks = this.listTasks()
    for (const listener of this.tasksListeners) {
      try {
        listener(tasks)
      } catch (err) {
        console.error('[agent] 任务列表推送失败：', (err as Error).message)
      }
    }
  }

  private audit(event: string, data: Record<string, unknown>): void {
    try {
      const dir = join(app.getPath('userData'), 'logs')
      mkdirSync(dir, { recursive: true })
      appendFileSync(
        join(dir, 'agent-audit.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), event, ...data }) + '\n',
        'utf8'
      )
    } catch (err) {
      console.warn('[agent] 审计日志写入失败：', (err as Error).message)
    }
  }

  private clearTaskTimer(session: Session): void {
    if (!session.taskTimer) return
    clearTimeout(session.taskTimer)
    session.taskTimer = null
  }
}

/** 旧段快照 → 摘要（推送前端/列表用；2026-12-30） */
function toSegmentSummary(segment: AgentTaskSegment): AgentTaskSegmentSummary {
  return {
    index: segment.index,
    startedAt: segment.startedAt,
    endedAt: segment.endedAt,
    usage: { ...segment.usage },
    roundCount: segment.roundCount,
    ...(typeof segment.keptTurns === 'number' ? { keptTurns: segment.keptTurns } : {}),
    ...(typeof segment.compactedAt === 'number' ? { compactedAt: segment.compactedAt } : {}),
    ...(segment.mode ? { mode: segment.mode } : {})
  }
}

/**
 * 读取本轮模型请求的失败原因（pi-agent 以 stopReason=error 正常返回，不抛异常）。
 * 只看最后一条 assistant，避免把历史轮次的错误当成当前失败。
 */
function readTurnFailure(agent: Agent): string | null {
  return lastAssistantFailure(agent.state?.messages ?? [])
}

/** 单例（与 backendManager 一致的生活周期） */
export const agentService = new AgentService()
