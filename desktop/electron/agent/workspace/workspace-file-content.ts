/**
 * 工作区文件内容读取 / 保存（2026-12-27）：文件标签「预览 / 编辑」用（对齐 svn-git 的 /api/cat、/api/write-file）。
 *
 * 规则：
 *  - workspace 走 resolveWorkspace 校验；rel 必须是工作区内相对路径（拒绝 .. / 绝对路径 / NUL / UNC），
 *    realpath 后仍落在工作区内（防符号链接逃逸）；
 *  - 只读元信息 + 文本、图片（base64 data URL）；文本上限 2MB，图片上限 8MB；
 *  - 文本编码：UTF-8 严格解码；失败再试 GBK（只读预览，不支持编辑写回）；仍失败按不支持处理；
 *  - 二进制（前 8KB 含 NUL 字节）不预览；行尾统一转成 LF 返回并带上原风格（保存时前端按原风格还原）；
 *  - 保存只允许 UTF-8 文本文件：拒绝符号链接、二进制内容、超过上限的内容。
 */
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isInsideRoot, resolveWorkspace, WorkspaceError } from './workspace'
import type { WorkspaceFileRead, WorkspaceFileWriteResult } from '../types'

/** 文本预览 / 编辑的大小上限（字节） */
export const MAX_PREVIEW_BYTES = 2 * 1024 * 1024
/** 图片预览的大小上限（字节） */
export const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024
/** 保存内容的大小上限（字节） */
export const MAX_SAVE_BYTES = 4 * 1024 * 1024

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml'
}

function extOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** 解析工作区内的相对文件路径（只允许工作区内、已存在的普通文件） */
function resolveInsideFile(
  rawWorkspace: unknown,
  rawRel: unknown
): { root: string; rel: string; abs: string } {
  if (typeof rawWorkspace !== 'string') throw new WorkspaceError('工作区不能为空')
  const root = resolveWorkspace(rawWorkspace)
  if (typeof rawRel !== 'string') throw new WorkspaceError('文件路径无效')
  const text = rawRel.trim().replace(/\\/g, '/')
  if (!text) throw new WorkspaceError('文件路径不能为空')
  if (text.includes('\0')) throw new WorkspaceError('文件路径包含非法字符')
  if (text.startsWith('/') || text.startsWith('\\\\') || /^[a-zA-Z]:/.test(text)) {
    throw new WorkspaceError('文件路径超出工作区范围')
  }
  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new WorkspaceError('文件路径超出工作区范围')
    segments.push(segment)
  }
  if (segments.length === 0) throw new WorkspaceError('文件路径不能为空')
  const rel = segments.join('/')
  let abs: string
  try {
    abs = realpathSync(join(root, ...segments))
  } catch {
    throw new WorkspaceError('文件不存在或无法访问')
  }
  if (!isInsideRoot(root, abs)) throw new WorkspaceError('文件路径超出工作区范围')
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(abs)
  } catch {
    throw new WorkspaceError('文件不存在或无法访问')
  }
  if (!info.isFile()) throw new WorkspaceError('不是文件')
  return { root, rel, abs }
}

/** 解析工作区内已存在文件的绝对路径（预览 / 用其它程序打开用；越界或不存在抛 WorkspaceError） */
export function resolveWorkspaceFileAbs(rawWorkspace: unknown, rawRel: unknown): string {
  return resolveInsideFile(rawWorkspace, rawRel).abs
}

