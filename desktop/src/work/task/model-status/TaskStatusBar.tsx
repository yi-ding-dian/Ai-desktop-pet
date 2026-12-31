/**
 * 任务页顶部状态条（2026-10-26 从 TaskPanel 抽出）：
 * 工作区路径、模型与思考强度菜单、本次费用、账户余额。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { AgentLlmStatus } from '../../../../electron/ipc/channels'
import { getPetBridge } from '../../../shared/pet-bridge'
import { findProvider, matchProviderId } from '../../../settings/form/llm-providers'
import { formatCost, formatTokens, formatWorkspacePath } from '../../shared/format-value'
import type { ThinkingNotice } from './useTaskStatus'

const THINKING_MENU_LABELS: Record<string, string> = {
  low: 'low · 省 token',
  high: 'high · 默认',
  max: 'max · 复杂任务'
}

export interface TaskStatusBarProps {
  workspace: string
  llmStatus: AgentLlmStatus | null
  refreshingLlm: boolean
  thinkingOpen: boolean
  savingThinking: boolean
  thinkingNotice: ThinkingNotice | null
  thinkingRef: React.MutableRefObject<HTMLDivElement | null>
  activeModel: string
  modelTitle: string
  /** 当前任务 id：用于区分「同任务费用增长」与「切换任务」（后者不飘增量） */
  taskId: string
  taskCost: number
  /** 是否存在压缩前对话：显示顶部「对话记录」按钮（2026-12-31） */
  showHistoryButton?: boolean
  /** 点击「对话记录」按钮（打开对话记录面板） */
  onOpenHistory?: (anchor: HTMLElement) => void
  /** 当前工作区的项目记忆条数（0 = 不显示入口；2026-12-28） */
  projectMemoryCount: number
  balanceText: string
  balanceTitle: string
  balanceLow: boolean
  balanceStale: boolean
  /** 正在压缩上下文（2026-12-25） */
  compacting: boolean
  /** 当前任务能否手动压缩（非执行/等待中且上下文可用） */
  canCompact: boolean
  /** 上下文太短不给压的提示文案（非空 = 禁用压缩按钮；2026-12-30） */
  compactShortReason?: string | null
  /** 当前上下文占用（最近一次模型调用后的输入+缓存+输出）与模型窗口（2026-12-26 能量条） */
  contextUsed?: number
  contextWindow?: number
  onCompact: (anchor: HTMLElement) => void
  onToggleThinking: () => void
  onChooseThinking: (level: string) => void
  /** 切换当前配置的模型（2026-12-25） */
  onChooseModel: (model: string) => void
  /** 切换当前生效的 LLM 配置档案 */
  onChooseProfile: (profileId: string) => void
  onRefresh: () => void
}

