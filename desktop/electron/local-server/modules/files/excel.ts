/**
 * Excel 工作簿提取（对齐 Python 端 modules/files/excel_reader.py）。
 *
 * - 只支持 .xlsx / .xlsm（老式 .xls 在 reader 里拦截提示另存）；
 * - 每个可见工作表一块；隐藏/veryHidden 跳过并提示数量；
 * - 普通区域整张 TSV；有正式 Excel 表格（ListObject）时按表格拆块；
 * - 合并且值留左上角并附清单（≤20 条）；公式无缓存值输出公式原文（标注未计算）；
 * - 值用 SheetJS 读取；表格/合并元数据从 OOXML XML 解析（同 Python）。
 */
import XLSX from 'xlsx'
import { posix } from 'node:path'
import { ZipArchive, ZipEncryptedError, ZipFormatError } from './zip'
import { attr, parseXml, walkElements, type XmlNode } from './xml'

const MAX_ZIP_ENTRIES = 10_000
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024
const MAX_WORKBOOK_XML_BYTES = 20 * 1024 * 1024
const MAX_SHEET_XML_BYTES = 30 * 1024 * 1024
export const MAX_CELLS_PER_SHEET = 100_000
const MAX_MERGE_NOTES = 20
const MAX_OTHER_CELLS = 100
const MAX_INLINE_VALUE_CHARS = 200

export class ExcelExtractError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface ExtractExcelOptions {
  maxChars: number
  /** 测试可覆盖单表单元格上限（缺省 MAX_CELLS_PER_SHEET） */
  maxCellsPerSheet?: number
}

interface TableMeta {
  name: string
  ref: string
}

interface SheetMeta {
  name: string
  path: string
  state: string
  merges: string[]
  tables: TableMeta[]
}

type Bounds = { c1: number; r1: number; c2: number; r2: number }

function parseRange(ref: string): Bounds | null {
  try {
    const range = XLSX.utils.decode_range(ref.replace(/\$/g, '').trim())
    return {
      c1: range.s.c + 1,
      r1: range.s.r + 1,
      c2: range.e.c + 1,
      r2: range.e.r + 1
    }
  } catch {
    return null
  }
}

function resolvePath(base: string, target: string): string {
  const normalized = target.replace(/\\/g, '/').trim()
  if (normalized.startsWith('/')) return normalized.replace(/^\/+/, '')
  return posix.normalize(posix.join(base, normalized))
}

function parseRelationships(
  archive: ZipArchive,
  path: string
): Array<{ id: string; type: string; target: string }> {
  if (!archive.has(path)) return []
  try {
    const root = parseXml(archive.read(path).toString('utf-8'))
    const result: Array<{ id: string; type: string; target: string }> = []
    walkElements(root, (node, tag) => {
      if (tag !== 'Relationship') return
      result.push({
        id: attr(node, 'Id') ?? '',
        type: attr(node, 'Type') ?? '',
        target: attr(node, 'Target') ?? ''
      })
    })
    return result
  } catch {
    return []
  }
}

function parseMerges(archive: ZipArchive, sheetPath: string): string[] {
  if (!archive.has(sheetPath)) return []
  try {
    const root = parseXml(archive.read(sheetPath).toString('utf-8'))
    const refs: string[] = []
    walkElements(root, (node, tag) => {
      if (tag !== 'mergeCell') return
      const ref = attr(node, 'ref')
      if (ref) refs.push(ref)
    })
    return refs
  } catch {
    return []
  }
}

