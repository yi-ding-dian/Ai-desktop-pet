/** 任务进行中的输入条：附件、历史、追问、发送/中止。 */
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactElement } from 'react'
import type { AgentStep } from '../../../../electron/ipc/channels'
import { Textarea } from '../../../shared/ui/components/Textarea'
import { clipboardFileList, insertTextAtCursor, quotePath } from '../../../modules/chat/file-support'
import AttachmentStrip from '../../input/AttachmentStrip'
import {
  refToken,
  removeRefToken,
  type AttachedFile
} from '../../input/inline-ref'
import type { AttachAddResult } from '../hooks/useTaskAttachments'
import {
  ComposerHistoryButton,
  ComposerHistoryPopover,
  useComposerHistory
} from '../../input/ComposerHistory'
import type { ComposerHistoryItem } from '../../input/chat-history'

function PaperclipIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  )
}

function SendIcon(): ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M22 2 11 13" />
      <path d="M22 2 15 22l-4-9-9-4 20-7Z" />
    </svg>
  )
}

function StopIcon(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" rx="2.5" />
    </svg>
  )
}

/** 运行条计时：mm:ss（长命令比「47s」更直观） */
function formatRunningTime(step: AgentStep, now: number): string {
  const seconds = Math.max(0, Math.round(((step.endedAt ?? now) - step.startedAt) / 1000))
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  const ss = String(seconds % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export interface ComposerBarProps {
  value: string
  busy: boolean
  resumable?: boolean
  status?: string
  /** 当前正在运行的工具步骤（长命令时在输入框上方常驻显示） */
  runningStep?: AgentStep | null
  /** 计时基准（每秒刷新，运行条据此显示已运行时长） */
  now?: number
  attachments: AttachedFile[]
  previews: Record<string, string>
  notice: string | null
  error: string | null
  /** 递增时聚焦输入框（计划完成卡「继续追问」；2026-12-28） */
  focusTick?: number
  /** 正在压缩上下文：禁用输入并显示提示（2026-12-30） */
  compacting?: boolean
  /** 当前任务 id：切换任务时清空历史翻阅状态 */
  taskId: string
  /** 本任务已发送的消息（最旧在前、最新在后） */
  history: ComposerHistoryItem[]
  /** 当前压缩段号（2026-12-30；历史弹层段切换用） */
  segmentIndex?: number
  /** 压缩段选项（含当前段；>1 项时历史弹层显示段切换；2026-12-30） */
  segmentOptions?: Array<{ index: number; label: string; current?: boolean }>
  /** 按需读取旧段已发送轮次（切换历史弹层段用；2026-12-30） */
  loadSegmentHistory?: (index: number) => Promise<ComposerHistoryItem[]>
  /** 点击历史条目的时间：定位到消息流里的原文 */
  onLocateHistory: (item: ComposerHistoryItem) => void
  onValueChange: (value: string) => void
  onDrop: (event: ReactDragEvent<HTMLDivElement>) => Promise<AttachAddResult>
  onRemoveAttachment: (path: string) => void
  /** 粘贴的是本机绝对路径时返回 true（并异步读取文件）；不支持的路径经 onRejectedPath 填回输入框 */
  onPaste: (text: string, onRejectedPath?: (path: string) => void) => boolean
  /** 剪贴板里的文件/图片对象（与拖拽共用附件逻辑），返回新增附件与不支持类型的文件 */
  onPasteFiles: (files: File[]) => Promise<AttachAddResult>
  onPickFiles: () => Promise<AttachAddResult>
  /** 点击运行条：定位到消息流里正在跑的那一行 */
  onLocateStep?: (step: AgentStep) => void
  /** 是否显示「↓ 最新」悬浮按钮（在发送按钮正上方；2026-12-30） */
  showJump?: boolean
  onJumpToBottom?: () => void
  onSend: () => void | Promise<void>
  onStop: () => void
}

export default function ComposerBar({
  value,
  busy,
  resumable,
  status,
  runningStep = null,
  now = Date.now(),
  attachments,
  previews,
  notice,
  error,
  focusTick = 0,
  compacting = false,
  taskId,
  history,
  segmentIndex = 1,
  segmentOptions,
  loadSegmentHistory,
  onLocateHistory,
  onValueChange,
  onDrop,
  onRemoveAttachment,
  onPaste,
  onPasteFiles,
  onPickFiles,
  onLocateStep,
  showJump = false,
  onJumpToBottom,
  onSend,
  onStop
}: ComposerBarProps): ReactElement {
  const inputDisabled = !resumable || status === 'waiting' || status === 'queued' || compacting
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // 历史弹层段切换（2026-12-30）：默认当前段轮次；可切旧段按需读取
  const [historySegment, setHistorySegment] = useState<number | null>(null)
  const [segmentHistories, setSegmentHistories] = useState<Record<number, ComposerHistoryItem[]>>({})
  const [segmentHistoryLoading, setSegmentHistoryLoading] = useState(false)
  useEffect(() => {
    setHistorySegment(null)
    setSegmentHistories({})
  }, [taskId])
  useEffect(() => {
    if (historySegment === null || historySegment === segmentIndex) return
    if (segmentHistories[historySegment] || !loadSegmentHistory) return
    let alive = true
    setSegmentHistoryLoading(true)
    void loadSegmentHistory(historySegment)
      .then((items) => {
        if (!alive) return
        setSegmentHistories((prev) => ({ ...prev, [historySegment]: items }))
      })
      .catch(() => {
        if (alive) setSegmentHistories((prev) => ({ ...prev, [historySegment]: [] }))
      })
      .finally(() => {
        if (alive) setSegmentHistoryLoading(false)
      })
    return () => {
      alive = false
    }
  }, [historySegment, segmentIndex, segmentHistories, loadSegmentHistory])
  const selectedHistorySegment = historySegment ?? segmentIndex
  const effectiveHistory =
    selectedHistorySegment === segmentIndex
      ? history
      : (segmentHistories[selectedHistorySegment] ?? [])
  const segmentSwitch =
    segmentOptions && segmentOptions.length > 1
      ? {
          options: segmentOptions,
          selected: selectedHistorySegment,
          onSelect: (index: number) => setHistorySegment(index === segmentIndex ? null : index),
          loading: segmentHistoryLoading
        }
      : undefined
  const historyControls = useComposerHistory({
    value,
    onValueChange,
    history: effectiveHistory,
    scopeKey: taskId,
    listKey: `${taskId}:${selectedHistorySegment}`,
    onLocate: onLocateHistory,
    textareaRef,
    fillDisabled: inputDisabled,
    segmentSwitch
  })

  const refocusInput = (tag: string): void => {
    const el = textareaRef.current
    if (!el || el.disabled) {
      console.log('[composer] refocus skipped', tag, {
        hasEl: Boolean(el),
        disabled: el?.disabled
      })
      return
    }
    el.focus()
    const active = document.activeElement as HTMLElement | null
    console.log('[composer] refocus', tag, 'active=', active?.tagName, active?.className)
  }

  const sendNow = (): void => {
    historyControls.reset()
    const pending = onSend()
    // 发送后焦点留在输入框，方便随时继续追问（2026-12-30）：立即 + 下一帧 + 稍后各试一次，
    // 发送完成（followUp 返回）后再试一次（点击按钮/React 更新/主进程回推 state 都可能移动焦点）
    refocusInput('sync')
    window.requestAnimationFrame(() => refocusInput('raf'))
    window.setTimeout(() => refocusInput('60ms'), 60)
    if (pending && typeof (pending as Promise<void>).then === 'function') {
      void (pending as Promise<void>).then(
        () => refocusInput('sent'),
        () => refocusInput('sent-fail')
      )
    }
  }

  // 计划完成卡「继续追问」：输入框聚焦并滚到可见（2026-12-28）
  useEffect(() => {
    if (focusTick <= 0) return
    const el = textareaRef.current
    if (!el || el.disabled) return
    el.focus()
    el.scrollIntoView({ block: 'nearest' })
  }, [focusTick])

  /** 新增附件后，把 [图片1] / [文件1.pdf] 插到光标处；不支持类型的文件直接插绝对路径 */
  const insertFiles = (result: AttachAddResult): void => {
    const tokens = [
      ...result.added.map((file) => refToken(file.ref ?? file.name)),
      ...result.rejected.map((file) => quotePath(file.path))
    ]
    if (tokens.length === 0) return
    insertTextAtCursor(textareaRef.current, tokens.join(' '), value, onValueChange)
  }

  /** 粘贴的绝对路径类型不支持：把路径填回输入框（原文本已 preventDefault 拦下） */
  const insertRejectedPath = (path: string): void => {
    insertTextAtCursor(textareaRef.current, quotePath(path), value, onValueChange)
  }

  /** 删除缩略图时同步删掉正文里的引用标记 */
  const removeAttachment = (path: string): void => {
    const ref = attachments.find((file) => file.path === path)?.ref
    onRemoveAttachment(path)
    if (ref) onValueChange(removeRefToken(value, refToken(ref)))
  }

  return (
    <div
      className="task-composer"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => void onDrop(event).then(insertFiles)}
    >
      {runningStep ? (
        <div className="task-running-bar">
          <span className="task-spinner" aria-hidden="true" />
          <span className="task-running-label">正在执行</span>
          <code
            className="task-running-cmd"
            title={runningStep.command ?? runningStep.title}
          >
            {runningStep.command ?? runningStep.title}
          </code>
          <span className="task-running-time">{formatRunningTime(runningStep, now)}</span>
          <button
            type="button"
            className="task-running-action"
            onClick={() => onLocateStep?.(runningStep)}
          >
            定位
          </button>
          <button
            type="button"
            className="task-running-action"
            title="中止任务（Esc）"
            onClick={onStop}
          >
            中止
          </button>
        </div>
      ) : null}
      <AttachmentStrip files={attachments} previews={previews} onRemove={removeAttachment} />
      {error || notice ? <div className="task-notice">{error ?? notice}</div> : null}
      <div className="work-input-shell">
        {showJump ? (
          <button type="button" className="task-jump" onClick={onJumpToBottom}>
            ↓ 最新
          </button>
        ) : null}
        <ComposerHistoryButton controls={historyControls} />
        <Textarea
          className="work-input"
          value={value}
          autoGrow
          maxRows={8}
          rows={1}
          textareaRef={textareaRef}
          disabled={inputDisabled}
          placeholder={
            compacting
              ? '正在压缩上下文，请稍候…'
              : status === 'queued'
                ? '任务在排队，开始后可以继续插话'
                : !resumable
                  ? '这个任务的上下文已释放，点「新任务」重新开始'
                  : status === 'planned'
                    ? '计划已生成：可继续追问调整，或点执行按钮开始'
                    : status === 'waiting'
                      ? '请先处理上方的确认/提问'
                      : busy
                        ? '任务进行中，可以插话…（Enter 发送）'
                        : '接着说点什么…（Enter 发送，Shift+Enter 换行）'
          }
          aria-label="任务输入"
          onValueChange={historyControls.onInputChange}
          onKeyDown={(event) => {
            if (historyControls.handleInputKeyDown(event)) return
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              if (resumable && !compacting && value.trim()) sendNow()
            }
          }}
          onPaste={(event) => {
            const files = clipboardFileList(event)
            if (files.length > 0) {
              event.preventDefault()
              void onPasteFiles(files).then(insertFiles)
              return
            }
            const text = event.clipboardData.getData('text')
            if (onPaste(text, insertRejectedPath)) event.preventDefault()
          }}
        />
        <div className="work-input-actions">
          <button
            type="button"
            className="work-attach"
            title="添加文件 / 图片"
            aria-label="添加文件"
            onClick={() => void onPickFiles().then(insertFiles)}
          >
            <PaperclipIcon />
          </button>
          {busy ? (
            <button
              type="button"
              className="work-send work-send-stop"
              title="中止任务（Esc）"
              aria-label="中止"
              onClick={onStop}
            >
              <StopIcon />
            </button>
          ) : (
            <button
              type="button"
              className="work-send"
              title="发送（Enter）"
              aria-label="发送"
              disabled={!value.trim() || !resumable || compacting}
              onClick={sendNow}
            >
              <SendIcon />
            </button>
          )}
        </div>

        <ComposerHistoryPopover controls={historyControls} />
      </div>
    </div>
  )
}