/** 读文件：文本（带编码/行尾信息）或图片（data URL）；失败给出可展示原因 */
export function readWorkspaceFile(rawWorkspace: unknown, rawRel: unknown): WorkspaceFileRead {
  let target: { root: string; rel: string; abs: string }
  try {
    target = resolveInsideFile(rawWorkspace, rawRel)
  } catch (err) {
    return { ok: false, error: (err as Error).message || '文件无法读取' }
  }
  const { abs, rel } = target
  const name = rel.slice(rel.lastIndexOf('/') + 1)
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(abs)
  } catch {
    return { ok: false, error: '文件不存在或无法访问' }
  }

  // 图片：直接转 data URL 预览（只读）
  const mime = IMAGE_MIME[extOf(name)]
  if (mime) {
    if (info.size > MAX_IMAGE_PREVIEW_BYTES) {
      return { ok: false, error: '图片过大（超过 8MB），暂不支持预览', kind: 'tooLarge' }
    }
    try {
      const data = readFileSync(abs)
      return {
        ok: true,
        kind: 'image',
        dataUrl: `data:${mime};base64,${data.toString('base64')}`,
        size: info.size,
        mtime: Math.round(info.mtimeMs)
      }
    } catch (err) {
      return { ok: false, error: `图片读取失败：${(err as Error).message}` }
    }
  }

  if (info.size > MAX_PREVIEW_BYTES) {
    return { ok: false, error: '文件过大（超过 2MB），暂不支持预览与编辑', kind: 'tooLarge' }
  }
  let buf: Buffer
  try {
    buf = readFileSync(abs)
  } catch (err) {
    return { ok: false, error: `文件读取失败：${(err as Error).message}` }
  }
  if (buf.subarray(0, 8192).includes(0)) {
    return { ok: false, error: '二进制文件不支持预览', kind: 'binary' }
  }

  let text: string
  let encoding: 'utf-8' | 'gbk' = 'utf-8'
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    try {
      text = new TextDecoder('gbk', { fatal: true }).decode(buf)
      encoding = 'gbk'
    } catch {
      return { ok: false, error: '文件编码无法识别，暂不支持预览', kind: 'unsupported' }
    }
  }
  const eol: 'lf' | 'crlf' = text.includes('\r\n') ? 'crlf' : 'lf'
  return {
    ok: true,
    kind: 'text',
    text: text.replace(/\r\n/g, '\n'),
    size: info.size,
    mtime: Math.round(info.mtimeMs),
    encoding,
    eol,
    editable: encoding === 'utf-8'
  }
}

/** 保存文本文件（内容由前端按原行尾风格还原后传入；只写 UTF-8 文本文件） */
export function writeWorkspaceFile(
  rawWorkspace: unknown,
  rawRel: unknown,
  rawContent: unknown
): WorkspaceFileWriteResult {
  let target: { root: string; rel: string; abs: string }
  try {
    target = resolveInsideFile(rawWorkspace, rawRel)
  } catch (err) {
    return { ok: false, error: (err as Error).message || '文件无法保存' }
  }
  if (typeof rawContent !== 'string') return { ok: false, error: '保存内容无效' }
  const content = rawContent
  const { root, rel, abs } = target

  // 路径本身是符号链接时拒绝（避免经链接改到别处的文件）
  try {
    const original = join(root, ...rel.split('/'))
    if (lstatSync(original).isSymbolicLink()) {
      return { ok: false, error: '符号链接文件不支持直接编辑保存' }
    }
  } catch {
    return { ok: false, error: '文件不存在或无法访问' }
  }

  let info: ReturnType<typeof statSync>
  try {
    info = statSync(abs)
  } catch {
    return { ok: false, error: '文件不存在或无法访问' }
  }
  if (!info.isFile()) return { ok: false, error: '不是文件' }
  if (info.size > MAX_SAVE_BYTES) {
    return { ok: false, error: '文件过大，暂不支持保存' }
  }
  // 已有文件是二进制（含 NUL 字节）时拒绝写文本
  try {
    const head = readFileSync(abs).subarray(0, 8192)
    if (head.includes(0)) return { ok: false, error: '二进制文件不支持文本编辑' }
  } catch {
    return { ok: false, error: '文件读取失败，无法保存' }
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_SAVE_BYTES) {
    return { ok: false, error: '内容过大（超过 4MB），无法保存' }
  }
  try {
    writeFileSync(abs, content, 'utf8')
    const after = statSync(abs)
    return { ok: true, size: after.size, mtime: Math.round(after.mtimeMs) }
  } catch (err) {
    return { ok: false, error: `保存失败：${(err as Error).message}` }
  }
}