function parseTables(archive: ZipArchive, sheetPath: string): TableMeta[] {
  if (!sheetPath) return []
  const directory = posix.dirname(sheetPath)
  const filename = posix.basename(sheetPath)
  const relsPath = posix.join(directory, '_rels', `${filename}.rels`)
  const tables: TableMeta[] = []
  for (const rel of parseRelationships(archive, relsPath)) {
    if (!rel.type.endsWith('/table') || !rel.target) continue
    const tablePath = resolvePath(directory, rel.target)
    if (!archive.has(tablePath)) continue
    try {
      const root = parseXml(archive.read(tablePath).toString('utf-8'))
      let ref = ''
      let displayName = ''
      let name = ''
      walkElements(root, (node, tag) => {
        if (tag !== 'table' || ref) return
        ref = (attr(node, 'ref') ?? '').trim()
        displayName = (attr(node, 'displayName') ?? '').trim()
        name = (attr(node, 'name') ?? '').trim()
      })
      if (!ref) continue
      tables.push({ name: displayName || name || '表格', ref })
    } catch {
      continue
    }
  }
  tables.sort((a, b) => {
    const ba = parseRange(a.ref)
    const bb = parseRange(b.ref)
    const ka = ba ? [ba.r1, ba.c1] : [1e9, 1e9]
    const kb = bb ? [bb.r1, bb.c1] : [1e9, 1e9]
    return ka[0] - kb[0] || ka[1] - kb[1]
  })
  return tables
}

function checkZipSafety(archive: ZipArchive, name: string): void {
  if (archive.entries.length > MAX_ZIP_ENTRIES) {
    throw new ExcelExtractError('XLSX_TOO_COMPLEX', `「${name}」内部文件过多，无法安全解析～`)
  }
  let total = 0
  for (const entry of archive.entries) {
    if (entry.flags & 0x1) {
      throw new ExcelExtractError('XLSX_ENCRYPTED', `「${name}」是加密表格，暂不支持～`)
    }
    total += entry.uncompressedSize
    if (total > MAX_UNCOMPRESSED_BYTES) {
      throw new ExcelExtractError('XLSX_TOO_LARGE', `「${name}」解压后过大，超过 100MB 的安全上限～`)
    }
    if (
      entry.name.startsWith('xl/worksheets/') &&
      entry.name.endsWith('.xml') &&
      entry.uncompressedSize > MAX_SHEET_XML_BYTES
    ) {
      throw new ExcelExtractError('XLSX_TOO_LARGE', `「${name}」单个工作表过大，超过 30MB 的安全上限～`)
    }
  }
  const workbookXml = archive.get('xl/workbook.xml')
  if (workbookXml && workbookXml.uncompressedSize > MAX_WORKBOOK_XML_BYTES) {
    throw new ExcelExtractError('XLSX_TOO_LARGE', `「${name}」工作簿结构过大，无法解析～`)
  }
}

function parseWorkbookMeta(archive: ZipArchive, name: string): SheetMeta[] {
  let workbookRoot: XmlNode[]
  try {
    workbookRoot = parseXml(archive.read('xl/workbook.xml').toString('utf-8'))
  } catch {
    throw new ExcelExtractError('XLSX_INVALID', `「${name}」工作簿结构损坏～`)
  }
  const relMap = new Map<string, string>()
  for (const rel of parseRelationships(archive, 'xl/_rels/workbook.xml.rels')) {
    relMap.set(rel.id, rel.target)
  }
  const sheets: SheetMeta[] = []
  walkElements(workbookRoot, (node, tag) => {
    if (tag !== 'sheet') return
    const sheetName = (attr(node, 'name') ?? '').trim()
    if (!sheetName) return
    const state = attr(node, 'state') || 'visible'
    const relId = attr(node, 'id') ?? ''
    const target = relMap.get(relId) ?? ''
    const path = target ? resolvePath('xl', target) : ''
    sheets.push({
      name: sheetName,
      path,
      state,
      merges: path ? parseMerges(archive, path) : [],
      tables: path ? parseTables(archive, path) : []
    })
  })
  return sheets
}

// ---------------------------------------------------------------- 值格式化

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatNumber(value: number, numberFormat: string, date1904: boolean): string {
  if (numberFormat && XLSX.SSF.is_date(numberFormat)) {
    try {
      const parsed = XLSX.SSF.parse_date_code(value, { date1904 } as never) as {
        y?: number
        m?: number
        d?: number
        H?: number
        M?: number
        S?: number
      } | null
      if (parsed && parsed.y != null && parsed.m != null && parsed.d != null) {
        const hour = parsed.H ?? 0
        const minute = parsed.M ?? 0
        const second = Math.round(parsed.S ?? 0)
        if (hour === 0 && minute === 0 && second === 0) {
          return `${parsed.y}-${pad2(parsed.m)}-${pad2(parsed.d)}`
        }
        return `${parsed.y}-${pad2(parsed.m)}-${pad2(parsed.d)} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`
      }
    } catch {
      /* 解析失败按普通数字处理 */
    }
  }
  if (numberFormat.includes('%')) {
    const percent = value * 100
    return `${percent.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}%`
  }
  if (Number.isInteger(value)) return String(value)
  return String(Number(value.toPrecision(10)))
}

