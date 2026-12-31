/**
 * PDF 文本提取（对齐 Python 端 modules/files/pdf_reader.py）。
 *
 * - 按文件头 %PDF- 识别（不信任扩展名）；
 * - 每页前加「— 第 N 页 —」；扫描件/无文字层明确拒绝；
 * - 加密 PDF 先试空密码，仍失败提示取消密码；
 * - 页数默认上限 500（给了 pages 范围时不生效）；逐页累计字数超限立即报错；
 * - 提取用 pdfjs-dist（legacy build，Node 环境动态 import）。
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export const MAX_PAGES = 500
const HEADER_WINDOW = 1024

export class PdfExtractError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface ExtractPdfOptions {
  maxChars: number
  pages?: string | null
  /** 测试可覆盖页数上限（缺省 MAX_PAGES） */
  maxPages?: number
}

interface PdfDocumentLike {
  numPages: number
  getPage(pageNumber: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }> }>
  destroy?(): Promise<void> | void
}

interface PdfJsModule {
  getDocument(source: Record<string, unknown>): { promise: Promise<PdfDocumentLike> }
}

let pdfjsModule: PdfJsModule | null = null

async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsModule) {
    // 变量形式的模块名：避免打包器把 ESM-only 的 pdfjs-dist 打进 CJS bundle（保留运行时 import()）
    const moduleName = 'pdfjs-dist/legacy/build/pdf.mjs'
    pdfjsModule = (await import(moduleName)) as PdfJsModule
  }
  return pdfjsModule
}

function assetDir(): string {
  try {
    const base = typeof __dirname === 'string' ? __dirname : process.cwd()
    const req = createRequire(join(base, 'noop.js'))
    return dirname(req.resolve('pdfjs-dist/package.json'))
  } catch {
    return ''
  }
}

function looksLikePdf(data: Buffer): boolean {
  return data.subarray(0, HEADER_WINDOW).includes(Buffer.from('%PDF-'))
}

function parsePages(raw: string | null | undefined, pageCount: number, name: string): [number, number] {
  const text = (raw ?? '').trim()
  if (!text) return [1, pageCount]
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(text)
  if (!match) {
    throw new PdfExtractError('PDF_PAGE_RANGE', '页范围格式不对，请用 1-20 或 3 这种写法～')
  }
  const first = Number.parseInt(match[1], 10)
  const last = Number.parseInt(match[2] ?? match[1], 10)
  if (first < 1 || last < first) {
    throw new PdfExtractError('PDF_PAGE_RANGE', '页范围要从第 1 页开始，且结束页不能小于起始页～')
  }
  if (first > pageCount) {
    throw new PdfExtractError('PDF_PAGE_RANGE', `「${name}」只有 ${pageCount} 页，起始页超出范围～`)
  }
  return [first, Math.min(last, pageCount)]
}

function extractText(items: unknown[]): string {
  let out = ''
  for (const raw of items) {
    const item = raw as { str?: unknown; hasEOL?: boolean }
    if (typeof item.str === 'string') out += item.str
    if (item.hasEOL) out += '\n'
  }
  return out
}

function comma(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * 是 PDF 就提取文本并返回；不是 PDF 返回 null（交给文本/二进制路径）。
 * 页数/加密/页范围/字数超限均抛 PdfExtractError。
 */
export async function extractPdfIfPresent(
  data: Buffer,
  name: string,
  options: ExtractPdfOptions
): Promise<string | null> {
  const suffixPdf = /\.pdf$/i.test(name)
  if (!looksLikePdf(data)) {
    if (suffixPdf) throw new PdfExtractError('PDF_INVALID', `「${name}」不是有效的 PDF 文件～`)
    return null
  }

  const pdfjs = await loadPdfJs()
  const baseParams: Record<string, unknown> = {
    data: new Uint8Array(data),
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    useWorkerFetch: false,
    verbosity: 0
  }
  const dir = assetDir()
  if (dir) {
    baseParams.cMapUrl = `${dir}/cmaps/`
    baseParams.cMapPacked = true
    baseParams.standardFontDataUrl = `${dir}/standard_fonts/`
  }

  let doc: PdfDocumentLike
  try {
    doc = await pdfjs.getDocument(baseParams).promise
  } catch (err) {
    const errName = (err as { name?: string } | undefined)?.name
    if (errName === 'PasswordException') {
      try {
        doc = await pdfjs.getDocument({ ...baseParams, data: new Uint8Array(data), password: '' }).promise
      } catch (err2) {
        if ((err2 as { name?: string } | undefined)?.name === 'PasswordException') {
          throw new PdfExtractError('PDF_ENCRYPTED', `「${name}」有密码保护，请取消密码后再发～`)
        }
        throw new PdfExtractError('PDF_INVALID', `「${name}」解析失败，可能文件已损坏～`)
      }
    } else {
      throw new PdfExtractError('PDF_INVALID', `「${name}」解析失败，可能文件已损坏～`)
    }
  }

  try {
    let pageCount: number
    try {
      pageCount = doc.numPages
    } catch {
      throw new PdfExtractError('PDF_INVALID', `「${name}」解析失败，可能文件已损坏～`)
    }
    const maxPages = options.maxPages ?? MAX_PAGES
    if ((options.pages === undefined || options.pages === null) && pageCount > maxPages) {
      throw new PdfExtractError(
        'PDF_TOO_MANY_PAGES',
        `「${name}」有 ${pageCount} 页，超过 ${maxPages} 页上限；可以拆分后再发，或用 read_file 的 pages 按页读取～`
      )
    }
    const [firstPage, lastPage] = parsePages(options.pages, pageCount, name)

    const parts: string[] = []
    let used = 0
    try {
      for (let index = firstPage; index <= lastPage; index += 1) {
        const page = await doc.getPage(index)
        const content = await page.getTextContent()
        const text = extractText(content.items).trim()
        if (!text) continue
        const block = `— 第 ${index} 页 —\n${text}`
        used += block.length + 2
        if (used > options.maxChars) {
          throw new PdfExtractError(
            'FILE_TOO_LONG',
            `「${name}」提取出的文字超过当前单轮上限 ${comma(options.maxChars)} 字～可以拆分 PDF，或在设置 → 文件里调高上限。`
          )
        }
        parts.push(block)
      }
    } catch (err) {
      if (err instanceof PdfExtractError) throw err
      throw new PdfExtractError('PDF_INVALID', `「${name}」解析失败，可能文件已损坏～`)
    }

    if (parts.length === 0) {
      const scope =
        options.pages !== undefined && options.pages !== null && options.pages.trim() !== ''
          ? `第 ${firstPage}–${lastPage} 页`
          : ''
      throw new PdfExtractError(
        'PDF_NO_TEXT',
        `「${name}」${scope}没有可提取的文字层，可能是扫描件或图片版 PDF～`
      )
    }
    return parts.join('\n\n')
  } finally {
    try {
      await doc.destroy?.()
    } catch {
      /* 清理失败不影响结果 */
    }
  }
}
