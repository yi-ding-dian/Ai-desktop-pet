/** 文件系统工具：列目录 / 读 / 搜 / 写 / 改。 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync
} from 'node:fs'
import { join } from 'node:path'
import { Type } from 'typebox'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  isInsideRoot,
  resolveInsideWorkspace,
  resolveMutationTarget,
  resolveReadablePath
} from '../workspace/workspace'
import { extractDocument, isDocumentPath, looksLikePdf } from '../conversation/file-extract'
import { matchGlob } from './glob'
import {
  APPROX_BYTES_PER_TOKEN,
  READ_DEFAULT_LIMIT_LINES,
  READ_LIMIT_BYTES,
  READ_MAX_LIMIT_LINES,
  READ_MAX_OUTPUT_TOKENS,
  SEARCH_DEFAULT_MAX_RESULTS,
  SEARCH_MAX_OUTPUT_CHARS,
  SKIP_DIRS,
  WRITE_LIMIT_BYTES,
  atomicWrite,
  clipTextToBytes,
  formatBytes,
  isProbablyBinary,
  ok,
  toRel,
  walkFiles,
  type ToolContext
} from './common'

export function createListFiles(root: string): AgentTool {
  const listFiles: AgentTool = {
    name: 'list_files',
    label: '列出目录',
    description:
      '列出工作区内的目录结构（默认跳过 .git/node_modules/dist 等）。path 相对工作区，depth 1–3。传 pattern 时按文件名/相对路径过滤（支持 **、*、?，如 **/*.ts、*.md），返回扁平匹配列表。',
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: '相对工作区的目录，默认工作区根' })),
      depth: Type.Optional(Type.Number({ description: '递归层数 1–3，默认 2' })),
      pattern: Type.Optional(
        Type.String({ description: '文件名/相对路径过滤，如 **/*.ts、*.md（可选）' })
      )
    }),
    execute: async (_id, params) => {
      const p = params as { path?: string; depth?: number; pattern?: string }
      const abs = resolveInsideWorkspace(root, p.path && p.path.trim() ? p.path : '.')
      if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error('不是目录：' + toRel(root, abs))
      const depth = Math.min(Math.max(Math.trunc(p.depth ?? 2), 1), 3)
      const pattern = (p.pattern ?? '').trim()
      const lines: string[] = []
      const walk = (dir: string, level: number): void => {
        if (lines.length >= 300) return
        let entries
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        const sorted = entries.slice().sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        for (const entry of sorted) {
          if (lines.length >= 300) return
          const itemAbs = join(dir, entry.name)
          if (entry.isSymbolicLink()) continue
          const indent = '  '.repeat(level)
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue
            if (!pattern) lines.push(`${indent}${entry.name}/`)
            if (level + 1 < depth) walk(itemAbs, level + 1)
          } else if (entry.isFile()) {
            const rel = toRel(root, itemAbs)
            if (pattern && !matchGlob(pattern, rel)) continue
            const size = (() => {
              try {
                return statSync(itemAbs).size
              } catch {
                return 0
              }
            })()
            lines.push(pattern ? `${rel.replace(/\\/g, '/')}  (${formatBytes(size)})` : `${indent}${entry.name}  (${formatBytes(size)})`)
          }
        }
      }
      walk(abs, 0)
      if (pattern) {
        const body = lines.length ? lines.join('\n') : `没有匹配「${pattern}」的文件`
        return ok(`匹配「${pattern}」的文件（${lines.length}）\n${body}`)
      }
      const body = lines.length ? lines.join('\n') : '（空目录）'
      return ok(`${toRel(root, abs)}/\n${body}`)
    }
  }
  return listFiles
}