function formatValue(value: unknown, numberFormat: string, date1904: boolean): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (value instanceof Date) {
    // 兜底（cellDates 默认关闭时一般走不到）：按本地墙钟输出
    const y = value.getFullYear()
    const m = value.getMonth() + 1
    const d = value.getDate()
    const H = value.getHours()
    const M = value.getMinutes()
    const S = value.getSeconds()
    if (H === 0 && M === 0 && S === 0) return `${y}-${pad2(m)}-${pad2(d)}`
    return `${y}-${pad2(m)}-${pad2(d)} ${pad2(H)}:${pad2(M)}:${pad2(S)}`
  }
  if (typeof value === 'number') return formatNumber(value, numberFormat, date1904)
  return String(value).trim()
}

function oneLine(text: string, limit?: number): string {
  const normalized = String(text)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\t/g, ' ')
    .trim()
  if (limit !== undefined && normalized.length > limit) {
    return normalized.slice(0, Math.max(0, limit - 1)) + '…'
  }
  return normalized
}

function tsvCell(text: string): string {
  return String(text)
    .replace(/\r\n|\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/\n/g, ' / ')
    .trim()
}

function serializeTsv(rows: string[][]): string {
  return rows.map((row) => row.map(tsvCell).join('\t')).join('\n')
}

function trimTrailing(rows: string[][]): string[][] {
  const copy = rows.map((row) => row.slice())
  const isEmptyRow = (row: string[]): boolean => row.every((cell) => !cell)
  while (copy.length > 0 && isEmptyRow(copy[copy.length - 1])) copy.pop()
  if (copy.length === 0) return []
  let width = 0
  for (const row of copy) {
    for (let index = 0; index < row.length; index += 1) {
      if (row[index]) width = Math.max(width, index + 1)
    }
  }
  if (width === 0) return []
  return copy.map((row) => {
    const out = row.slice(0, width)
    while (out.length < width) out.push('')
    return out
  })
}

function displaySize(matrix: string[][]): [number, number] {
  const trimmed = trimTrailing(matrix)
  if (trimmed.length === 0) return [0, 0]
  return [trimmed.length, trimmed[0].length]
}

function trimmedTsv(matrix: string[][], trimLeading: boolean): string {
  const rows = matrix.map((row) => row.slice())
  const isEmptyRow = (row: string[]): boolean => row.every((cell) => !cell)
  while (rows.length > 0 && isEmptyRow(rows[rows.length - 1])) rows.pop()
  if (trimLeading) {
    while (rows.length > 0 && isEmptyRow(rows[0])) rows.shift()
  }
  if (rows.length === 0) return ''
  let width = 0
  for (const row of rows) {
    for (let index = 0; index < row.length; index += 1) {
      if (row[index]) width = Math.max(width, index + 1)
    }
  }
  if (width === 0) return ''
  return serializeTsv(
    rows.map((row) => {
      const out = row.slice(0, width)
      while (out.length < width) out.push('')
      return out
    })
  )
}

// ---------------------------------------------------------------- 合并 / 表格 / 其他区域

