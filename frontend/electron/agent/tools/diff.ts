/**
 * 文件修改步骤的 diff 摘要（2026-12-25）：给任务面板展示「修改了什么」。
 *
 * 由 events 在 tool_execution_start（文件尚未改动）时调用：
 *  - edit_file：读当前文件定位 old_string，带前后 2 行上下文，输出 -old / +new；
 *  - write_file：新文件全部 + 行；覆盖已有文件做行级 LCS diff（带上下文，改动块之间省略）；
 *  - 其它工具不生成；生成失败静默返回 null，不影响工具执行。
 * 行数上限 MAX_STEP_DIFF_LINES（保留开头，剩余记 omitted）；文件 > MAX_READ_BYTES 不读旧内容。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolveMutationTarget } from '../workspace'
import type { AgentStepDiff, AgentStepDiffLine } from '../types'

/** 一个步骤最多记录的 diff 行数（含上下文/省略行） */
export const MAX_STEP_DIFF_LINES = 120
/** 改动前后各带多少行上下文 */
const CONTEXT_LINES = 2
/** 读取旧文件内容的大小上限（超过则不做上下文/行级 diff） */
const MAX_READ_BYTES = 512 * 1024
/** LCS 单元格上限（超过退化为逐行对比，避免大文件卡主进程） */
const MAX_LCS_CELLS = 400_000

interface DiffOp {
  kind: 'ctx' | 'del' | 'add'
  text: string
}

function splitLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function finalizeDiff(
  lines: AgentStepDiffLine[],
  added: number,
  deleted: number,
  rawPath: string
): AgentStepDiff | null {
  if (lines.length === 0 && added === 0 && deleted === 0) return null
  const kept = lines.slice(0, MAX_STEP_DIFF_LINES)
  const omitted = lines.length - kept.length
  return {
    path: rawPath,
    lines: kept,
    added,
    deleted,
    ...(omitted > 0 ? { omitted } : {})
  }
}

/** edit_file：old_string 定位在文件中的位置（连续行匹配）；找不到返回 -1 */
function locateLines(fileLines: string[], target: string[]): number {
  if (target.length === 0) return -1
  outer: for (let i = 0; i + target.length <= fileLines.length; i += 1) {
    for (let j = 0; j < target.length; j += 1) {
      if (fileLines[i + j] !== target[j]) continue outer
    }
    return i
  }
  return -1
}

function buildEditDiff(
  rawPath: string,
  oldText: string,
  newText: string,
  workspace: string
): AgentStepDiff | null {
  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)
  if (oldLines.length === 0 && newLines.length === 0) return null

  let fileLines: string[] | null = null
  try {
    const { abs } = resolveMutationTarget(workspace, rawPath)
    if (existsSync(abs) && statSync(abs).size <= MAX_READ_BYTES) {
      fileLines = splitLines(readFileSync(abs, 'utf8'))
    }
  } catch {
    fileLines = null
  }
  const start = fileLines ? locateLines(fileLines, oldLines) : -1

  const lines: AgentStepDiffLine[] = []
  if (fileLines && start >= 0) {
    for (let i = Math.max(0, start - CONTEXT_LINES); i < start; i += 1) {
      lines.push({ kind: 'ctx', text: fileLines[i] })
    }
  }
  for (const text of oldLines) lines.push({ kind: 'del', text })
  for (const text of newLines) lines.push({ kind: 'add', text })
  if (fileLines && start >= 0) {
    const end = start + oldLines.length
    for (let i = end; i < Math.min(fileLines.length, end + CONTEXT_LINES); i += 1) {
      lines.push({ kind: 'ctx', text: fileLines[i] })
    }
  }
  return finalizeDiff(lines, newLines.length, oldLines.length, rawPath)
}

/** 行级 LCS diff；单元格超出上限返回 null（调用方走逐行退化） */
function lineDiff(a: string[], b: string[]): DiffOp[] | null {
  if (a.length === 0) return b.map((text) => ({ kind: 'add' as const, text }))
  if (b.length === 0) return a.map((text) => ({ kind: 'del' as const, text }))
  if (a.length * b.length > MAX_LCS_CELLS) return null
  const m = a.length
  const n = b.length
  const rows: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1))
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      rows[i][j] = a[i] === b[j] ? rows[i + 1][j + 1] + 1 : Math.max(rows[i + 1][j], rows[i][j + 1])
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'ctx', text: a[i] })
      i += 1
      j += 1
    } else if (rows[i + 1][j] >= rows[i][j + 1]) {
      ops.push({ kind: 'del', text: a[i] })
      i += 1
    } else {
      ops.push({ kind: 'add', text: b[j] })
      j += 1
    }
  }
  while (i < m) {
    ops.push({ kind: 'del', text: a[i] })
    i += 1
  }
  while (j < n) {
    ops.push({ kind: 'add', text: b[j] })
    j += 1
  }
  return ops
}

