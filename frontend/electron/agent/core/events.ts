/** Agent 事件流 → 面板步骤（思考/回复/工具/待办/统计）。 */
import type { Agent, AgentEvent } from '@earendil-works/pi-agent-core'
import { describeToolCall } from '../tools'
import { buildStepDiff, buildStepFileChange } from '../tools/diff'
import { estimateCost } from '../model/pricing'
import { resolveBashSandbox, type SandboxState } from '../sandbox/plan'
import {
  MAX_SOURCES,
  MAX_STEPS,
  MAX_STEP_DETAIL,
  clipText,
  uiRoundOf,
  type Session
} from './session'
import type {
  AgentSourceItem,
  AgentStep,
  AgentTodoItem,
  AgentTraceRecord,
  BashSandboxMode
} from '../types'

export interface EventHandlers {
  touch: (session: Session) => void
  audit: (event: string, data: Record<string, unknown>) => void
  /** 全量轨迹落盘（2026-12-25；agent-traces/<taskId>.jsonl） */
  trace: (taskId: string, record: AgentTraceRecord) => void
  /** bash 沙箱状态（2026-12-25；记录 tool_call 的执行位置；缺省不记） */
  sandboxState?: () => SandboxState
}

export class AgentEventTranslator {
  constructor(private readonly handlers: EventHandlers) {}

