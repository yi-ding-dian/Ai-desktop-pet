/**
 * 文件抽取域对外接口（原 /internal/files/extract 端点 + 任务模式 read_file/附件文档抽取）。
 */
import { loadConfig } from '../../shared/config'
import type { ExtractFilesResult } from '../../shared/types'
import {
  DEFAULT_FILE_LIMITS,
  FileRejected,
  readAttachments,
  type FileLimits,
  type FileRef
} from './reader'

export interface ExtractFilesDeps {
  configPath?: string
  /** 测试注入限额（缺省读 config.toml [files]，损坏时退回默认限额） */
  limits?: FileLimits
}

export interface ExtractedDocument {
  name: string
  text: string
  chars: number
}

function limitsFromConfig(configPath?: string): FileLimits {
  try {
    const files = loadConfig(configPath).files
    return {
      max_chars: files.max_chars,
      max_bytes: files.max_bytes,
      max_per_turn: files.max_per_turn,
      max_image_bytes: files.max_image_bytes,
      allow_images: files.allow_images
    }
  } catch {
    return { ...DEFAULT_FILE_LIMITS }
  }
}

/** 原 /internal/files/extract 契约：{ok, code?, message?, files?}。 */
export async function extractFiles(
  paths: unknown,
  pages?: unknown,
  deps: ExtractFilesDeps = {}
): Promise<ExtractFilesResult> {
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every((item) => typeof item === 'string')
  ) {
    return { ok: false, code: 'INVALID_PATH', message: '请提供要读取的文件路径' }
  }
  if (pages !== undefined && pages !== null && typeof pages !== 'string') {
    return { ok: false, code: 'PDF_PAGE_RANGE', message: '页范围格式不正确' }
  }
  const limits = deps.limits ?? limitsFromConfig(deps.configPath)
  const refs: FileRef[] = (paths as string[]).map((path) => ({ path }))
  try {
    const attachments = await readAttachments(refs, limits, {
      pages: typeof pages === 'string' ? pages : null
    })
    return {
      ok: true,
      files: attachments.map((item) => ({
        name: item.name,
        text: item.text,
        chars: item.chars,
        imageUrl: item.imageUrl,
        mime: item.mime
      }))
    }
  } catch (err) {
    if (err instanceof FileRejected) {
      return { ok: false, code: err.code, message: err.message }
    }
    console.error('[local-server] 文件抽取失败：', (err as Error)?.message ?? String(err))
    return { ok: false, code: 'READ_FAILED', message: '读取文件失败，请稍后再试～' }
  }
}

/**
 * 抽取单个文档的正文（任务模式 read_file / 附件内联用）。
 * ``pages`` 只对 PDF 有语义；失败抛出可读中文原因。
 */
export async function extractDocument(
  filePath: string,
  pages?: string,
  deps: ExtractFilesDeps = {}
): Promise<ExtractedDocument> {
  const result = await extractFiles([filePath], pages, deps)
  if (!result.ok) throw new Error(result.message || '读取文件失败')
  const file = result.files?.[0]
  if (!file || !file.text) throw new Error('没有提取到可以阅读的文字')
  return { name: file.name, text: file.text, chars: file.chars }
}
