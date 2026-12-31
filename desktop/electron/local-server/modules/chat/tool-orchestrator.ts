/**
 * 对话工具机制（对齐 Python 端 chat_pipeline/tools.py）：
 * 快通道匹配、工具定义筛选、执行分流（frontend/backend）、步骤事件与结果收口。
 */
import { randomUUID } from 'node:crypto'
import { matchDirective } from '../tools/directives'
import type { ToolRegistry, ToolSpec } from '../tools/registry'

export const FALLBACK_ACK = '好嘞，已经帮你办好啦～'
const SEARCH_TOOL_NAMES = new Set(['web_search', 'web_fetch'])

let toolsUnsupportedState = false

export function toolsUnsupported(): boolean {
  return toolsUnsupportedState
}

export function markToolsUnsupported(): void {
  toolsUnsupportedState = true
}

export function resetToolsSupportState(): void {
  toolsUnsupportedState = false
}

export function forcedToolMissedNotice(toolName: string | null): [string, string] {
  if (toolName === 'create_reminder') {
    return [
      'reminder_tool_missed',
      '这条提醒可能没设上：我这边没收到创建指令，再说一次好吗？'
    ]
  }
  return ['tool_call_missed', '这个操作可能没完成：我这边没收到执行指令，再说一次好吗？']
}

export function matchDirectiveSpec(registry: ToolRegistry, userText: string): ToolSpec | null {
  const name = matchDirective(userText)
  if (name === null) return null
  const spec = registry.get(name)
  if (spec === null) {
    console.warn(`[local-server] 指令命中工具 ${name} 但注册表缺该定义（装配不一致），走正常流`)
    return null
  }
  if ((spec.executor ?? 'frontend') !== 'frontend') return null
  return spec
}

export function ackFor(registry: ToolRegistry | null, toolName: string): string {
  const spec = registry?.get(toolName) ?? null
  if (spec && spec.ack) return spec.ack
  return FALLBACK_ACK
}

export function selectToolDefs(
  registry: ToolRegistry,
  options: { search: boolean }
): Array<Record<string, unknown>> {
  let toolDefs = registry.toOpenAiTools()
  if (!options.search) {
    toolDefs = toolDefs.filter((item) => {
      const fn = item.function as Record<string, unknown> | undefined
      return !SEARCH_TOOL_NAMES.has(String(fn?.name ?? ''))
    })
  }
  return toolDefs
}

const TOOL_TITLES: Record<string, string> = {
  open_settings: '打开设置',
  open_work: '打开工作模式',
  web_search: '联网搜索',
  web_fetch: '抓取网页',
  disk_report: '磁盘巡检',
  clean_disk: '清理磁盘',
  create_reminder: '设置提醒',
  list_reminders: '查看提醒',
  cancel_reminder: '取消提醒',
  save_item: '添加记忆本条目',
  list_items: '查看记忆本',
  rename_item: '重命名记忆本条目',
  open_item: '打开记忆本条目',
  run_program: '运行程序',
  delete_item: '删除记忆本条目',
  delete_path: '删除文件',
  inspect_system: '系统巡检'
}

export function toolStepTitle(name: string, args: Record<string, unknown>): string {
  const base = TOOL_TITLES[name] ?? name
  const candidate = args.query ?? args.url ?? args.name ?? args.text
  if (typeof candidate === 'string' && candidate.trim()) {
    return `${base}「${candidate.trim().replace(/\n/g, ' ').slice(0, 40)}」`
  }
  return base
}

export function toolStepDetail(args: Record<string, unknown>): string {
  let text: string
  try {
    text = JSON.stringify(args)
  } catch {
    text = String(args)
  }
  return text.slice(0, 300)
}

export type ToolStepCallback = (step: Record<string, unknown>) => Promise<void>

async function emitToolStep(
  onStep: ToolStepCallback | undefined,
  options: {
    toolId: string
    name: string
    title: string
    status: 'running' | 'done' | 'failed'
    started: number
    detail?: string
  }
): Promise<void> {
  if (!onStep) return
  const step: Record<string, unknown> = {
    id: options.toolId,
    name: options.name,
    title: options.title,
    status: options.status
  }
  if (options.status !== 'running') {
    step.duration_ms = Math.trunc(Date.now() - options.started)
  }
  if (options.detail) step.detail = options.detail.slice(0, 300)
  try {
    await onStep(step)
  } catch {
    /* 步骤回调异常忽略 */
  }
}

export interface ToolBackendResult {
  ok: boolean
  code: string
  message: string
  model_content?: string
  sources?: unknown[]
  _tool_call_id?: string
  _tool_args?: Record<string, unknown>
}