  onAgentEvent(session: Session, event: AgentEvent): void {
    if (session.state.status === 'cancelled') return
    switch (event.type) {
      case 'message_start': {
        // 运行中插话（steer）被 pi-agent 取出注入上下文：清掉「等待模型处理」标记（2026-12-30）。
        // 用消息对象引用匹配（agent-loop 把 steer 入队的同一对象 push 进 context 并 emit）。
        const message = event.message as unknown
        if (message && session.pendingSteers.size > 0) {
          for (const [stepId, pending] of session.pendingSteers) {
            if (pending.message !== message) continue
            session.pendingSteers.delete(stepId)
            const step = session.state.steps.find((item) => item.id === stepId)
            if (step) delete step.pendingSteer
            this.handlers.touch(session)
            break
          }
        }
        break
      }
      case 'turn_start': {
        // 每次请求模型立刻给一个可见占位：等待首字时不至于像卡死
        session.turn += 1
        this.handlers.trace(session.state.id, {
          type: 'turn_start',
          at: Date.now(),
          round: uiRoundOf(session),
          turn: session.turn
        })
        session.state.usage.calls += 1
        session.roundCalls += 1
        session.turnStartedAt = Date.now()
        if (!session.roundStartedAt) session.roundStartedAt = Date.now()
        this.pushStep(session, {
          id: `thinking-${session.turn}`,
          kind: 'thinking',
          turn: session.turn,
          title: '思考过程',
          detail: '',
          status: 'running',
          startedAt: Date.now()
        })
        break
      }
      case 'message_update': {
        const inner = event.assistantMessageEvent
        if (inner.type === 'text_delta') {
          this.closeThinking(session, session.turn)
          this.appendStream(session, 'text', inner.delta, session.turn)
        } else if (inner.type === 'thinking_delta') {
          this.appendStream(session, 'thinking', inner.delta, session.turn)
        } else if (inner.type === 'text_end') {
          this.closeStream(session, 'text', session.turn)
        } else if (inner.type === 'thinking_end') {
          this.closeThinking(session, session.turn)
        }
        break
      }
      case 'message_end': {
        // 模型响应结束：累计 usage，并挂到本轮正文（没有正文就挂到本轮工具行）
        const message = event.message as {
          role?: string
          timestamp?: number
          content?: unknown
          stopReason?: string
          errorMessage?: string
          usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
        }
        const isAssistant = message?.role === 'assistant'
        // 本轮模型响应已结束（含只发 toolCall、没有 thinking_end/text_delta 的情况）：
        // 立刻收口思考占位，避免工具执行期间一直显示「正在思考…」（2026-12-27）
        if (isAssistant) this.closeThinking(session, session.turn)
        // 生成时长 = 本次模型请求开始 → 响应结束（不含工具执行/等待）
        let durationMs = 0
        if (isAssistant && session.turnStartedAt > 0) {
          durationMs = Date.now() - session.turnStartedAt
          session.roundGenMs += durationMs
          session.turnStartedAt = 0
        }
        // 轨迹（2026-12-25）：完整思考 / 回复正文 / usage / 耗时 / 错误
        if (isAssistant) {
          let thinking = ''
          let text = ''
          const blocks = Array.isArray(message.content) ? message.content : []
          for (const block of blocks) {
            const item = block as { type?: string; thinking?: string; text?: string } | null
            if (!item) continue
            if (item.type === 'thinking' && typeof item.thinking === 'string') thinking += item.thinking
            else if (item.type === 'text' && typeof item.text === 'string') text += item.text
          }
          const usage = message.usage
          const input = usage?.input ?? 0
          const output = usage?.output ?? 0
          const cacheRead = usage?.cacheRead ?? 0
          const cacheWrite = usage?.cacheWrite ?? 0
          let cost: number | undefined
          if (session.price && usage) {
            const at = typeof message.timestamp === 'number' ? message.timestamp : Date.now()
            cost = estimateCost(session.price, { input, cacheRead, output }, at).total
          }
          this.handlers.trace(session.state.id, {
            type: 'llm_response',
            at: Date.now(),
            round: uiRoundOf(session),
            turn: session.turn,
            durationMs,
            input,
            output,
            cacheRead,
            cacheWrite: cacheWrite || undefined,
            cost,
            thinking: thinking || undefined,
            text: text || undefined,
            stopReason: message.stopReason,
            errorMessage: message.errorMessage,
            contextUsed: input + cacheRead + cacheWrite + output,
            contextWindow: session.state.context?.window ?? 0
          })
        }
        if (!isAssistant || !message.usage) break
        const input = message.usage.input ?? 0
        const output = message.usage.output ?? 0
        const cacheRead = message.usage.cacheRead ?? 0
        session.state.usage.input += input
        session.state.usage.output += output
        session.state.usage.cacheRead += cacheRead
        session.roundInput += input
        session.roundOutput += output
        session.roundCache += cacheRead
        // 费用按「请求开始时刻」判断高峰/低谷；未知模型不估算
        if (session.price) {
          const at = typeof message.timestamp === 'number' ? message.timestamp : Date.now()
          const estimate = estimateCost(session.price, { input, cacheRead, output }, at)
          session.roundCost += estimate.total
          session.state.usage.cost = (session.state.usage.cost ?? 0) + estimate.total
        }
        // 当前上下文 = 本次请求的输入（含缓存部分）+ 本次输出
        const windowSize = session.state.context?.window ?? 0
        const cacheWrite = message.usage.cacheWrite ?? 0
        session.state.context = {
          used: input + cacheRead + cacheWrite + output,
          window: windowSize
        }
        const turn = session.turn
        const textStep = session.state.steps.find((step) => step.id === `text-${turn}`)
        if (textStep) {
          textStep.tokens = { input, output }
        } else {
          // 这一轮只有工具调用、没有正文：留给该轮的工具行
          session.turnTokens.set(turn, { input, output })
          const toolStep = session.state.steps.find(
            (step) => step.kind === 'tool' && step.turn === turn
          )
          if (toolStep) {
            toolStep.tokens = { input, output }
            session.turnTokens.delete(turn)
          }
        }
        this.handlers.touch(session)
        break
      }
      case 'turn_end': {
        // 兜底：没有 message_end（异常/无 usage）时也要把这次生成时长计入
        if (session.turnStartedAt > 0) {
          session.roundGenMs += Date.now() - session.turnStartedAt
          session.turnStartedAt = 0
        }
        this.closeStream(session, 'text', session.turn)
        this.closeThinking(session, session.turn)
        break
      }
      case 'tool_execution_start': {
        // 计划模式：模型用 todo 列出步骤才算「产出了计划」（纯聊天不弹按此执行卡）
        if (event.toolName === 'todo') session.roundPlanned = true
        const desc = describeToolCall(event.toolName, event.args, session.state.workspace)
        // bash 执行位置（工具刚开始：按参数与当前沙箱状态算；实际结果再以 details 为准）
        const bashSandbox: BashSandboxMode | undefined =
          event.toolName === 'bash' && this.handlers.sandboxState
            ? resolveBashSandbox(
                {
                  network: (event.args as { network?: unknown } | null)?.network === true,
                  outside: (event.args as { outside?: unknown } | null)?.outside === true
                },
                this.handlers.sandboxState()
              )
            : undefined
        this.handlers.audit('tool', {
          id: session.state.id,
          name: event.toolName,
          args: JSON.stringify(event.args ?? {}).slice(0, 300),
          ...(bashSandbox ? { sandbox: bashSandbox } : {})
        })
        this.handlers.trace(session.state.id, {
          type: 'tool_call',
          at: Date.now(),
          round: uiRoundOf(session),
          turn: session.turn,
          toolCallId: event.toolCallId,
          name: event.toolName,
          args: event.args ?? {},
          ...(bashSandbox ? { sandbox: bashSandbox } : {})
        })
        // 文件修改步骤的 diff 摘要（2026-12-25；tool_execution_start 时文件尚未改动）
        const stepDiff = buildStepDiff(event.toolName, event.args, session.state.workspace)
        // 本步骤触及的工作区文件（2026-12-27；文件标签页按变更过滤/查看 diff）
        const fileChange = buildStepFileChange(event.toolName, event.args, session.state.workspace)
        const step: AgentStep = {
          id: event.toolCallId,
          kind: 'tool',
          turn: session.turn,
          title: desc.title,
          detail: desc.command ?? desc.preview,
          command: desc.command,
          ...(stepDiff ? { diff: stepDiff } : {}),
          ...(fileChange ? { fileChange } : {}),
          status: 'running',
          startedAt: Date.now()
        }
        const tokens = session.turnTokens.get(session.turn)
        const hasToolToken = session.state.steps.some(
          (item) => item.kind === 'tool' && item.turn === session.turn && item.tokens
        )
        if (tokens && !hasToolToken) {
          step.tokens = tokens
          session.turnTokens.delete(session.turn)
        }
        this.pushStep(session, step)
        break
      }
      case 'tool_execution_update': {
        // 长命令的进度（如「已运行 42 秒…」）实时落到步骤详情，避免看起来卡死
        const step = session.state.steps.find((item) => item.id === event.toolCallId)
        if (!step) break
        const content = (event.partialResult as { content?: unknown } | undefined)?.content
        const text = Array.isArray(content)
          ? content
              .filter((block): block is { type: string; text: string } =>
                Boolean(block) && (block as { type?: string }).type === 'text'
              )
              .map((block) => block.text)
              .join(' ')
          : ''
        if (text) {
          step.detail = clipText(text, 200)
          this.handlers.touch(session)
        }
        break
      }
      case 'tool_execution_end': {
        // bash 实际执行位置（取自工具返回的 details.sandbox；未知则不记）
        const rawSandbox = (
          event.result as { details?: { sandbox?: unknown } } | undefined
        )?.details?.sandbox
        const resultSandbox: BashSandboxMode | undefined =
          rawSandbox === 'sandbox' ||
          rawSandbox === 'sandbox-net' ||
          rawSandbox === 'host' ||
          rawSandbox === 'unavailable'
            ? rawSandbox
            : undefined
        // 轨迹（2026-12-25）：完整工具输出（不折叠空白、不截断）
        this.handlers.trace(session.state.id, {
          type: 'tool_result',
          at: Date.now(),
          round: uiRoundOf(session),
          turn: session.turn,
          toolCallId: event.toolCallId,
          name: event.toolName,
          isError: event.isError,
          durationMs: event.durationMs,
          output: this.extractRawToolText(event),
          ...(resultSandbox ? { sandbox: resultSandbox } : {})
        })
        const step = session.state.steps.find((item) => item.id === event.toolCallId)
        if (step) {
          step.status = event.isError ? 'failed' : 'done'
          step.endedAt = Date.now()
          const text = this.extractToolText(event)
          if (text) step.detail = clipText(text, 400)
          this.mergeSources(session, event.result)
          this.handlers.touch(session)
        }
        break
      }
      case 'agent_end': {
        this.closeStream(session, 'text', session.turn)
        this.closeThinking(session, session.turn)
        break
      }
      default:
        break
    }
  }