function applyMerges(
  matrix: string[][],
  merges: readonly string[],
  minRow: number,
  minCol: number
): { notes: string[]; hasMerge: boolean } {
  const rows = matrix.length
  const cols = matrix.reduce((max, row) => Math.max(max, row.length), 0)
  const notes: string[] = []
  let hasMerge = false
  const entries: Array<{ bounds: Bounds; ref: string }> = []
  for (const ref of merges) {
    const bounds = parseRange(ref)
    if (bounds) entries.push({ bounds, ref })
  }
  entries.sort((a, b) => a.bounds.r1 - b.bounds.r1 || a.bounds.c1 - b.bounds.c1)
  for (const { bounds, ref } of entries) {
    let { c1, r1, c2, r2 } = bounds
    r1 = Math.max(r1 - minRow, 0)
    c1 = Math.max(c1 - minCol, 0)
    r2 = Math.min(r2 - minRow, rows - 1)
    c2 = Math.min(c2 - minCol, cols - 1)
    if (r1 > r2 || c1 > c2) continue
    const anchor = c1 < matrix[r1].length ? matrix[r1][c1] : ''
    for (let rowIndex = r1; rowIndex <= r2; rowIndex += 1) {
      for (let colIndex = c1; colIndex <= c2; colIndex += 1) {
        if (rowIndex === r1 && colIndex === c1) continue
        if (colIndex < matrix[rowIndex].length) matrix[rowIndex][colIndex] = ''
      }
    }
    hasMerge = true
    if (notes.length < MAX_MERGE_NOTES) {
      const label = ref.replace(/\$/g, '')
      notes.push(anchor ? `${label}=${anchor}` : label)
    }
  }
  return { notes, hasMerge }
}

function rangeIntersectsAny(merges: readonly string[], target: Bounds): boolean {
  for (const ref of merges) {
    const bounds = parseRange(ref)
    if (!bounds) continue
    if (
      bounds.c1 <= target.c2 &&
      bounds.c2 >= target.c1 &&
      bounds.r1 <= target.r2 &&
      bounds.r2 >= target.r1
    ) {
      return true
    }
  }
  return false
}

function tableBlocksAndOtherCells(
  matrix: string[][],
  tables: readonly TableMeta[],
  minRow: number,
  minCol: number,
  merges: readonly string[]
): { blocks: string[]; other: string } {
  const rows = matrix.length
  const cols = matrix.reduce((max, row) => Math.max(max, row.length), 0)
  const mask: boolean[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, () => false))
  const blocks: string[] = []

  for (const table of tables) {
    const bounds = parseRange(table.ref)
    if (!bounds) continue
    const { c1, r1, c2, r2 } = bounds
    const rr1 = Math.max(r1 - minRow, 0)
    const rr2 = Math.min(r2 - minRow, rows - 1)
    const cc1 = Math.max(c1 - minCol, 0)
    const cc2 = Math.min(c2 - minCol, cols - 1)
    if (rr1 > rr2 || cc1 > cc2) continue
    const sliceRows = matrix.slice(rr1, rr2 + 1).map((row) => row.slice(cc1, cc2 + 1))
    const trimmed = trimTrailing(sliceRows)
    if (trimmed.length === 0 || !trimmed.some((row) => row.some((cell) => cell))) continue
    for (let rowIndex = rr1; rowIndex <= rr2; rowIndex += 1) {
      for (let colIndex = cc1; colIndex <= cc2; colIndex += 1) {
        mask[rowIndex][colIndex] = true
      }
    }
    const tableMerge = rangeIntersectsAny(merges, bounds)
    const suffix = tableMerge ? '（含合并单元格）' : ''
    const tsv = serializeTsv(trimmed)
    const caption = `表格：${oneLine(table.name)}（${table.ref}，${trimmed.length} 行 × ${trimmed[0].length} 列）${suffix}`
    blocks.push(`${caption}\n${tsv}`)
  }

  const otherLines: string[] = []
  let otherCount = 0
  for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
    for (let colIndex = 0; colIndex < cols; colIndex += 1) {
      const value = matrix[rowIndex][colIndex]
      if (!value || mask[rowIndex][colIndex]) continue
      otherCount += 1
      if (otherLines.length >= MAX_OTHER_CELLS) continue
      const address = `${XLSX.utils.encode_col(minCol + colIndex - 1)}${minRow + rowIndex}`
      otherLines.push(`${address}=${oneLine(value, MAX_INLINE_VALUE_CHARS)}`)
    }
  }
  if (otherLines.length === 0) return { blocks, other: '' }
  let shown = otherLines.join('；')
  if (otherCount > otherLines.length) shown += `；等 ${otherCount - otherLines.length} 个`
  return { blocks, other: `其他单元格：${shown}` }
}