export type FrontendCall = [string, string, Record<string, unknown>]
export type BackendResultPair = [string, ToolBackendResult]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function runBackendTool(
  spec: ToolSpec,
  args: Record<string, unknown>,
  userText: string
): Promise<ToolBackendResult> {
  if (!spec.handler) {
    console.warn(`[local-server] backend 型工具 ${spec.name} 未配置 handler，按失败处理`)
    return { ok: false, code: 'tool_error', message: `工具 ${spec.name} 暂时不可用` }
  }
  let result: unknown
  try {
    const raw = spec.needsUserText ? spec.handler(args, userText) : spec.handler(args)
    result = await Promise.resolve(raw)
  } catch (err) {
    console.error(`[local-server] backend 型工具 ${spec.name} 执行异常：`, (err as Error).message)
    return { ok: false, code: 'tool_error', message: '工具执行失败，请稍后再试' }
  }
  if (!isRecord(result)) {
    console.warn(`[local-server] backend 型工具 ${spec.name} 返回值不是对象`)
    return { ok: false, code: 'tool_error', message: '工具返回了无法识别的结果' }
  }
  const normalized: ToolBackendResult = {
    ok: Boolean(result.ok),
    code: String(result.code ?? 'tool_result'),
    message: String(result.message ?? '')
  }
  if (typeof result.model_content === 'string' && result.model_content.trim()) {
    normalized.model_content = result.model_content
  }
  if (Array.isArray(result.sources)) normalized.sources = result.sources
  return normalized
}

export async function executeToolCalls(
  registry: ToolRegistry | null,
  calls: FrontendCall[],
  userText: string,
  options: { onStep?: ToolStepCallback } = {}
): Promise<{ frontendCalls: FrontendCall[]; backendResults: BackendResultPair[] }> {
  const frontendCalls: FrontendCall[] = []
  const backendResults: BackendResultPair[] = []
  for (const [toolId, name, rawArgs] of calls) {
    const started = Date.now()
    let args = rawArgs
    const title = toolStepTitle(name, args)
    const detail = toolStepDetail(args)
    await emitToolStep(options.onStep, {
      toolId,
      name,
      title,
      status: 'running',
      started
    })
    const spec = registry?.get(name) ?? null
    if (!spec) {
      frontendCalls.push([toolId, name, args])
      await emitToolStep(options.onStep, {
        toolId,
        name,
        title,
        status: 'done',
        started,
        detail
      })
      continue
    }
    if (spec.prepare) {
      let prepared: unknown
      try {
        prepared = await Promise.resolve(spec.prepare(args, userText))
      } catch (err) {
        console.error(`[local-server] 工具 ${name} 前置解析异常：`, (err as Error).message)
        backendResults.push([
          name,
          { ok: false, code: 'tool_prepare_failed', message: '这个操作没做成，再说一次好吗？' }
        ])
        await emitToolStep(options.onStep, {
          toolId,
          name,
          title,
          status: 'failed',
          started,
          detail: '前置解析异常'
        })
        continue
      }
      if (!isRecord(prepared) || !prepared.ok) {
        const result = isRecord(prepared) ? prepared : {}
        const message = String(result.message ?? '这个操作没做成，再说一次好吗？')
        backendResults.push([
          name,
          {
            ok: false,
            code: String(result.code ?? 'tool_prepare_failed'),
            message
          }
        ])
        await emitToolStep(options.onStep, {
          toolId,
          name,
          title,
          status: 'failed',
          started,
          detail: String(result.message ?? '前置校验未通过')
        })
        continue
      }
      if (isRecord(prepared.args)) args = prepared.args
    }
    if ((spec.executor ?? 'frontend') !== 'backend') {
      frontendCalls.push([toolId, name, args])
      await emitToolStep(options.onStep, {
        toolId,
        name,
        title,
        status: 'done',
        started,
        detail
      })
      continue
    }
    const result = await runBackendTool(spec, args, userText)
    if (spec.feedback && result.model_content) {
      result._tool_call_id = toolId
      result._tool_args = args
    }
    backendResults.push([name, result])
    await emitToolStep(options.onStep, {
      toolId,
      name,
      title,
      status: result.ok ? 'done' : 'failed',
      started,
      detail: String(result.message || detail)
    })
  }
  return { frontendCalls, backendResults }
}

export function composeToolAck(
  registry: ToolRegistry | null,
  frontendCalls: FrontendCall[],
  backendResults: BackendResultPair[]
): string {
  for (const [, result] of backendResults) {
    if (result.model_content) continue
    if (!result.ok && result.message) return String(result.message)
  }
  if (frontendCalls.length > 0) return ackFor(registry, frontendCalls[0][1])
  if (backendResults.length > 0) return ackFor(registry, backendResults[0][0])
  return FALLBACK_ACK
}

export function collectToolCalls(
  toolAcc: Record<number, { id: string | null; name: string | null; arguments: string }>
): FrontendCall[] {
  const calls: FrontendCall[] = []
  for (const index of Object.keys(toolAcc)
    .map(Number)
    .sort((a, b) => a - b)) {
    const item = toolAcc[index]
    if (!item.name) {
      console.warn(`[local-server] 工具调用分片缺 name（index=${index}），跳过派发`)
      continue
    }
    const rawArgs = (item.arguments || '').trim()
    let args: Record<string, unknown> = {}
    if (rawArgs) {
      try {
        const parsed = JSON.parse(rawArgs) as unknown
        if (isRecord(parsed)) args = parsed
        else console.warn(`[local-server] 工具调用参数不是 JSON 对象（name=${item.name}），按空参数派发`)
      } catch {
        console.warn(`[local-server] 工具调用参数不是合法 JSON（name=${item.name}），按空参数派发`)
      }
    }
    calls.push([item.id || `t_${randomUUID().replace(/-/g, '').slice(0, 8)}`, item.name, args])
  }
  return calls
}
