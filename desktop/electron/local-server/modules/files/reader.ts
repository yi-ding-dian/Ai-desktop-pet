/**
 * 本地文件读取（对齐 Python 端 modules/files/reader.py）：文本/代码、图片、Word、Excel、PDF。
 *
 * 约束：
 * - 文本单文件与本轮合计都受 max_chars 限制，超限拒绝整轮（不静默截断）；
 * - 图片按 magic bytes 识别（PNG/JPEG/GIF/WebP），受 max_image_bytes / allow_images 限制；
 * - 老式 Office（OLE 复合文档）明确提示另存为新格式；加密容器给出可读原因；
 * - 只读 max_bytes 以内；绝对路径不进入提示词、不写日志。
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DocxExtractError, extractDocxIfPresent } from './docx'
import { ExcelExtractError, extractExcelIfPresent } from './excel'
import { extractPdfIfPresent, PdfExtractError } from './pdf'

export interface FileRef {
  path: string
  name?: string
  ref?: string
}

export interface FileLimits {
  max_chars: number
  max_bytes: number
  max_per_turn: number
  max_image_bytes: number
  allow_images: boolean
}

export const DEFAULT_FILE_LIMITS: FileLimits = {
  max_chars: 20_000,
  max_bytes: 20 * 1024 * 1024,
  max_per_turn: 3,
  max_image_bytes: 8 * 1024 * 1024,
  allow_images: true
}

export interface FileAttachment {
  name: string
  text: string
  chars: number
  imageUrl: string | null
  mime: string | null
  ref: string
}

export class FileRejected extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

const OLE_COMPOUND_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const SUPPORTED_HINT = '暂时只支持文本/代码文件，以及 PNG/JPEG/WebP/GIF 图片～'

function comma(value: number): string {
  return value.toLocaleString('en-US')
}

export function displayNameOf(ref: FileRef): string {
  const candidate = (ref.name ?? '').trim() || (ref.path ?? '')
  const base = candidate.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? ''
  return base.trim() || '文件'
}

function expandHome(raw: string): string {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return raw
}

function resolveFile(ref: FileRef): { path: string; key: string } {
  const name = displayNameOf(ref)
  const raw = (ref.path ?? '').trim()
  if (!raw) {
    throw new FileRejected('INVALID_PATH', `「${name}」的路径是空的，请重新选择～`)
  }
  const expanded = expandHome(raw)
  if (!isAbsolute(expanded)) {
    throw new FileRejected('INVALID_PATH', `「${name}」不是绝对路径，请用文件选择按钮重新选～`)
  }
  let resolved: string
  try {
    resolved = realpathSync(expanded)
  } catch {
    throw new FileRejected('NOT_FOUND', `找不到文件「${name}」，可能被移动或删除了～`)
  }
  let isFile = false
  try {
    isFile = statSync(resolved).isFile()
  } catch {
    isFile = false
  }
  if (!isFile) {
    throw new FileRejected('NOT_A_FILE', `「${name}」不是普通文件，选一个文件试试～`)
  }
  return { path: resolved, key: resolved }
}

function detectImageMime(data: Buffer): string | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png'
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg'
  }
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString('latin1')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString('latin1') === 'RIFF' &&
    data.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

function decodeText(data: Buffer, name: string): string {
  let text: string
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    try {
      text = new TextDecoder('utf-16le', { fatal: true }).decode(data.subarray(2))
    } catch {
      throw new FileRejected(
        'FILE_ENCODING',
        `「${name}」编码无法识别，${SUPPORTED_HINT}`
      )
    }
  } else if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    try {
      text = new TextDecoder('utf-16be', { fatal: true }).decode(data.subarray(2))
    } catch {
      throw new FileRejected(
        'FILE_ENCODING',
        `「${name}」编码无法识别，${SUPPORTED_HINT}`
      )
    }
  } else {
    if (data.subarray(0, 8192).includes(0)) {
      throw new FileRejected('FILE_BINARY', `「${name}」看起来是二进制文件，${SUPPORTED_HINT}`)
    }
    let decoded: string | null = null
    for (const encoding of ['utf-8', 'gb18030']) {
      try {
        decoded = new TextDecoder(encoding, { fatal: true }).decode(data)
        break
      } catch {
        continue
      }
    }
    if (decoded === null) {
      throw new FileRejected(
        'FILE_ENCODING',
        `「${name}」编码无法识别，${SUPPORTED_HINT}`
      )
    }
    text = decoded
  }

  const sample = text.slice(0, 4000)
  if (sample.length > 0) {
    let controls = 0
    for (let i = 0; i < sample.length; i += 1) {
      const code = sample.charCodeAt(i)
      if (code < 32 && sample[i] !== '\n' && sample[i] !== '\r' && sample[i] !== '\t') controls += 1
    }
    if (controls / sample.length > 0.05) {
      throw new FileRejected('FILE_BINARY', `「${name}」看起来是二进制文件，${SUPPORTED_HINT}`)
    }
  }
  return text
}

export interface ReadAttachmentsOptions {
  pages?: string | null
}

/**
 * 读取并校验本轮附件；任一文件不合法即抛 FileRejected（整轮拒绝）。
 */
