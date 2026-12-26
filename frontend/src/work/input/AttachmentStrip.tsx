/**
 * 附件条：图片显示缩略图 + 引用名（图片1 / 文件1.pdf），其它显示文件图标 + 引用名。
 * 2026-12-26：有预览的图片点击放大（全屏遮罩，点任意处或 Esc 关闭；复用已开始任务那套 lightbox）。
 */
import { useEffect, useState, type ReactElement } from 'react'
import type { AgentAttachment } from '../../../electron/ipc/channels'
import type { AttachedFile } from './inline-ref'

export function attachmentKind(name: string): AgentAttachment['kind'] {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) return 'image'
  if (
    ['txt', 'md', 'json', 'yaml', 'yml', 'toml', 'csv', 'log', 'ts', 'tsx', 'js', 'jsx', 'py',
      'java', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'css', 'html', 'sh', 'ps1', 'bat', 'sql'].includes(ext)
  ) {
    return 'text'
  }
  return 'other'
}

export function fileGlyph(name: string): string {
  const kind = attachmentKind(name)
  return kind === 'image' ? '🖼' : kind === 'text' ? '📄' : '📎'
}

export default function AttachmentStrip({
  files,
  previews,
  onRemove
}: {
  files: AttachedFile[]
  previews: Record<string, string>
  onRemove: (path: string) => void
}): ReactElement | null {
  const [lightbox, setLightbox] = useState<string | null>(null)

  useEffect(() => {
    if (!lightbox) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setLightbox(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox])

  if (files.length === 0) return null
  return (
    <div className="task-attach-strip">
      {files.map((file) => {
        const preview = previews[file.path]
        return (
          <div
            className="task-attach"
            key={file.path}
            title={file.ref ? `${file.ref} · ${file.path}` : file.path}
          >
            {preview ? (
              <button
                type="button"
                className="task-attach-img-btn"
                title="点击放大"
                aria-label={`放大预览 ${file.name}`}
                onClick={() => setLightbox(preview)}
              >
                <img className="task-attach-img" src={preview} alt={file.name} />
              </button>
            ) : (
              <span className="task-attach-icon" aria-hidden="true">
                {fileGlyph(file.name)}
              </span>
            )}
            <span className="task-attach-name">{file.ref ?? file.name}</span>
            <button
              type="button"
              className="task-attach-remove"
              aria-label={`移除 ${file.name}`}
              onClick={() => onRemove(file.path)}
            >
              ×
            </button>
          </div>
        )
      })}
      {lightbox ? (
        <div
          className="task-attach-lightbox"
          role="dialog"
          aria-label="图片预览"
          onClick={() => setLightbox(null)}
        >
          <img src={lightbox} alt="附件图片预览" />
        </div>
      ) : null}
    </div>
  )
}
