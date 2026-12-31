/**
 * 附件内联引用（2026-10-27）。
 *
 * 粘贴/选择附件时在输入框光标处插入 [真实文件名]（同名冲突加 (2) 后缀），
 * 让用户能在正文里点名某个附件；引用名随附件一起传给模型。
 */
import type { PickedFile } from '../../../electron/ipc/channels'

/** 带引用名的附件（ref 只在渲染侧存在，发送时随 AgentAttachment 一起传） */
export interface AttachedFile extends PickedFile {
  /** 正文引用名：图片1 / 文件1.pdf */
  ref?: string
}

/** 已用过的引用名集合（删除不释放，避免同名重新加入后与正文旧标记歧义） */
export interface RefCounters {
  used: Set<string>
}

export function createRefCounters(): RefCounters {
  return { used: new Set() }
}

/**
 * 生成引用名：直接用真实文件名（2026-12-29 用户定稿，不再用「文件1.md」这种假名）。
 * 同名冲突时在扩展名前加 (2)/(3)…：方案.md → 方案(2).md。
 */
export function nextAttachmentRef(
  name: string,
  _kind: 'image' | 'other',
  counters: RefCounters
): string {
  const base = (name || '').trim() || '附件'
  let ref = base
  if (counters.used.has(ref)) {
    const dot = base.lastIndexOf('.')
    const stem = dot > 0 ? base.slice(0, dot) : base
    const ext = dot > 0 ? base.slice(dot) : ''
    let index = 2
    while (counters.used.has(`${stem}(${index})${ext}`)) index += 1
    ref = `${stem}(${index})${ext}`
  }
  counters.used.add(ref)
  return ref
}

/** 正文里的标记形式 */
export function refToken(ref: string): string {
  return `[${ref}]`
}

/** 在 textarea 光标处插入标记，并把光标移到标记之后 */
export function insertRefToken(
  el: HTMLTextAreaElement | null,
  token: string,
  value: string,
  onChange: (next: string) => void
): void {
  const start = el?.selectionStart ?? value.length
  const end = el?.selectionEnd ?? start
  const next = value.slice(0, start) + token + value.slice(end)
  onChange(next)
  requestAnimationFrame(() => {
    if (!el) return
    el.focus()
    const pos = start + token.length
    el.setSelectionRange(pos, pos)
  })
}

/** 删除附件时把正文里的标记一并去掉（同一个标记出现多次也全部清掉） */
export function removeRefToken(value: string, token: string): string {
  return value.split(token).join('').replace(/[ \t]{2,}/g, ' ')
}