export async function readAttachments(
  refs: readonly FileRef[],
  limits: FileLimits,
  options: ReadAttachmentsOptions = {}
): Promise<FileAttachment[]> {
  if (refs.length > limits.max_per_turn) {
    throw new FileRejected(
      'TOO_MANY_FILES',
      `一次最多发 ${limits.max_per_turn} 个文件/图片，这次选了 ${refs.length} 个～`
    )
  }

  const seen = new Set<string>()
  const result: FileAttachment[] = []
  let totalChars = 0

  for (const ref of refs) {
    const { path, key } = resolveFile(ref)
    if (seen.has(key)) continue
    seen.add(key)

    const name = displayNameOf(ref)
    let size: number
    try {
      size = statSync(path).size
    } catch {
      throw new FileRejected('READ_FAILED', `读取「${name}」失败，请确认文件还能访问～`)
    }
    if (size > limits.max_bytes) {
      throw new FileRejected(
        'FILE_TOO_LARGE',
        `「${name}」有 ${(size / 1024 / 1024).toFixed(1)}MB，超过 ${Math.round(limits.max_bytes / 1024 / 1024)}MB 的文件大小上限～`
      )
    }
    let data: Buffer
    try {
      data = readFileSync(path)
    } catch {
      throw new FileRejected('READ_FAILED', `读取「${name}」失败，请确认文件还能访问～`)
    }
    if (data.length > limits.max_bytes) {
      throw new FileRejected(
        'FILE_TOO_LARGE',
        `「${name}」超过 ${Math.round(limits.max_bytes / 1024 / 1024)}MB 的文件大小上限～`
      )
    }

    const imageMime = detectImageMime(data)
    if (imageMime !== null) {
      if (!limits.allow_images) {
        throw new FileRejected(
          'IMAGE_DISABLED',
          `「${name}」是图片，但当前设置不允许发送图片～如果你用的是多模态模型，可以在设置 → 文件里打开「允许发送图片」。`
        )
      }
      if (data.length > limits.max_image_bytes) {
        throw new FileRejected(
          'IMAGE_TOO_LARGE',
          `「${name}」有 ${(data.length / 1024 / 1024).toFixed(1)}MB，超过 ${Math.round(limits.max_image_bytes / 1024 / 1024)}MB 的图片大小上限～`
        )
      }
      result.push({
        name,
        text: '',
        chars: 0,
        imageUrl: `data:${imageMime};base64,${data.toString('base64')}`,
        mime: imageMime,
        ref: ref.ref ?? ''
      })
      continue
    }

    const lowerName = name.toLowerCase()
    if (data.length >= 8 && data.subarray(0, 8).equals(OLE_COMPOUND_MAGIC)) {
      if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xlsm')) {
        throw new FileRejected(
          'XLSX_ENCRYPTED',
          `「${name}」可能是加密的 Excel 文件（或老式 .xls 改了扩展名）～请取消密码，或另存为未加密的 .xlsx 再发给我。`
        )
      }
      if (lowerName.endsWith('.docx')) {
        throw new FileRejected(
          'DOCX_ENCRYPTED',
          `「${name}」可能是加密的 Word 文件～请取消密码，或另存为未加密的 .docx 再发给我。`
        )
      }
      if (lowerName.endsWith('.xls')) {
        throw new FileRejected(
          'XLS_LEGACY',
          `「${name}」是老式 .xls 表格，暂时只支持 .xlsx～用 Excel/WPS 另存为 .xlsx 再发给我吧。`
        )
      }
      throw new FileRejected(
        'DOC_LEGACY',
        `「${name}」是老式 .doc 文档，暂时只支持 .docx～用 Word 另存为 .docx 再发给我吧。`
      )
    }

    const remainingChars = Math.max(1, limits.max_chars - totalChars)

    let pdfText: string | null
    try {
      pdfText = await extractPdfIfPresent(data, name, {
        maxChars: remainingChars,
        pages: options.pages ?? null
      })
    } catch (err) {
      if (err instanceof PdfExtractError) throw new FileRejected(err.code, err.message)
      throw err
    }

    let docxText: string | null
    try {
      docxText = extractDocxIfPresent(data, name, { maxChars: remainingChars })
    } catch (err) {
      if (err instanceof DocxExtractError) {
        if (err.code === 'FILE_TOO_LONG') {
          throw new FileRejected(
            'FILE_TOO_LONG',
            `「${name}」提取出的文字超过当前单轮上限 ${comma(limits.max_chars)} 字～可以换小一点的文档，或在设置 → 文件里调高上限。`
          )
        }
        throw new FileRejected(err.code, err.message)
      }
      throw err
    }

    let excelText: string | null = null
    if (docxText === null) {
      try {
        excelText = extractExcelIfPresent(data, name, { maxChars: remainingChars })
      } catch (err) {
        if (err instanceof ExcelExtractError) {
          if (err.code === 'FILE_TOO_LONG') {
            throw new FileRejected(
              'FILE_TOO_LONG',
              `「${name}」提取出的文字超过当前单轮上限 ${comma(limits.max_chars)} 字～可以只保留需要的工作表/区域，或在设置 → 文件里调高上限。`
            )
          }
          throw new FileRejected(err.code, err.message)
        }
        throw err
      }
    }

    let text: string
    if (pdfText !== null) text = pdfText
    else if (docxText !== null) text = docxText
    else if (excelText !== null) text = excelText
    else text = decodeText(data, name)

    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const chars = text.length
    if (chars === 0) {
      throw new FileRejected('FILE_EMPTY', `「${name}」是空文件，没有可以看的内容～`)
    }
    if (chars > limits.max_chars) {
      throw new FileRejected(
        'FILE_TOO_LONG',
        `「${name}」约 ${comma(chars)} 字，超过当前单轮上限 ${comma(limits.max_chars)} 字～可以在设置 → 文件里调高（最多 100,000 字），或换个小一点的文件。`
      )
    }
    totalChars += chars
    if (totalChars > limits.max_chars) {
      throw new FileRejected(
        'FILES_TOO_LONG',
        `这些文件合计约 ${comma(totalChars)} 字，超过当前单轮上限 ${comma(limits.max_chars)} 字～可以少发几个、换小文件，或在设置 → 文件里调高上限。`
      )
    }

    result.push({ name, text, chars, imageUrl: null, mime: null, ref: ref.ref ?? '' })
  }

  return result
}