  /**
   * 收集联网工具的 details.sources（跨多次搜索按 URL 去重）。
   *
   * 任务面板的引用悬浮卡片与对话模式共用同一份字段（站点/日期/标题/摘要），
   * 不把 URL 拼成文字再解析——搜索结果本来就有结构化数据。
   */
  private mergeSources(session: Session, result: unknown): void {
    const details = (result as { details?: { sources?: unknown } } | undefined)?.details
    const incoming = details?.sources
    if (!Array.isArray(incoming) || incoming.length === 0) return

    const sources: AgentSourceItem[] = session.state.sources ?? []
    const seen = new Set(sources.map((item) => normalizeSourceUrl(item.url)))
    for (const candidate of incoming) {
      if (!candidate || typeof candidate !== 'object') continue
      const item = candidate as Partial<AgentSourceItem>
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      if (!url) continue
      const key = normalizeSourceUrl(url)
      if (seen.has(key)) continue
      seen.add(key)
      sources.push({
        index: typeof item.index === 'number' ? item.index : sources.length + 1,
        title: typeof item.title === 'string' ? item.title : '',
        url,
        snippet: typeof item.snippet === 'string' ? item.snippet : '',
        site_name: typeof item.site_name === 'string' ? item.site_name : '',
        date: typeof item.date === 'string' ? item.date : ''
      })
      if (sources.length >= MAX_SOURCES) break
    }
    session.state.sources = sources
  }