export function createReadFile(root: string, ctx: ToolContext): AgentTool {
  const readFile: AgentTool = {
    name: 'read_file',
    label: '读取文件',
    description:
      '读取文本文件，返回带行号的内容；默认最多 200 行、单次结果约 1500 tokens 上限（超出会按整行截断并提示续读 offset）。PDF / Word / Excel 会抽取正文（PDF 按页分隔，可用 pages 指定页范围）。相对路径按工作区解析，也支持工作区外的绝对路径（只读）。大文件请先用 search_text 定位，再用 offset/limit 只读相关区间。',
    parameters: Type.Object({
      path: Type.String({ description: '相对工作区的路径，或任意绝对路径' }),
      offset: Type.Optional(Type.Number({ description: '起始行（1 起；仅文本文件）' })),
      limit: Type.Optional(Type.Number({ description: '最多读取多少行，默认 200，上限 2000；另受单次约 1500 tokens 输出预算限制；仅文本文件' })),
      pages: Type.Optional(
        Type.String({ description: 'PDF 页范围，如 "1-20" 或 "3"（仅 PDF 有效）' })
      )
    }),
    execute: async (_id, params) => {
      const p = params as { path: string; offset?: number; limit?: number; pages?: string }
      const abs = resolveReadablePath(root, p.path)
      if (!existsSync(abs)) throw new Error('文件不存在：' + displayOf(root, abs))
      const stat = statSync(abs)
      if (!stat.isFile()) throw new Error('不是文件：' + displayOf(root, abs))

      // PDF / Office：统一交给后端抽取（同一套解析与文案）；文本仍走本地快路径
      if (isDocumentPath(abs) || looksLikePdf(abs)) {
        if (!ctx.extractDocument) throw new Error('当前环境不支持读取 PDF/Office 文件')
        const document = await extractDocument(abs, ctx.extractDocument, p.pages)
        const header = `文档「${document.name}」已提取 ${document.chars} 字：\n\n`
        const budgetBytes = READ_MAX_OUTPUT_TOKENS * APPROX_BYTES_PER_TOKEN
        const full = header + document.text
        if (Buffer.byteLength(full, 'utf8') <= budgetBytes) return ok(full)
        const bodyBudget = Math.max(budgetBytes - Buffer.byteLength(header, 'utf8'), 0)
        const clipped = clipTextToBytes(
          document.text,
          bodyBudget,
          `\n…（正文过长，已按单次约 ${READ_MAX_OUTPUT_TOKENS} tokens 上限截断；请用 pages 指定页范围分段读取）`
        )
        return ok(header + clipped)
      }

      if (stat.size > READ_LIMIT_BYTES) {
        throw new Error(`文件过大（${formatBytes(stat.size)}），上限 ${formatBytes(READ_LIMIT_BYTES)}；请改用 search_text 定位`)
      }
      const buf = readFileSync(abs)
      if (isProbablyBinary(buf)) throw new Error('看起来是二进制文件，无法作为文本读取')
      const lines = buf.toString('utf8').split(/\r?\n/)
      const offset = Math.max(Math.trunc(p.offset ?? 1), 1)
      const limit = Math.min(
        Math.max(Math.trunc(p.limit ?? READ_DEFAULT_LIMIT_LINES), 1),
        READ_MAX_LIMIT_LINES
      )
      if (offset > lines.length) {
        return ok(`…（共 ${lines.length} 行，offset=${offset} 超出文件范围）`)
      }
      const requestedEnd = Math.min(offset - 1 + limit, lines.length)
      const budgetBytes = READ_MAX_OUTPUT_TOKENS * APPROX_BYTES_PER_TOKEN
      const outLines: string[] = []
      let usedBytes = 0
      let shownEnd = offset - 1
      let longLineClipped = false
      for (let i = offset - 1; i < requestedEnd; i += 1) {
        const prefix = `${String(i + 1).padStart(5, ' ')}| `
        const line = `${prefix}${lines[i]}`
        const lineBytes = Buffer.byteLength(line, 'utf8') + (outLines.length > 0 ? 1 : 0)
        if (usedBytes + lineBytes <= budgetBytes) {
          outLines.push(line)
          usedBytes += lineBytes
          shownEnd = i + 1
          continue
        }
        if (outLines.length === 0) {
          // 首行本身就超过单次预算：保留行号并截断该行内容，避免返回空结果
          const prefixBytes = Buffer.byteLength(prefix, 'utf8')
          const contentBudget = Math.max(budgetBytes - prefixBytes, 0)
          const clipped = clipTextToBytes(lines[i], contentBudget, '…（本行过长已截断）')
          outLines.push(prefix + clipped)
          usedBytes += Buffer.byteLength(prefix + clipped, 'utf8')
          shownEnd = i + 1
          longLineClipped = true
        }
        break
      }
      const stoppedByBudget = shownEnd < requestedEnd
      const hasMore = shownEnd < lines.length
      let footer = ''
      if (stoppedByBudget) {
        footer = `\n…（结果超过单次约 ${READ_MAX_OUTPUT_TOKENS} tokens 上限，已截断：共 ${lines.length} 行，已显示 ${offset}–${shownEnd} 行；请用 offset=${shownEnd + 1} 继续读取，或先用 search_text 定位更精确的范围${longLineClipped ? '；有一行过长在本行内被截断' : ''}）`
      } else if (hasMore) {
        footer = `\n…（共 ${lines.length} 行，已显示 ${offset}–${shownEnd} 行；请用 offset=${shownEnd + 1} 继续读取）`
      }
      return ok(outLines.join('\n') + footer)
    }
  }
  return readFile
}

