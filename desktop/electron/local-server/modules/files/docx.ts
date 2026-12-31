/**
 * DOCX 文本与表格提取（对齐 Python 端 modules/files/docx_reader.py）。
 *
 * - 按文档顺序遍历段落与表格，输出纯文本 + Markdown/TSV 表格；
 * - 表格合并（gridSpan / vMerge）只保留左上角值、标记「含合并单元格」；
 * - 普通表格（≤40 行且 ≤8 列）用 Markdown 管道表，否则降级 TSV；
 * - 安全边界：限制条目数 / 解压后总大小 / document.xml 大小 / 加密条目。
 */
import { ZipArchive, ZipEncryptedError, ZipFormatError } from './zip'
import { attr, childNodes, childrenOf, firstChild, parseXml, tagOf, type XmlNode } from './xml'

export const MD_MAX_ROWS = 40
export const MD_MAX_COLS = 8

const MAX_ZIP_ENTRIES = 5_000
const MAX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024
const MAX_DOCUMENT_XML_BYTES = 30 * 1024 * 1024

export class DocxExtractError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface ExtractDocxOptions {
  maxChars: number
}

function textOfNode(node: XmlNode): string {
  let out = ''
  for (const child of childrenOf(node)) {
    const value = child['#text']
    if (typeof value === 'string') out += value
  }
  return out
}

function paragraphText(pNode: XmlNode): string {
  const parts: string[] = []
  const visit = (nodes: XmlNode[]): void => {
    for (const node of nodes) {
      const tag = tagOf(node)
      if (!tag) continue
      if (tag === 't') {
        parts.push(textOfNode(node))
        continue
      }
      visit(childrenOf(node))
    }
  }
  visit(childrenOf(pNode))
  return parts.join('')
}

function headingPrefix(pNode: XmlNode): string {
  const pPr = firstChild(pNode, 'pPr')
  const pStyle = pPr ? firstChild(pPr, 'pStyle') : undefined
  const style = (attr(pStyle, 'val') ?? '').trim().toLowerCase()
  const match = /^(?:heading|标题)\s*(\d+)$/.exec(style)
  if (match) {
    const level = Math.min(6, Math.max(1, Number.parseInt(match[1], 10)))
    return `${'#'.repeat(level)} `
  }
  if (style === 'title') return '# '
  return ''
}

function mdCell(text: string): string {
  return text
    .replace(/\r\n|\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>')
    .trim()
}

function tsvCell(text: string): string {
  return text
    .replace(/\r\n|\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\n/g, ' / ')
    .trim()
}

function cellText(tc: XmlNode): string {
  const lines: string[] = []
  const nestedLines: string[] = []
  for (const child of childrenOf(tc)) {
    const tag = tagOf(child)
    if (tag === 'p') {
      const text = paragraphText(child)
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (line) lines.push(line)
      }
    } else if (tag === 'tbl') {
      const { rows } = tableMatrix(child)
      for (const row of rows) {
        const line = row
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(' / ')
        if (line) nestedLines.push(line)
      }
    }
  }
  let text = lines.join('\n')
  if (nestedLines.length > 0) {
    const prefix = text ? `${text}\n[子表] ` : '[子表] '
    text = prefix + nestedLines.join('；')
  }
  return text
}

interface TableMatrix {
  rows: string[][]
  merged: boolean
}

/** 表格 → 二维文本矩阵；合并单元格只保留一次值，其余位置留空（对应 Python _table_matrix）。 */
function tableMatrix(tblNode: XmlNode): TableMatrix {
  const rows: string[][] = []
  let merged = false
  let maxCols = 0
  for (const tr of childNodes(tblNode, 'tr')) {
    const cells: string[] = []
    for (const tc of childNodes(tr, 'tc')) {
      const tcPr = firstChild(tc, 'tcPr')
      const gridSpan = tcPr ? firstChild(tcPr, 'gridSpan') : undefined
      const span = Math.max(1, Number.parseInt(attr(gridSpan, 'val') ?? '1', 10) || 1)
      const vMerge = tcPr ? firstChild(tcPr, 'vMerge') : undefined
      const vMergeVal = vMerge ? (attr(vMerge, 'val') ?? 'continue') : undefined
      let text = ''
      if (vMerge && vMergeVal !== 'restart') {
        // 纵向合并的延续格：值只出现在起始格
        text = ''
        merged = true
      } else {
        text = cellText(tc)
        if (vMerge && vMergeVal === 'restart') merged = true
      }
      if (span > 1) merged = true
      cells.push(text)
      for (let i = 1; i < span; i += 1) cells.push('')
    }
    maxCols = Math.max(maxCols, cells.length)
    rows.push(cells)
  }
  for (const row of rows) {
    while (row.length < maxCols) row.push('')
  }
  return { rows, merged }
}

