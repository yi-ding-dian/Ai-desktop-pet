/**
 * 任务附件只读展示（2026-12-25）：首轮任务附件 / 追问轮附件。
 *
 * 图片用主进程 previewImage 取缩略图（点击放大预览），文件显示引用名/文件名；
 * 原文件已删除/临时图片过期时显示「无法预览」占位（仍保留文件名与路径提示）。
 */
import { useEffect, useState, type ReactElement } from 'react'
import type { AgentAttachment } from '../../../../electron/ipc/channels'
import { agentBridge } from '../agent-bridge'
import { MiniIcon } from '../../files/components/FileIcons'

export default function TaskAttachments({
  files
}: {
  files: AgentAttachment[]
}): ReactElement | null {
  const [previews, setPreviews] = useState<Record<string, string | null>>({})
  const [lightbox, setLightbox] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    for (const file of files) {
      if (file.kind !== 'image') continue
      if (Object.prototype.hasOwnProperty.call(previews, file.path)) continue
      void agentBridge()
        ?.previewImage?.(file.path)
        .then((dataUrl) => {
          if (!alive) return
          setPreviews((current) => ({ ...current, [file.path]: dataUrl ?? null }))
        })
        .catch(() => {
          if (!alive) return
          setPreviews((current) => ({ ...current, [file.path]: null }))
        })
    }
    return () => {
      alive = false
    }
  }, [files, previews])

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
    <div className="task-attach-readonly">
      {files.map((file) => {
        const label = file.ref ?? file.name
        if (file.kind === 'image') {
          const preview = previews[file.path]
          const missing = preview === null
          return (
            <button
              key={file.path}
              type="button"
              className={`task-attach-item task-attach-image${
                missing ? ' task-attach-missing' : ''
              }`}
              title={`${label}\n${file.path}${
                missing ? '\n图片无法预览（文件可能已删除）' : '\n点击放大'
              }`}
              onClick={() => {
                if (typeof preview === 'string') setLightbox(preview)
              }}
            >
              {typeof preview === 'string' ? (
                <img className="task-attach-thumb" src={preview} alt={label} />
              ) : (
                <span className="task-attach-icon" aria-hidden="true">
                  <MiniIcon isDir={false} name={file.name} size={14} />
                </span>
              )}
              <span className="task-attach-label">{label}</span>
              {missing ? <span className="task-attach-missing-text">无法预览</span> : null}
            </button>
          )
        }
        return (
          <span key={file.path} className="task-attach-item" title={`${label}\n${file.path}`}>
            <span className="task-attach-icon" aria-hidden="true">
              <MiniIcon isDir={false} name={file.name} size={14} />
            </span>
            <span className="task-attach-label">{label}</span>
          </span>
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