export function createSearchText(root: string): AgentTool {
  const searchText: AgentTool = {
    name: 'search_text',
    label: '搜索文本',
    description:
      '在工作区内按内容搜索（默认不区分大小写），返回 文件:行号:内容。先用它定位关键符号/文案，再用 read_file 的 offset/limit 只读附近片段。可用 include / path 缩小范围、max_results 限定条数；不支持正则。',
    parameters: Type.Object({
      query: Type.String({ description: '要搜索的文本（不支持正则）' }),
      path: Type.Optional(Type.String({ description: '限定范围：目录或单个文件，默认工作区根' })),
      include: Type.Optional(Type.String({ description: '只搜匹配的文件，如 *.ts（可选）' })),
      case_sensitive: Type.Optional(
        Type.Boolean({ description: '是否区分大小写，默认 false' })
      ),
      max_results: Type.Optional(Type.Number({ description: '最多返回条数，默认 30，上限 100；结果总长度另受约 8000 字符上限限制' }))
    }),
    execute: async (_id, params) => {
      const p = params as {
        query: string
        path?: string
        include?: string
        case_sensitive?: boolean
        max_results?: number
      }
      const needle = (p.query ?? '').trim()
      if (!needle) throw new Error('搜索内容不能为空')
      const abs = resolveInsideWorkspace(root, p.path && p.path.trim() ? p.path : '.')
      const limit = Math.min(Math.max(Math.trunc(p.max_results ?? SEARCH_DEFAULT_MAX_RESULTS), 1), 100)
      const include = (p.include ?? '').trim()
      const caseSensitive = p.case_sensitive === true
      const lower = needle.toLowerCase()
      const hits: string[] = []
      let scanned = 0
      // path 兼容单个文件（2026-12-28）：之前按目录遍历会导致扫描 0 个文件
      let files: string[]
      try {
        files = statSync(abs).isFile() ? [abs] : [...walkFiles(root, abs, 8)]
      } catch {
        files = [...walkFiles(root, abs, 8)]
      }
      for (const file of files) {
        if (hits.length >= limit) break
        if (include && !matchGlob(include, toRel(root, file))) continue
        scanned += 1
        if (scanned > 5000) break
        let stat
        try {
          stat = statSync(file)
        } catch {
          continue
        }
        if (stat.size > READ_LIMIT_BYTES) continue
        let buf
        try {
          buf = readFileSync(file)
        } catch {
          continue
        }
        if (isProbablyBinary(buf)) continue
        const lines = buf.toString('utf8').split(/\r?\n/)
        for (let i = 0; i < lines.length; i += 1) {
          const hit = caseSensitive
            ? lines[i].includes(needle)
            : lines[i].toLowerCase().includes(lower)
          if (!hit) continue
          hits.push(`${toRel(root, file)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
          if (hits.length >= limit) break
        }
      }
      const text = hits.length ? hits.join('\n') : `没有找到「${needle}」（扫描 ${scanned} 个文件）`
      if (text.length <= SEARCH_MAX_OUTPUT_CHARS) return ok(text)
      let cut = text.lastIndexOf('\n', SEARCH_MAX_OUTPUT_CHARS)
      if (cut <= 0) cut = SEARCH_MAX_OUTPUT_CHARS
      const shown = text.slice(0, cut)
      const shownHits = shown.split('\n').filter(Boolean).length
      return ok(
        `${shown}\n…（结果过长已截断：已显示前 ${shownHits} 条 / 共 ${hits.length} 条，上限约 ${SEARCH_MAX_OUTPUT_CHARS} 字符；请用 path / include 缩小范围或提高关键词精度）`
      )
    }
  }
  return searchText
}

export function createWriteFile(root: string): AgentTool {
  const writeFile: AgentTool = {
    name: 'write_file',
    executionMode: 'sequential',
    label: '写入文件',
    description:
      '新建或整体覆盖一个文本文件。相对路径按工作区解析，也支持工作区外绝对路径；是否需要确认由当前执行模式决定。',
    parameters: Type.Object({
      path: Type.String({ description: '相对工作区的路径，或工作区外绝对路径' }),
      content: Type.String({ description: '完整文件内容' })
    }),
    execute: async (_id, params) => {
      const p = params as { path: string; content: string }
      const target = resolveMutationTarget(root, p.path)
      const size = Buffer.byteLength(p.content ?? '', 'utf8')
      if (size > WRITE_LIMIT_BYTES) {
        throw new Error(`内容过大（${formatBytes(size)}），上限 ${formatBytes(WRITE_LIMIT_BYTES)}`)
      }
      const existed = existsSync(target.abs)
      atomicWrite(target.abs, p.content ?? '')
      return ok(
        `${existed ? '已覆盖' : '已创建'} ${displayOf(root, target.abs)}（${formatBytes(size)}）`
      )
    }
  }
  return writeFile
}

/**
 * 换行符无关的替换（2026-12-26）：Windows 仓库（core.autocrlf=true）工作区文件是 CRLF，
 * 模型给的 old_string/new_string 多为 LF——统一按 LF 匹配，写回时按原文件 EOL 还原。
 * 用函数形式替换，避免 new_string 里的 $& / $1 被当成替换模式。
 */
function applyEolAwareEdit(
  original: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): { count: number; next: string } {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const toLf = (text: string): string => text.replace(/\r\n/g, '\n')
  const haystack = toLf(original)
  const needle = toLf(oldString)
  const count = haystack.split(needle).length - 1
  if (count === 0 || (count > 1 && !replaceAll)) return { count, next: original }
  const replacement = toLf(newString)
  const replaced = replaceAll
    ? haystack.split(needle).join(replacement)
    : haystack.replace(needle, () => replacement)
  const next = eol === '\r\n' ? replaced.replace(/\n/g, '\r\n') : replaced
  return { count, next }
}

export function createEditFile(root: string): AgentTool {
  const editFile: AgentTool = {
    name: 'edit_file',
    executionMode: 'sequential',
    label: '修改文件',
    description:
      '把文件中的 old_string 精确替换成 new_string。old_string 必须在文件中唯一命中（除非 replace_all=true）。相对路径按工作区解析，也支持工作区外绝对路径。换行符差异（CRLF/LF）自动兼容。',
    parameters: Type.Object({
      path: Type.String({ description: '相对工作区的路径，或工作区外绝对路径' }),
      old_string: Type.String({ description: '要替换的原文本（需唯一命中）' }),
      new_string: Type.String({ description: '替换后的文本' }),
      replace_all: Type.Optional(Type.Boolean({ description: '是否替换全部命中，默认 false' }))
    }),
    execute: async (_id, params) => {
      const p = params as {
        path: string
        old_string: string
        new_string: string
        replace_all?: boolean
      }
      const target = resolveMutationTarget(root, p.path)
      const abs = target.abs
      if (!existsSync(abs)) throw new Error('文件不存在：' + displayOf(root, abs))
      if (!p.old_string) throw new Error('old_string 不能为空')
      const original = readFileSync(abs, 'utf8')
      const { count, next } = applyEolAwareEdit(
        original,
        p.old_string,
        p.new_string,
        Boolean(p.replace_all)
      )
      if (count === 0) throw new Error('文件里没有找到 old_string，请先读取确认原文')
      if (count > 1 && !p.replace_all) {
        throw new Error(`old_string 命中了 ${count} 处，不唯一；请提供更长的上下文或设置 replace_all=true`)
      }
      const size = Buffer.byteLength(next, 'utf8')
      if (size > WRITE_LIMIT_BYTES) {
        throw new Error(`修改后文件过大（${formatBytes(size)}），上限 ${formatBytes(WRITE_LIMIT_BYTES)}`)
      }
      atomicWrite(abs, next)
      return ok(`已修改 ${displayOf(root, abs)}（替换 ${p.replace_all ? count : 1} 处）`)
    }
  }
  return editFile
}

/** 展示路径：工作区内用相对路径，工作区外用绝对路径 */
function displayOf(root: string, abs: string): string {
  return isInsideRoot(root, abs) ? toRel(root, abs) : abs
}