export default function TaskStatusBar({
  workspace,
  llmStatus,
  refreshingLlm,
  thinkingOpen,
  savingThinking,
  thinkingNotice,
  thinkingRef,
  activeModel,
  modelTitle,
  taskId,
  taskCost,
  showHistoryButton = false,
  onOpenHistory,
  projectMemoryCount,
  balanceText,
  balanceTitle,
  balanceLow,
  balanceStale,
  compacting,
  canCompact,
  compactShortReason = null,
  contextUsed,
  contextWindow,
  onCompact,
  onToggleThinking,
  onChooseThinking,
  onChooseModel,
  onChooseProfile,
  onRefresh
}: TaskStatusBarProps): ReactElement {
  /** 自定义模型名输入（菜单里回车切换） */
  const [customModel, setCustomModel] = useState('')
  /** 本次费用增量飘字（2026-12-28）：同任务费用上涨时在数字上方飘出 +0.0032 */
  const [costDeltas, setCostDeltas] = useState<
    Array<{ id: number; text: string; left: number; top: number }>
  >([])
  const [costPulse, setCostPulse] = useState(0)
  const costRef = useRef<HTMLSpanElement | null>(null)
  const costPrevRef = useRef<{ taskId: string; cost: number } | null>(null)
  const deltaSeqRef = useRef(0)
  const deltaTimersRef = useRef<Map<number, number>>(new Map())

  useEffect(
    () => () => {
      for (const timer of deltaTimersRef.current.values()) window.clearTimeout(timer)
      deltaTimersRef.current.clear()
    },
    []
  )

  useEffect(() => {
    const activeId = taskId || ''
    const prev = costPrevRef.current
    costPrevRef.current = { taskId: activeId, cost: taskCost }
    if (!llmStatus?.showCost || !activeId || !prev || prev.taskId !== activeId) return
    const delta = taskCost - prev.cost
    if (!Number.isFinite(delta) || delta < 0.00005) return
    // 只显示增量数字（不带 ¥，与用户约定一致）；四舍五入后为 0 的不飘
    const text = formatCost(delta).replace(/^¥/, '')
    if (!(Number(text) > 0)) return
    if (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      return
    }
    const rect = costRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const id = ++deltaSeqRef.current
    const lane = (id - 1) % 3
    const badge = {
      id,
      text: `+${text}`,
      // 2026-12-29：从费用数字右侧向右上阶梯飘出，不压住金额本身（遮到余额可接受）
      left: rect.right + 8 + lane * 4,
      top: rect.top - lane * 6
    }
    setCostPulse(id)
    setCostDeltas((list) => [...list.slice(-2), badge])
    const timer = window.setTimeout(() => {
      deltaTimersRef.current.delete(id)
      setCostDeltas((list) => list.filter((item) => item.id !== id))
    }, 1300)
    deltaTimersRef.current.set(id, timer)
  }, [taskId, taskCost, llmStatus?.showCost])

  // 模型候选（2026-12-25）：当前模型 + 服务商预设/DeepSeek 官方常用模型
  const currentBaseUrl = llmStatus?.baseUrl ?? ''
  const currentProviderId = matchProviderId(currentBaseUrl)
  const currentProvider = findProvider(currentProviderId)
  const modelChoices: string[] = []
  const pushModel = (model: string | undefined): void => {
    const value = (model ?? '').trim()
    if (value && !modelChoices.includes(value)) modelChoices.push(value)
  }
  pushModel(llmStatus?.model)
  if (currentProviderId === 'deepseek' || /api\.deepseek\.com/i.test(currentBaseUrl)) {
    pushModel('deepseek-flash')
    pushModel('deepseek-v4-pro')
    pushModel('deepseek-v4-flash-vision-exp')
  } else if (currentProvider?.model) {
    pushModel(currentProvider.model)
  }

  return (
    <div className="task-head-meta">
      {workspace ? (
        <button
          type="button"
          className="task-workspace"
          title={`${workspace}\n点击用默认程序打开`}
          onClick={() => {
            // 2026-12-25：点击工作区路径用系统默认程序（文件管理器）打开该文件夹
            try {
              void getPetBridge().system.openPath(workspace).catch(() => undefined)
            } catch {
              /* 旧 preload / bridge 缺失：忽略 */
            }
          }}
        >
          {formatWorkspacePath(workspace)}
        </button>
      ) : null}
      {showHistoryButton ? (
        <button
          type="button"
          className="task-memory-btn task-segment-top-btn"
          title="对话记录：查看当前/压缩前对话的已发送消息并定位"
          onClick={(event) => onOpenHistory?.(event.currentTarget)}
        >
          对话记录
        </button>
      ) : null}
      {workspace && projectMemoryCount > 0 ? (
        <button
          type="button"
          className="task-memory-btn"
          title={`查看 ${workspace} 的项目记忆（${projectMemoryCount} 条）`}
          onClick={() => {
            try {
              getPetBridge().settings.open({ panel: 'memory', memoryProject: workspace })
            } catch {
              /* bridge 不可用：忽略 */
            }
          }}
        >
          项目记忆 · {projectMemoryCount}
        </button>
      ) : null}
      {llmStatus?.showModel && activeModel ? (
        <div className="task-thinking" ref={thinkingRef}>
          <button
            type="button"
            className="task-model task-thinking-btn"
            title={`${modelTitle}；思考强度 ${llmStatus.thinkingLevel}（点击切换模型/配置/思考强度，新任务生效）`}
            aria-haspopup="menu"
            aria-expanded={thinkingOpen}
            onClick={onToggleThinking}
          >
            <span>{activeModel}</span>
            <span className="task-thinking-level">· {llmStatus.thinkingLevel}</span>
            <span className="task-thinking-caret" aria-hidden="true">
              ▾
            </span>
          </button>
          {thinkingOpen ? (
            <div className="task-thinking-menu pui-scroll" role="menu">
              {(llmStatus.profiles?.length ?? 0) > 0 ? (
                <>
                  <div className="task-thinking-menu-head">
                    模型配置 · 新任务生效（对话下一轮生效）
                  </div>
                  {(llmStatus.profiles ?? []).map((profile) => {
                    const active = (llmStatus.activeProfile || 'default') === profile.id
                    const providerId = matchProviderId(profile.baseUrl)
                    const suffix =
                      providerId === null || providerId === 'custom'
                        ? profile.baseUrl || '未设地址'
                        : profile.model || '未设模型'
                    return (
                      <button
                        key={profile.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={`task-thinking-item${
                          active ? ' task-thinking-item-active' : ''
                        }`}
                        disabled={savingThinking}
                        title={`${profile.name} · ${suffix}${
                          profile.configured ? '' : '（还没有填写 API Key）'
                        }`}
                        onClick={() => onChooseProfile(profile.id)}
                      >
                        <span className="task-thinking-item-label">
                          {profile.name} · {suffix}
                          {profile.configured ? '' : '（未配 Key）'}
                        </span>
                        {active ? <span className="task-thinking-check">✓</span> : null}
                      </button>
                    )
                  })}
                  <div className="task-thinking-menu-head">当前配置的模型</div>
                  {modelChoices.map((model) => {
                    const active = (llmStatus.model ?? '') === model
                    return (
                      <button
                        key={model}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={`task-thinking-item${
                          active ? ' task-thinking-item-active' : ''
                        }`}
                        disabled={savingThinking}
                        onClick={() => onChooseModel(model)}
                      >
                        <span className="task-thinking-item-label">{model}</span>
                        {active ? <span className="task-thinking-check">✓</span> : null}
                      </button>
                    )
                  })}
                  <div className="task-thinking-custom">
                    <input
                      className="task-thinking-input"
                      value={customModel}
                      placeholder="其他模型名，回车切换"
                      aria-label="自定义模型名"
                      onChange={(event) => setCustomModel(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter') return
                        event.preventDefault()
                        const next = customModel.trim()
                        if (!next) return
                        setCustomModel('')
                        onChooseModel(next)
                      }}
                    />
                  </div>
                  {llmStatus.thinkingLevels.length > 0 ? (
                    <div className="task-thinking-divider" />
                  ) : null}
                </>
              ) : null}
              {llmStatus.thinkingLevels.length > 0 ? (
                <>
                  <div className="task-thinking-menu-head">思考强度 · 下次新任务生效</div>
                  {llmStatus.thinkingLevels.map((level) => (
                    <button
                      key={level}
                      type="button"
                      role="menuitemradio"
                      aria-checked={level === llmStatus.thinkingLevel}
                      className={`task-thinking-item${
                        level === llmStatus.thinkingLevel ? ' task-thinking-item-active' : ''
                      }`}
                      disabled={savingThinking}
                      onClick={() => onChooseThinking(level)}
                    >
                      <span>{THINKING_MENU_LABELS[level] ?? level}</span>
                      {level === llmStatus.thinkingLevel ? (
                        <span className="task-thinking-check">✓</span>
                      ) : null}
                    </button>
                  ))}
                </>
              ) : null}
            </div>
          ) : null}
          {thinkingNotice ? (
            <span
              className={`task-thinking-note${
                thinkingNotice.error ? ' task-thinking-note-error' : ''
              }`}
              role="status"
            >
              {thinkingNotice.text}
            </span>
          ) : null}
        </div>
      ) : null}
      {llmStatus?.showCost && taskCost > 0 ? (
        <span
          ref={costRef}
          className="task-cost"
          title="按 DeepSeek 官方价估算的当前任务累计费用（高峰/低谷自动折算）"
        >
          消耗 ≈
          <span
            key={costPulse}
            className={`task-cost-value${costPulse > 0 ? ' task-cost-value-pop' : ''}`}
          >
            {formatCost(taskCost)}
          </span>
        </span>
      ) : null}
      {llmStatus?.showBalance ? (
        <button
          type="button"
          className={`task-balance${balanceLow ? ' task-balance-low' : ''}${
            balanceStale ? ' task-balance-stale' : ''
          }${refreshingLlm ? ' task-balance-busy' : ''}`}
          title={balanceTitle}
          aria-label="刷新账户余额"
          aria-busy={refreshingLlm}
          onClick={onRefresh}
        >
          {balanceText}
          <span className="task-balance-refresh" aria-hidden="true">
            ↻
          </span>
        </button>
      ) : null}
      {typeof contextUsed === 'number' &&
      typeof contextWindow === 'number' &&
      contextWindow > 0 &&
      contextUsed > 0 ? (
        (() => {
          const ratio = contextUsed / contextWindow
          const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)))
          const level =
            ratio >= 0.9
              ? ' task-compact-danger'
              : ratio >= 0.7
                ? ' task-compact-warn'
                : ''
          return (
            <button
              type="button"
              className={`task-compact task-compact-gauge${level}${
                compacting ? ' task-compact-busy' : ''
              }`}
              disabled={!canCompact || compacting || Boolean(compactShortReason)}
              title={
                compacting
                  ? `正在压缩上下文…（${formatTokens(contextUsed)} / ${formatTokens(contextWindow)}，${pct}%）`
                  : compactShortReason
                    ? `${compactShortReason} · 上下文 ${formatTokens(contextUsed)} / ${formatTokens(contextWindow)}（${pct}%）`
                    : `上下文 ${formatTokens(contextUsed)} / ${formatTokens(contextWindow)}（${pct}%）` +
                      ' · 点击手动压缩；占用达 95% 时下一轮开始前自动压缩'
              }
              aria-label={`压缩上下文，当前占用 ${pct}%`}
              onClick={(event) => onCompact(event.currentTarget)}
            >
              <span
                className="task-compact-fill"
                style={{ width: `${pct}%` }}
                aria-hidden="true"
              />
              <span className="task-compact-label">
                {compacting ? '压缩中…' : `压缩上下文 ${pct}%`}
              </span>
            </button>
          )
        })()
      ) : (
        <button
          type="button"
          className="task-compact"
          disabled={!canCompact || compacting || Boolean(compactShortReason)}
          title={
            compacting
              ? '正在压缩上下文…'
              : !canCompact
                ? '任务执行或等待确认中，等这一轮结束后可压缩上下文'
                : compactShortReason
                  ? compactShortReason
                  : '选择压缩方式与保留轮数（结构化/简要摘要/仅清理工具结果），释放上下文空间'
          }
          onClick={(event) => onCompact(event.currentTarget)}
        >
          {compacting ? '压缩中…' : '压缩上下文'}
        </button>
      )}
      {costDeltas.length > 0
        ? createPortal(
            costDeltas.map((item) => (
              <span
                key={item.id}
                className="task-cost-delta"
                style={{ left: item.left, top: item.top }}
                aria-hidden="true"
              >
                {item.text}
              </span>
            )),
            document.querySelector('.work-root') ?? document.body
          )
        : null}
    </div>
  )
}