/** 只保留变更行及前后各 CONTEXT_LINES 行；中间大段未改动用 meta 行省略 */
function withContext(ops: DiffOp[]): AgentStepDiffLine[] {
  const keep = new Array<boolean>(ops.length).fill(false)
  for (let index = 0; index < ops.length; index += 1) {
    if (ops[index].kind === 'ctx') continue
    const from = Math.max(0, index - CONTEXT_LINES)
    const to = Math.min(ops.length - 1, index + CONTEXT_LINES)
    for (let k = from; k <= to; k += 1) keep[k] = true
  }
  const out: AgentStepDiffLine[] = []
  let lastKept = -1
  for (let index = 0; index < ops.length; index += 1) {
    if (!keep[index]) continue
    if (lastKept >= 0 && index - lastKept > 1) {
      out.push({ kind: 'meta', text: `… 省略 ${index - lastKept - 1} 行未改动内容` })
    }
    out.push(ops[index])
    lastKept = index
  }
  return out
}

/** 大文件退化：逐行对比，只保留前 300 行变更展示（计数仍统计全量） */
function fallbackLineDiff(a: string[], b: string[]): {
  lines: AgentStepDiffLine[]
  added: number
  deleted: number
} {
  const max = Math.max(a.length, b.length)
  const lines: AgentStepDiffLine[] = []
  let added = 0
  let deleted = 0
  for (let i = 0; i < max; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === right) continue
    if (left !== undefined) deleted += 1
    if (right !== undefined) added += 1
    if (lines.length < 300) {
      if (left !== undefined) lines.push({ kind: 'del', text: left })
      if (right !== undefined) lines.push({ kind: 'add', text: right })
    }
  }
  return { lines, added, deleted }
}

function buildWriteDiff(rawPath: string, content: string, workspace: string): AgentStepDiff | null {
  const newLines = splitLines(content)
  let oldLines: string[] | null = null
  let exists = false
  try {
    const { abs } = resolveMutationTarget(workspace, rawPath)
    exists = existsSync(abs)
    if (exists && statSync(abs).size <= MAX_READ_BYTES) {
      oldLines = splitLines(readFileSync(abs, 'utf8'))
    }
  } catch {
    exists = false
    oldLines = null
  }
  if (!exists || oldLines === null) {
    // 新文件（或旧内容不可读）：全部展示为新增行
    const lines: AgentStepDiffLine[] = newLines.map((text) => ({ kind: 'add', text }))
    return finalizeDiff(lines, newLines.length, 0, rawPath)
  }
  const ops = lineDiff(oldLines, newLines)
  if (ops === null) {
    const degraded = fallbackLineDiff(oldLines, newLines)
    return finalizeDiff(degraded.lines, degraded.added, degraded.deleted, rawPath)
  }
  let added = 0
  let deleted = 0
  for (const op of ops) {
    if (op.kind === 'add') added += 1
    else if (op.kind === 'del') deleted += 1
  }
  if (added === 0 && deleted === 0) return null
  return finalizeDiff(withContext(ops), added, deleted, rawPath)
}

/** 入口：按工具名与参数生成 diff 摘要；不需要/失败返回 null */
export function buildStepDiff(
  toolName: string,
  args: unknown,
  workspace: string
): AgentStepDiff | null {
  try {
    const a = (args ?? {}) as Record<string, unknown>
    const rawPath = typeof a.path === 'string' ? a.path.trim() : ''
    if (!rawPath) return null
    if (toolName === 'edit_file') {
      const oldText = typeof a.old_string === 'string' ? a.old_string : ''
      const newText = typeof a.new_string === 'string' ? a.new_string : ''
      if (!oldText && !newText) return null
      return buildEditDiff(rawPath, oldText, newText, workspace)
    }
    if (toolName === 'write_file') {
      const content = typeof a.content === 'string' ? a.content : ''
      return buildWriteDiff(rawPath, content, workspace)
    }
  } catch {
    /* 生成 diff 失败不影响工具执行/展示 */
  }
  return null
}
