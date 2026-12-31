/**
 * 版本库 diff 文本 → AgentStepDiff（2026-12-31）：文件页「版本库改动」模式详情区复用 TaskDiff 渲染。
 *
 * 解析 unified diff（git diff / svn diff 同一格式）：`@@ -a,b +c,d @@` 之后的
 * '+' 新增行、'-' 删除行、' ' 上下文行；hunk 头与 "\ No newline at end of file" 记为 meta 行。
 * 文件头（diff --git / Index: / --- / +++）不入行列表；没有 hunk 返回 null（二进制/属性变更等）。
 */
import type { AgentStepDiff, AgentStepDiffLine } from '../../../../electron/ipc/channels'

export function parseUnifiedDiff(output: string, path?: string): AgentStepDiff | null {
  const rawLines = output.split('\n')
  const lines: AgentStepDiffLine[] = []
  let oldLine = 0
  let newLine = 0
  let added = 0
  let deleted = 0
  let inHunk = false
  for (const raw of rawLines) {
    if (raw.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
      if (!match) continue
      oldLine = Number(match[1])
      newLine = Number(match[2])
      inHunk = true
      lines.push({ kind: 'meta', text: raw })
      continue
    }
    if (!inHunk) continue
    if (raw.startsWith('\\')) {
      lines.push({ kind: 'meta', text: raw })
      continue
    }
    if (raw.startsWith('+')) {
      lines.push({ kind: 'add', text: raw.slice(1), newLine })
      newLine += 1
      added += 1
      continue
    }
    if (raw.startsWith('-')) {
      lines.push({ kind: 'del', text: raw.slice(1), oldLine })
      oldLine += 1
      deleted += 1
      continue
    }
    if (raw.startsWith(' ')) {
      lines.push({ kind: 'ctx', text: raw.slice(1), oldLine, newLine })
      oldLine += 1
      newLine += 1
      continue
    }
    // 空尾部行 / 其他说明行：忽略
  }
  if (added === 0 && deleted === 0) return null
  return { ...(path ? { path } : {}), lines, added, deleted }
}
