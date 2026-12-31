/**
 * 文件标签页的弹窗（2026-12-28）：
 *  - FileNameDialog：重命名 / 新建文件 / 新建文件夹的名称输入；
 *  - ConflictDialog：拖入/粘贴遇到同名项时选处理策略（覆盖 / 保留两者自动改名 / 跳过）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Button, ModalShell } from '../../../shared/ui'
import type { WorkspaceConflictMode } from '../../../../electron/ipc/channels'

export interface FileNameDialogProps {
  open: boolean
  title: string
  initial: string
  placeholder?: string
  confirmText?: string
  /** 主进程返回的错误（同名已存在等）：保留弹窗让用户改名 */
  error?: string | null
  onConfirm: (name: string) => void
  onClose: () => void
}

export function FileNameDialog({
  open,
  title,
  initial,
  placeholder,
  confirmText = '确定',
  error = null,
  onConfirm,
  onClose
}: FileNameDialogProps): ReactElement | null {
  const [value, setValue] = useState(initial)
  const inputRef = useRef<HTMLInputElement | null>(null)

  // 每次打开重置输入（重命名预填原名，新建留空）
  useEffect(() => {
    if (open) setValue(initial)
  }, [open, initial])

  useEffect(() => {
    if (!open) return
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open])

  const submit = (): void => {
    const name = value.trim()
    if (!name) return
    onConfirm(name)
  }

  return (
    <ModalShell
      open={open}
      title={title}
      size="sm"
      initialFocusRef={inputRef}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={!value.trim()} onClick={submit}>
            {confirmText}
          </Button>
        </>
      }
    >
      <input
        ref={inputRef}
        className="work-files-name-input"
        value={value}
        placeholder={placeholder ?? '输入名称'}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            submit()
          }
        }}
      />
      {error ? <div className="work-files-name-error">{error}</div> : null}
    </ModalShell>
  )
}

export interface ConflictDialogProps {
  open: boolean
  /** 目标目录展示文案（相对路径或「工作区根目录」） */
  dirLabel: string
  conflicts: string[]
  onChoose: (mode: WorkspaceConflictMode | null) => void
}

export function ConflictDialog({
  open,
  dirLabel,
  conflicts,
  onChoose
}: ConflictDialogProps): ReactElement | null {
  return (
    <ModalShell
      open={open}
      title={`有 ${conflicts.length} 项已存在`}
      size="sm"
      onClose={() => onChoose(null)}
      footer={
        <>
          <Button variant="ghost" onClick={() => onChoose(null)}>
            取消
          </Button>
          <Button onClick={() => onChoose('skip')}>跳过已存在</Button>
          <Button onClick={() => onChoose('rename')}>保留两者（自动改名）</Button>
          <Button variant="danger" onClick={() => onChoose('overwrite')}>
            覆盖
          </Button>
        </>
      }
    >
      <p className="work-files-dialog-text">
        目标位置「{dirLabel}」下已有同名项，请选择处理方式：
      </p>
      <ul className="work-files-conflict-list">
        {conflicts.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
    </ModalShell>
  )
}
