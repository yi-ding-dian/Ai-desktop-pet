/**
 * 任务模式的文档抽取桥（2026-10-25；2026-12-31 改为调用 local-server 本地模块）。
 *
 * PDF / Word / Excel 都是二进制容器，主进程不自己解析——由主进程注入
 * local-server 的文件抽取能力（与对话附件同一套解析、限额和中文错误文案）。
 * 图片仍由主进程本地转 base64（更快）。
 */
import { closeSync, openSync, readSync } from 'node:fs'
import { extname } from 'node:path'

/** 交给后端抽取的文档扩展名（.doc/.xls 也路由过去，好让后端给出"另存为新格式"的提示） */
export const DOCUMENT_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'docm',
  'xls',
  'xlsx',
  'xlsm'
])

/** 文档抽取能力（主进程注入 local-server 的 extractDocument；离线自测注入桩） */
export type DocumentExtractor = (
  filePath: string,
  pages?: string
) => Promise<ExtractedDocument>

export interface ExtractedDocument {
  name: string
  text: string
  chars: number
}

/** 按扩展名判断是否走后端抽取（不读文件内容，调用方仍需先做路径校验） */
export function isDocumentPath(filePath: string): boolean {
  return DOCUMENT_EXTENSIONS.has(extname(filePath).slice(1).toLowerCase())
}

/** 按文件头识别 PDF（规范允许头部前有少量垃圾字节；不信任扩展名） */
export function looksLikePdf(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(1024)
    const read = readSync(fd, head, 0, head.length, 0)
    return head.subarray(0, read).includes(Buffer.from('%PDF-'))
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 关闭失败不影响判定 */
      }
    }
  }
}

/**
 * 抽取单个文档的正文。
 *
 * ``pages`` 只对 PDF 有意义（如 "1-20"）；Office 文件忽略该参数。
 * 失败时抛出抽取器给出的可读中文原因（可直接展示/回给模型）。
 */
export async function extractDocument(
  filePath: string,
  extract: DocumentExtractor,
  pages?: string
): Promise<ExtractedDocument> {
  const document = await extract(filePath, pages && pages.trim() ? pages.trim() : undefined)
  if (!document || !document.text) throw new Error('没有提取到可以阅读的文字')
  return { name: document.name, text: document.text, chars: document.chars }
}