  private extractToolText(event: Extract<AgentEvent, { type: 'tool_execution_end' }>): string {
    const content = event.result?.content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /** 工具结果原文（轨迹全量用：保留换行/空白，不截断） */
  private extractRawToolText(event: Extract<AgentEvent, { type: 'tool_execution_end' }>): string {
    const content = event.result?.content
    if (!Array.isArray(content)) {
      try {
        return typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? '')
      } catch {
        return String(event.result ?? '')
      }
    }
    return content
      .filter((block): block is { type: 'text'; text: string } => block?.type === 'text')
      .map((block) => block.text)
      .join('\n')
  }

  private appendStream(
    session: Session,
    kind: 'text' | 'thinking',
    delta: string,
    turn: number
  ): void {
    const id = `${kind}-${turn}`
    let step = session.state.steps.find((item) => item.id === id)
    if (!step) {
      step = {
        id,
        kind,
        turn,
        title: kind === 'text' ? '回复' : '思考过程',
        detail: '',
        status: 'running',
        startedAt: Date.now()
      }
      session.state.steps.push(step)
      this.trimSteps(session)
    }
    step.detail = clipText((step.detail ?? '') + delta, MAX_STEP_DETAIL)
    this.handlers.touch(session)
  }

  private closeStream(session: Session, kind: 'text' | 'thinking', turn: number): void {
    const step = session.state.steps.find((item) => item.id === `${kind}-${turn}`)
    if (!step || step.status !== 'running') return
    step.status = 'done'
    step.endedAt = Date.now()
    if (kind === 'text' && (step.detail ?? '').trim() === '') {
      session.state.steps = session.state.steps.filter((item) => item !== step)
    }
    this.handlers.touch(session)
  }

  /** 思考占位：收到正文或本轮结束就收口；没有思考内容则移除（运行中保留，用来显示「正在思考…」） */
  private closeThinking(session: Session, turn: number): void {
    const step = session.state.steps.find((item) => item.id === `thinking-${turn}`)
    if (!step || step.status !== 'running') return
    step.status = 'done'
    step.endedAt = Date.now()
    if ((step.detail ?? '').trim() === '') {
      session.state.steps = session.state.steps.filter((item) => item !== step)
    }
    this.handlers.touch(session)
  }

  pushStep(session: Session, step: AgentStep): void {
    session.state.steps.push(step)
    this.trimSteps(session)
    this.handlers.touch(session)
  }

  /** 步骤上限：只丢已结束的最旧步骤，正在跑的保留 */
  private trimSteps(session: Session): void {
    if (session.state.steps.length <= MAX_STEPS) return
    const overflow = session.state.steps.length - MAX_STEPS
    let removed = 0
    session.state.steps = session.state.steps.filter((step) => {
      if (removed >= overflow) return true
      if (step.status === 'running') return true
      removed += 1
      return false
    })
  }

  applyTodo(
    session: Session,
    items: Array<{ text: string; status: 'pending' | 'active' | 'done' }>
  ): void {
    const todos: AgentTodoItem[] = items.map((item, index) => ({
      id: `todo-${index}`,
      text: item.text,
      status: item.status
    }))
    session.state.todos = todos
    const step = session.state.steps.find((item) => item.id === 'todo')
    const line = todos
      .map(
        (item) =>
          `${item.status === 'done' ? '☑' : item.status === 'active' ? '▸' : '☐'} ${item.text}`
      )
      .join('\n')
    if (step) {
      step.detail = line
      step.status = 'done'
    } else {
      session.state.steps.push({
        id: 'todo',
        kind: 'todo',
        title: '拆解任务',
        detail: line,
        status: 'done',
        startedAt: Date.now(),
        endedAt: Date.now()
      })
    }
    this.handlers.trace(session.state.id, {
      type: 'todo',
      at: Date.now(),
      round: uiRoundOf(session),
      items: todos.map((item) => ({ text: item.text, status: item.status }))
    })
    this.handlers.touch(session)
  }

  extractSummary(agent: Agent): string {
    const messages = agent.state?.messages ?? []
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (message.role !== 'assistant') continue
      const text = (message.content ?? [])
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (text) return clipText(text, MAX_STEP_DETAIL)
    }
    return ''
  }
}

/** 来源 URL 归一化：忽略 hash 与末尾斜杠（与对话模式 normalizeUrl 口径一致） */
function normalizeSourceUrl(value: string): string {
  try {
    const url = new URL(value)
    url.hash = ''
    return url.toString().replace(/\/$/, '')
  } catch {
    return value
  }
}