// ---------------------------------------------------------------- 工作表

function readMatrix(
  ws: XLSX.WorkSheet,
  bounds: Bounds,
  sheetName: string,
  date1904: boolean,
  maxCells: number
): { matrix: string[][]; formulaMissing: number } {
  const minCol = bounds.c1
  const minRow = bounds.r1
  const maxCol = bounds.c2
  const maxRow = bounds.r2
  const rowCount = maxRow - minRow + 1
  const colCount = maxCol - minCol + 1
  if (rowCount * colCount > maxCells) {
    throw new ExcelExtractError(
      'XLSX_TOO_LARGE',
      `工作表「${sheetName}」范围过大（约 ${(rowCount * colCount).toLocaleString('en-US')} 个单元格），请缩小数据范围再发～`
    )
  }
  const matrix: string[][] = []
  let formulaMissing = 0
  for (let r = minRow; r <= maxRow; r += 1) {
    const row: string[] = []
    for (let c = minCol; c <= maxCol; c += 1) {
      const address = XLSX.utils.encode_cell({ r: r - 1, c: c - 1 })
      const cell = ws[address] as XLSX.CellObject | undefined
      const value = cell ? (cell as { v?: unknown }).v : undefined
      const formula = cell ? (cell as { f?: unknown }).f : undefined
      const numberFormat = cell && typeof cell.z === 'string' ? cell.z : ''
      // sheetStubs:true 时空单元格 / 无缓存值的公式单元格是 stub（t='z'，v 可能为 0，不可信）
      const isStub = cell ? (cell as { t?: string }).t === 'z' : false
      const hasFormula = typeof formula === 'string' && formula.length > 0
      if ((isStub || value === undefined || value === null) && hasFormula) {
        const formulaText = formula.startsWith('=') ? formula : `=${formula}`
        row.push(`${oneLine(formulaText, 500)}（未计算，无缓存结果）`)
        formulaMissing += 1
      } else if (isStub) {
        row.push('')
      } else {
        row.push(formatValue(value, numberFormat, date1904))
      }
    }
    matrix.push(row)
  }
  return { matrix, formulaMissing }
}

function extractSheet(
  ws: XLSX.WorkSheet,
  meta: SheetMeta,
  date1904: boolean,
  maxCells: number
): string {
  const ref = ws['!ref']
  if (!ref) return ''
  const bounds = parseRange(ref)
  if (!bounds) return ''
  const minCol = bounds.c1
  const minRow = bounds.r1
  const maxCol = bounds.c2
  const maxRow = bounds.r2
  const rowCount = maxRow - minRow + 1
  const colCount = maxCol - minCol + 1
  if (rowCount * colCount > maxCells) {
    throw new ExcelExtractError(
      'XLSX_TOO_LARGE',
      `工作表「${meta.name}」范围过大（约 ${(rowCount * colCount).toLocaleString('en-US')} 个单元格），请缩小数据范围再发～`
    )
  }

  const { matrix, formulaMissing } = readMatrix(ws, bounds, meta.name, date1904, maxCells)
  if (matrix.length === 0) return ''

  const { notes: mergeNotes, hasMerge } = applyMerges(matrix, meta.merges, minRow, minCol)
  const { blocks: tableBlocks, other: otherCells } = tableBlocksAndOtherCells(
    matrix,
    meta.tables,
    minRow,
    minCol,
    meta.merges
  )

  const [displayRows, displayCols] = displaySize(matrix)
  const headerLines = [
    `工作表：${oneLine(meta.name)}（${displayRows} 行 × ${displayCols} 列）${hasMerge ? '（含合并单元格）' : ''}`
  ]
  if (tableBlocks.length > 0) headerLines.push('以下按 Excel 表格拆分：')
  if (mergeNotes.length > 0) {
    headerLines.push(`合并单元格：${mergeNotes.map((note) => oneLine(note, MAX_INLINE_VALUE_CHARS)).join('；')}`)
  }
  if (formulaMissing) {
    headerLines.push(
      `注：${formulaMissing} 个公式单元格没有缓存结果，已发送公式原文（标注“未计算”）。`
    )
  }
  const header = headerLines.filter(Boolean).join('\n')

  const parts: string[] = [header]
  if (tableBlocks.length > 0) {
    parts.push(...tableBlocks)
    if (otherCells) parts.push(otherCells)
  } else {
    const grid = trimmedTsv(matrix, true)
    if (!grid) return ''
    parts.push(grid)
  }
  return parts.filter(Boolean).join('\n\n')
}

