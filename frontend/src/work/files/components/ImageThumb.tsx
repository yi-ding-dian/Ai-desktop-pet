/**
 * 文件网格/列表缩略图（2026-12-27，参考 svn-git views/thumb.tsx）：
 * 图片文件（png/jpg/jpeg/gif/webp/bmp/ico/svg）直接显示自身缩略图替代类型图标——不用双击进预览；
 * 非图片 / 缺失 / 过大（>8MB）/ 加载失败 → 回退传入的类型图标。
 *
 * 数据经 agent:read-file 取 data URL；按 workspace + rel + size + mtime 做模块级缓存（上限 80 条）；
 * 进入可视区域附近才去读盘（IntersectionObserver，避免大目录一次读一堆图片）。
 */
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { agentBridge } from '../../task/agent-bridge'

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg)$/i
const MAX_THUMB_BYTES = 8 * 1024 * 1024
const MAX_CACHE = 80

const cache = new Map<string, string | null>()

function cacheSet(key: string, value: string | null): void {
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value
    if (first !== undefined) cache.delete(first)
  }
  cache.set(key, value)
}

export function isThumbableImage(name: string): boolean {
  return IMAGE_NAME_RE.test(name)
}

export interface ImageThumbProps {
  workspace: string
  rel: string
  name: string
  size: number
  mtime: number
  isDir?: boolean
  deleted?: boolean
  linkBroken?: boolean
  /** 图标位边长（px；与回退图标尺寸一致） */
  box: number
  /** 不能显示缩略图时的类型图标 */
  fallback: ReactNode
  className?: string
}

export default function ImageThumb({
  workspace,
  rel,
  name,
  size,
  mtime,
  isDir = false,
  deleted = false,
  linkBroken = false,
  box,
  fallback,
  className
}: ImageThumbProps): ReactElement {
  const eligible =
    Boolean(workspace) &&
    !isDir &&
    !deleted &&
    !linkBroken &&
    size > 0 &&
    size <= MAX_THUMB_BYTES &&
    isThumbableImage(name)
  const key = `${workspace}\u0000${rel}\u0000${size}\u0000${mtime}`
  const [want, setWant] = useState(false)
  const [url, setUrl] = useState<string | null>(() =>
    eligible && cache.has(key) ? (cache.get(key) ?? null) : null
  )
  const [failed, setFailed] = useState(false)
  const holderRef = useRef<HTMLSpanElement | null>(null)

  // 接近视口才加载（rootMargin 200px 预读）
  useEffect(() => {
    if (!eligible || want) return
    if (cache.has(key)) {
      setWant(true)
      return
    }
    const el = holderRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setWant(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setWant(true)
          observer.disconnect()
        }
      },
      { rootMargin: '200px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [eligible, want, key])

  useEffect(() => {
    if (!eligible || !want) return
    if (cache.has(key)) {
      const cached = cache.get(key) ?? null
      setUrl(cached)
      setFailed(cached === null)
      return
    }
    const api = agentBridge()
    if (!api?.readFile) {
      setFailed(true)
      return
    }
    let alive = true
    api
      .readFile(workspace, rel)
      .then((result) => {
        if (!alive) return
        const data = result.ok && result.kind === 'image' ? result.dataUrl : null
        cacheSet(key, data)
        if (data) {
          setUrl(data)
          setFailed(false)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [eligible, want, key, workspace, rel])

  const showImage = eligible && !failed && url !== null
  return (
    <span
      ref={holderRef}
      className={`work-files-thumb-wrap${className ? ` ${className}` : ''}`}
      style={{ width: box, height: box }}
    >
      {showImage ? (
        <img
          className="work-files-thumb"
          src={url}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        fallback
      )}
    </span>
  )
}