function serializeTable(rows: string[][], merged: boolean, index: number): string {
  if (rows.length === 0) return ''
  const cols = rows.reduce((max, row) => Math.max(max, row.length), 0)
  if (cols === 0) return ''
  for (const row of rows) {
    while (row.length < cols) row.push('')
  }
  let caption = `表 ${index}（${rows.length} 行 × ${cols} 列）`
  if (merged) caption += '（含合并单元格）'
  caption += '：'

  if (rows.length > MD_MAX_ROWS || cols > MD_MAX_COLS) {
    const body = rows.map((row) => row.map(tsvCell).join('\t')).join('\n')
    return `${caption}\n${body}`
  }
  const header = `| ${Array.from({ length: cols }, (_item, col) => `列${col + 1}`).join(' | ')} |`
  const separator = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`).join('\n')
  return [caption, header, separator, body].join('\n')
}

function checkZipSafety(archive: ZipArchive, name: string): void {
  if (archive.entries.length > MAX_ZIP_ENTRIES) {
    throw new DocxExtractError('DOCX_TOO_COMPLEX', `「${name}」内部文件过多，无法安全解析～`)
  }
  let total = 0
  for (const entry of archive.entries) {
    if (entry.flags & 0x1) {
      throw new DocxExtractError('DOCX_ENCRYPTED', `「${name}」是加密文档，暂不支持～`)
    }
    total += entry.uncompressedSize
    if (total > MAX_UNCOMPRESSED_BYTES) {
      throw new DocxExtractError('DOCX_TOO_LARGE', `「${name}」解压后过大，超过 80MB 的安全上限～`)
    }
  }
  const documentXml = archive.get('word/document.xml')
  if (documentXml && documentXml.uncompressedSize > MAX_DOCUMENT_XML_BYTES) {
    throw new DocxExtractError('DOCX_TOO_LARGE', `「${name}」正文过大，无法解析～`)
  }
}

/**
 * 是 DOCX 就提取文本并返回；不是 DOCX 返回 null（交给文本/二进制路径）。
 * 超过 maxChars 立即抛 FILE_TOO_LONG。
 */
export function extractDocxIfPresent(
  data: Buffer,
  name: string,
  options: ExtractDocxOptions
): string | null {
  const suffixDocx = /\.(docx|docm)$/i.test(name)

  let archive: ZipArchive
  try {
    archive = new ZipArchive(data)
  } catch (err) {
    if (err instanceof ZipEncryptedError) {
      throw new DocxExtractError('DOCX_ENCRYPTED', `「${name}」是加密文档，暂不支持～`)
    }
    if (err instanceof ZipFormatError) {
      if (suffixDocx) {
        throw new DocxExtractError('DOCX_INVALID', `「${name}」不是有效的 .docx 文件～`)
      }
      return null
    }
    if (suffixDocx) {
      throw new DocxExtractError('DOCX_INVALID', `「${name}」不是有效的 .docx 文件～`)
    }
    return null
  }
  if (!archive.has('word/document.xml')) {
    if (suffixDocx) {
      throw new DocxExtractError('DOCX_INVALID', `「${name}」不是有效的 .docx 文件（缺少正文）～`)
    }
    return null
  }
  checkZipSafety(archive, name)

  let parsed: XmlNode[]
  try {
    parsed = parseXml(archive.read('word/document.xml').toString('utf-8'))
  } catch (err) {
    if (err instanceof DocxExtractError) throw err
    throw new DocxExtractError(
      'DOCX_INVALID',
      `「${name}」解析失败，可能文件已损坏或不是 Word 文档～`
    )
  }
  const documentNode = parsed.find((node) => tagOf(node) === 'document')
  const bodyNode = documentNode ? firstChild(documentNode, 'body') : undefined
  if (!bodyNode) {
    throw new DocxExtractError(
      'DOCX_INVALID',
      `「${name}」解析失败，可能文件已损坏或不是 Word 文档～`
    )
  }

  const blocks: string[] = []
  let used = 0
  const push = (block: string): void => {
    const text = block.trim()
    if (!text) return
    used += text.length + 2
    if (used > options.maxChars) {
      throw new DocxExtractError('FILE_TOO_LONG', '文档提取出的文字超过本轮字数上限')
    }
    blocks.push(text)
  }

  let tableIndex = 0
  for (const child of childrenOf(bodyNode)) {
    const tag = tagOf(child)
    if (tag === 'p') {
      const text = paragraphText(child).trim()
      if (text) push(headingPrefix(child) + text)
    } else if (tag === 'tbl') {
      tableIndex += 1
      const { rows, merged } = tableMatrix(child)
      push(serializeTable(rows, merged, tableIndex))
    }
  }

  const result = blocks.join('\n\n').trim()
  if (!result) {
    throw new DocxExtractError(
      'DOCX_NO_TEXT',
      `「${name}」里没有可提取的文字（图片版/扫描件暂不支持）～`
    )
  }
  return result
}

/** 测试/内部使用：把 XML 直接按 docx 规则解析成文本（不走 zip 安全检查）。 */
export function extractDocxFromXml(xml: string, maxChars: number): string {
  const parsed = parseXml(xml)
  const documentNode = parsed.find((node) => tagOf(node) === 'document')
  const bodyNode = documentNode ? firstChild(documentNode, 'body') : undefined
  if (!bodyNode) return ''
  const blocks: string[] = []
  let used = 0
  const push = (block: string): void => {
    const text = block.trim()
    if (!text) return
    used += text.length + 2
    if (used > maxChars) throw new DocxExtractError('FILE_TOO_LONG', '文档提取出的文字超过本轮字数上限')
    blocks.push(text)
  }
  let tableIndex = 0
  for (const child of childrenOf(bodyNode)) {
    const tag = tagOf(child)
    if (tag === 'p') {
      const text = paragraphText(child).trim()
      if (text) push(headingPrefix(child) + text)
    } else if (tag === 'tbl') {
      tableIndex += 1
      const { rows, merged } = tableMatrix(child)
      push(serializeTable(rows, merged, tableIndex))
    }
  }
  return blocks.join('\n\n').trim()
}