/**
 * 是 Excel 就提取文本并返回；不是 Excel 返回 null。
 * 超过 maxChars 立即抛 FILE_TOO_LONG。
 */
export function extractExcelIfPresent(
  data: Buffer,
  name: string,
  options: ExtractExcelOptions
): string | null {
  const suffixExcel = /\.(xlsx|xlsm)$/i.test(name)

  let archive: ZipArchive
  try {
    archive = new ZipArchive(data)
  } catch (err) {
    if (err instanceof ZipEncryptedError) {
      throw new ExcelExtractError('XLSX_ENCRYPTED', `「${name}」是加密表格，暂不支持～`)
    }
    if (err instanceof ZipFormatError) {
      if (suffixExcel) {
        throw new ExcelExtractError('XLSX_INVALID', `「${name}」不是有效的 .xlsx 文件～`)
      }
      return null
    }
    if (suffixExcel) {
      throw new ExcelExtractError('XLSX_INVALID', `「${name}」不是有效的 .xlsx 文件～`)
    }
    return null
  }
  if (!archive.has('xl/workbook.xml')) {
    if (suffixExcel) {
      throw new ExcelExtractError('XLSX_INVALID', `「${name}」不是有效的 .xlsx 文件（缺少工作簿）～`)
    }
    return null
  }
  checkZipSafety(archive, name)
  let sheets = parseWorkbookMeta(archive, name)

  let workbook: XLSX.WorkBook
  try {
    workbook = XLSX.read(data, {
      type: 'buffer',
      cellNF: true,
      cellFormula: true,
      cellDates: false,
      sheetStubs: true
    })
  } catch {
    throw new ExcelExtractError(
      'XLSX_INVALID',
      `「${name}」解析失败，可能文件已损坏或不是 Excel 表格～`
    )
  }
  const sheetNames = workbook.SheetNames ?? []
  if (sheets.length === 0) {
    sheets = sheetNames.map((sheetName) => ({
      name: sheetName,
      path: '',
      state: 'visible',
      merges: [],
      tables: []
    }))
  }
  const date1904 = Boolean(
    (workbook.Workbook as { WBProps?: { date1904?: boolean } } | undefined)?.WBProps?.date1904
  )

  const blocks: string[] = []
  let used = 0
  let hiddenCount = 0
  let hasSheetContent = false
  for (const meta of sheets) {
    if (meta.state !== 'visible') {
      hiddenCount += 1
      continue
    }
    if (!sheetNames.includes(meta.name)) continue
    const ws = workbook.Sheets[meta.name]
    if (!ws) continue
    const block = extractSheet(ws, meta, date1904, options.maxCellsPerSheet ?? MAX_CELLS_PER_SHEET)
    if (!block) continue
    hasSheetContent = true
    used += block.length + 2
    if (used > options.maxChars) {
      throw new ExcelExtractError('FILE_TOO_LONG', 'Excel 提取出的文字超过本轮字数上限')
    }
    blocks.push(block)
  }
  if (!hasSheetContent) {
    throw new ExcelExtractError('XLSX_NO_DATA', `「${name}」里没有可提取的单元格数据～`)
  }
  if (hiddenCount > 0) {
    const note = `（已跳过 ${hiddenCount} 个隐藏工作表）`
    used += note.length + 2
    if (used > options.maxChars) {
      throw new ExcelExtractError('FILE_TOO_LONG', 'Excel 提取出的文字超过本轮字数上限')
    }
    blocks.unshift(note)
  }
  const text = blocks.join('\n\n').trim()
  if (!text) {
    throw new ExcelExtractError('XLSX_NO_DATA', `「${name}」里没有可提取的单元格数据～`)
  }
  return text
}

