/**
 * 文件预览 / 编辑（2026-12-27，参考 svn-git preview-pane 精简版）：
 *  - 文本 / 代码：行号 + highlight.js 语法高亮（逐行缓存；超过 4000 行降级纯文本）
 *  - Markdown：默认渲染预览（项目已有 markdown-it + highlight.js），可切「源码」；编辑时可切「预览」看草稿渲染
 *  - HTML：默认沙箱 iframe 渲染预览（allow-scripts，不给同源权限），可切「源码」；编辑时可切「预览」渲染草稿
 *  - 图片：直接显示，点击放大灯箱（点遮罩 / Esc 关闭）
 *  - 编辑：行号栏 + 等宽 textarea，Ctrl/Cmd+S 保存（按原 CRLF/LF 行尾还原写回），脏状态提示；
 *    返回 / 切会话前用主题化确认浮层确认；非 UTF-8（GBK）只读预览不可编辑
 *  - 不搬（第一版）：Office、音视频、压缩包、blame、大纲/目录、预览内搜索、草稿跨重启记忆
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement
} from 'react'
import { copyCodeFromClick, renderMarkdownSafe } from '../../../board/markdown'
import type { OpenWithApp } from '../../../../electron/ipc/channels'
import { IconFolder, IconRename } from '../../../shared/icons/index'
import { getPetBridge } from '../../../shared/pet-bridge'
import { showConfirm } from '../../../shared/ui'
import { agentBridge } from '../../task/agent-bridge'
import { errorText } from '../../task/error-text'
import { MiniIcon } from '../components/FileIcons'
import { FileBadge } from '../components/FileViews'
import {
  baseName,
  formatFileSize,
  formatMtime,
  type FileChangeEntry
} from '../lib/file-changes'
import { highlightLineCached, inferLanguage } from './highlight'
import './preview.css'

type Notice = { text: string; error: boolean } | null

/** 按扩展名缓存「打开方式」检测结果（切文件不重复探测/提图标） */
const openWithCache = new Map<string, { apps: OpenWithApp[]; chooseOpen: boolean }>()

/** 编辑器高亮层单行（memo：击键时只有被改动的行重新渲染/高亮） */
const EditorHlLine = memo(function EditorHlLine({
  line,
  language
}: {
  line: string
  language: string
}): ReactElement {
  const html = useMemo(() => highlightLineCached(line, language), [line, language])
  return <div className="work-files-pv-hl-line" dangerouslySetInnerHTML={{ __html: html }} />
})

export interface FilePreviewProps {
  workspace: string
  /** 相对工作区路径 */
  rel: string
  change?: FileChangeEntry
  /** 返回列表（调用方负责关闭预览） */
  onClose: () => void
  /** 保存成功后调用（调用方刷新目录列表） */
  onSaved: () => void
  /** 脏状态变化（调用方切会话前据此确认） */
  onDirtyChange?: (dirty: boolean) => void
  /** 用系统程序打开（调用方负责 openPath） */
  onOpenExternal: (rel: string) => void
  /** 任务/文件联动：切回任务标签并定位到改动步骤（2026-12-27；未保存确认由调用方处理） */
  onShowInTask?: (stepId: string) => void
}

export default function FilePreview({
  workspace,
  rel,
  change,
  onClose,
  onSaved,
  onDirtyChange,
  onOpenExternal,
  onShowInTask
}: FilePreviewProps): ReactElement {
  const name = baseName(rel)
  const isMd = /\.(md|markdown)$/i.test(name)
  const isHtml = /\.(html?|xhtml)$/i.test(name)
  /** 有渲染预览的类型（Markdown / HTML）：预览 -> 渲染，否则显示源码/编辑器 */
  const renderable = isMd || isHtml

  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState('')
  const [kind, setKind] = useState<'text' | 'image' | null>(null)
  const [imageUrl, setImageUrl] = useState('')
  /** 磁盘上的原始文本（LF 归一） */
  const [text, setText] = useState('')
  /** 编辑草稿（LF） */
  const [draft, setDraft] = useState('')
  const [eol, setEol] = useState<'lf' | 'crlf'>('lf')
  const [encoding, setEncoding] = useState<'utf-8' | 'gbk'>('utf-8')
  const [editable, setEditable] = useState(false)
  const [size, setSize] = useState(0)
  const [mtime, setMtime] = useState(0)
  const [editing, setEditing] = useState(false)
  /** Markdown / HTML：true = 渲染预览，false = 源码/编辑器（编辑态下 false 显示编辑器、true 渲染草稿） */
  const [renderPreview, setRenderPreview] = useState(true)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const [lightbox, setLightbox] = useState(false)
  /** 「编辑 / 打开方式」下拉菜单（2026-12-27，对齐 svn-git：直接编辑 + 用其它程序打开） */
  const [editMenuOpen, setEditMenuOpen] = useState(false)
  const editMenuRef = useRef<HTMLDivElement | null>(null)
  const [openApps, setOpenApps] = useState<{ apps: OpenWithApp[]; chooseOpen: boolean }>({
    apps: [],
    chooseOpen: false
  })
  const [opening, setOpening] = useState(false)
  const backRef = useRef<HTMLButtonElement | null>(null)
  const gutterRef = useRef<HTMLDivElement | null>(null)
  const highlightRef = useRef<HTMLPreElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // 加载文件内容（换文件 / 换工作区重新读）
  useEffect(() => {
    let alive = true
    setPhase('loading')
    setError('')
    setKind(null)
    setImageUrl('')
    setEditing(false)
    setRenderPreview(true)
    setNotice(null)
    setLightbox(false)
    setEditMenuOpen(false)
    setOpening(false)
    setSize(0)
    setMtime(0)
    const api = agentBridge()
    if (!api?.readFile) {
      setPhase('error')
      setError('文件预览不可用：请重启应用')
      return
    }
    api
      .readFile(workspace, rel)
      .then((result) => {
        if (!alive) return
        if (!result.ok) {
          setPhase('error')
          setError(result.error)
          return
        }
        setSize(result.size)
        setMtime(result.mtime)
        if (result.kind === 'image') {
          setKind('image')
          setImageUrl(result.dataUrl)
        } else {
          setKind('text')
          setText(result.text)
          setDraft(result.text)
          setEol(result.eol)
          setEncoding(result.encoding)
          setEditable(result.editable)
        }
        setPhase('ready')
      })
      .catch((err) => {
        if (!alive) return
        setPhase('error')
        setError(errorText(err))
      })
    return () => {
      alive = false
    }
  }, [workspace, rel])

  // 按扩展名探测可用外部程序（菜单打开前后台预取；失败只留「用系统默认程序打开」）
  const ext = useMemo(
    () => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''),
    [name]
  )
  useEffect(() => {
    let alive = true
    const cached = openWithCache.get(ext)
    if (cached) {
      setOpenApps(cached)
      return
    }
    setOpenApps({ apps: [], chooseOpen: false })
    const api = agentBridge()
    if (!api?.openWithApps) return
    api
      .openWithApps(ext)
      .then((result) => {
        if (!alive) return
        const value = { apps: result.apps ?? [], chooseOpen: Boolean(result.chooseOpen) }
        openWithCache.set(ext, value)
        setOpenApps(value)
      })
      .catch(() => {
        /* 探测失败：只留默认打开 */
      })
    return () => {
      alive = false
    }
  }, [ext])

  // 菜单：点外面 / Esc 关闭（捕获阶段，别把预览的 Esc 返回列表触发）
  useEffect(() => {
    if (!editMenuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (editMenuRef.current && !editMenuRef.current.contains(event.target as Node)) {
        setEditMenuOpen(false)
      }
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setEditMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [editMenuOpen])

  const openWithExec = useCallback(
    async (exec: string): Promise<void> => {
      setEditMenuOpen(false)
      const api = agentBridge()
      if (!api?.openWith) {
        setNotice({ text: '打开方式不可用：请重启应用', error: true })
        return
      }
      setOpening(true)
      try {
        const result = await api.openWith(workspace, rel, exec)
        if (!result.ok) setNotice({ text: result.error || '打开失败', error: true })
      } catch (err) {
        setNotice({ text: `打开失败：${errorText(err)}`, error: true })
      } finally {
        setOpening(false)
      }
    },
    [workspace, rel]
  )

  const dirty = kind === 'text' && editing && draft !== text
  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  // 进入编辑器时聚焦
  useEffect(() => {
    if (phase === 'ready' && editing && !(renderable && renderPreview)) textareaRef.current?.focus()
  }, [phase, editing, renderable, renderPreview])

  const requestClose = useCallback(async (): Promise<void> => {
    if (dirty) {
      const ok = await showConfirm({
        anchor: backRef.current,
        title: '放弃未保存的修改？',
        message: '当前文件有未保存的修改，返回列表会丢失这些修改。',
        confirmText: '放弃并返回',
        danger: true
      })
      if (!ok) return
    }
    onClose()
  }, [dirty, onClose])

  const cancelEdit = useCallback(async (): Promise<void> => {
    if (dirty) {
      const ok = await showConfirm({
        anchor: textareaRef.current,
        title: '放弃修改？',
        message: '当前编辑的内容还没有保存，取消编辑会丢失这些修改。',
        confirmText: '放弃修改',
        danger: true
      })
      if (!ok) return
    }
    setDraft(text)
    setEditing(false)
    setNotice(null)
  }, [dirty, text])

  const save = useCallback(async (): Promise<void> => {
    if (kind !== 'text' || !editing || saving) return
    if (!dirty) {
      setNotice({ text: '没有需要保存的修改', error: false })
      return
    }
    const api = agentBridge()
    if (!api?.writeFile) {
      setNotice({ text: '保存失败：文件写入不可用', error: true })
      return
    }
    const normalized = draft.replace(/\r\n?/g, '\n')
    const payload = eol === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized
    setSaving(true)
    try {
      const result = await api.writeFile(workspace, rel, payload)
      if (!result.ok) {
        setNotice({ text: result.error || '保存失败', error: true })
        return
      }
      setText(normalized)
      setDraft(normalized)
      setSize(result.size)
      setMtime(result.mtime)
      setNotice({ text: '已保存', error: false })
      onSaved()
    } catch (err) {
      setNotice({ text: `保存失败：${errorText(err)}`, error: true })
    } finally {
      setSaving(false)
    }
  }, [kind, editing, saving, dirty, draft, eol, workspace, rel, onSaved])

  // Esc：关灯箱 / 返回列表（确认浮层打开时不处理，由浮层自己接管）
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (document.querySelector('.pui-confirm')) return
      if (lightbox) {
        setLightbox(false)
        return
      }
      void requestClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [lightbox, requestClose])

  const source = editing ? draft : text
  const language = useMemo(() => inferLanguage(name), [name])
  const lines = useMemo(() => source.split('\n'), [source])
  const highlightEnabled = language !== null && lines.length <= 4000
  const mdHtml = useMemo(
    () => (kind === 'text' && isMd ? renderMarkdownSafe(source) : ''),
    [kind, isMd, source]
  )

  const onMarkdownClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (copyCodeFromClick(event.target)) return
    const target = event.target as HTMLElement | null
    const anchor = target?.closest?.('a') as HTMLAnchorElement | null
    if (!anchor) return
    const href = anchor.getAttribute('href') ?? ''
    if (/^https?:\/\//i.test(href)) {
      event.preventDefault()
      try {
        void getPetBridge().system.openExternal(href)
      } catch {
        /* 外链打不开：忽略 */
      }
    }
  }

  const showEditor = phase === 'ready' && kind === 'text' && editing && !(renderable && renderPreview)
  const showMarkdown = phase === 'ready' && kind === 'text' && isMd && renderPreview
  const showHtml = phase === 'ready' && kind === 'text' && isHtml && renderPreview
  const showCode = phase === 'ready' && kind === 'text' && !showMarkdown && !showHtml && !showEditor

  return (
    <div className="work-files-preview">
      <header className="work-files-pv-bar">
        <div className="work-files-pv-title">
          <span className="work-files-pv-icon">
            <MiniIcon isDir={false} name={name} size={16} />
          </span>
          <span className="work-files-pv-name" title={rel}>
            {name}
          </span>
          {change ? <FileBadge entry={change} /> : null}
          <span className="work-files-pv-path" title={rel}>
            {rel}
          </span>
          {phase === 'ready' ? (
            <span className="work-files-pv-meta" title={formatMtime(mtime)}>
              {formatFileSize(size)}
            </span>
          ) : null}
          {kind === 'text' && encoding !== 'utf-8' ? (
            <span className="work-files-pv-tag" title="非 UTF-8 编码：只读预览，暂不支持编辑">
              {encoding.toUpperCase()}
            </span>
          ) : null}
          {editing && eol === 'crlf' ? (
            <span className="work-files-pv-tag" title="保存时保持 CRLF 行尾">
              CRLF
            </span>
          ) : null}
          {editing && dirty ? <span className="work-files-pv-dirty">未保存</span> : null}
          {notice ? (
            <span className={`work-files-pv-notice${notice.error ? ' error' : ''}`}>
              {notice.text}
            </span>
          ) : null}
        </div>
        <div className="work-files-pv-actions">
          {change && change.steps.length > 0 && onShowInTask ? (
            <button
              type="button"
              className="work-files-tool work-files-pv-task-jump"
              title="回到「任务」标签并定位到改动这一步"
              onClick={() => onShowInTask(change.steps[change.steps.length - 1].stepId)}
            >
              在任务中查看 →
            </button>
          ) : null}
          {kind === 'text' && renderable ? (
            <button
              type="button"
              className="work-files-tool"
              title={
                editing
                  ? renderPreview
                    ? '回到编辑'
                    : '预览草稿渲染'
                  : renderPreview
                    ? '查看源码'
                    : '渲染预览'
              }
              onClick={() => setRenderPreview((value) => !value)}
            >
              {editing ? (renderPreview ? '继续编辑' : '预览') : renderPreview ? '源码' : '预览'}
            </button>
          ) : null}
          {kind === 'text' && editing ? (
            <>
              <button
                type="button"
                className={`work-files-tool${dirty ? ' active' : ''}`}
                disabled={saving}
                title="保存（Ctrl+S）"
                onClick={() => void save()}
              >
                {saving ? '保存中…' : '保存'}
              </button>
              <button
                type="button"
                className="work-files-tool"
                title="取消编辑"
                onClick={() => void cancelEdit()}
              >
                取消编辑
              </button>
            </>
          ) : phase === 'ready' ? (
            <div className="work-files-pv-menu-wrap" ref={editMenuRef}>
              <button
                type="button"
                className={`work-files-tool${editMenuOpen ? ' active' : ''}`}
                aria-haspopup="menu"
                aria-expanded={editMenuOpen}
                title={kind === 'text' ? '编辑 / 用其它程序打开' : '用其它程序打开'}
                onClick={() => setEditMenuOpen((open) => !open)}
              >
                {kind === 'text' ? <IconRename /> : <IconFolder size={14} />}
                {kind === 'text' ? '编辑' : '打开方式'}
                <span className="work-files-pv-caret" aria-hidden="true">
                  ▾
                </span>
              </button>
              {editMenuOpen ? (
                <div className="work-files-pv-menu" role="menu" aria-label="编辑与打开方式">
                  {kind === 'text' ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="work-files-pv-menu-item"
                        disabled={!editable}
                        title={
                          editable
                            ? '在应用内直接编辑（Ctrl+S 保存）'
                            : '非 UTF-8 编码文件暂不支持编辑'
                        }
                        onClick={() => {
                          setEditMenuOpen(false)
                          setDraft(text)
                          setEditing(true)
                          setNotice(null)
                          if (renderable) setRenderPreview(false)
                        }}
                      >
                        <span className="work-files-pv-menu-icon">
                          <IconRename />
                        </span>
                        <span className="work-files-pv-menu-label">直接编辑</span>
                      </button>
                      <div className="work-files-pv-menu-sep" role="separator" />
                    </>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="work-files-pv-menu-item"
                    onClick={() => {
                      setEditMenuOpen(false)
                      onOpenExternal(rel)
                    }}
                  >
                    <span className="work-files-pv-menu-icon">
                      <IconFolder size={14} />
                    </span>
                    <span className="work-files-pv-menu-label">用系统默认程序打开</span>
                  </button>
                  {openApps.apps.map((app) => (
                    <button
                      key={app.exec}
                      type="button"
                      role="menuitem"
                      className="work-files-pv-menu-item"
                      disabled={opening}
                      title={app.name}
                      onClick={() => void openWithExec(app.exec)}
                    >
                      <span className="work-files-pv-menu-icon">
                        {app.icon ? (
                          <img src={app.icon} alt="" draggable={false} />
                        ) : (
                          <span className="work-files-pv-menu-glyph">
                            {(app.name[0] || '?').toUpperCase()}
                          </span>
                        )}
                      </span>
                      <span className="work-files-pv-menu-label">{app.name}</span>
                    </button>
                  ))}
                  {openApps.chooseOpen ? (
                    <>
                      <div className="work-files-pv-menu-sep" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className="work-files-pv-menu-item"
                        disabled={opening}
                        onClick={() => void openWithExec('__CHOOSE__')}
                      >
                        <span className="work-files-pv-menu-icon">
                          <span className="work-files-pv-menu-glyph">…</span>
                        </span>
                        <span className="work-files-pv-menu-label">选择其他应用…</span>
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            ref={backRef}
            type="button"
            className="work-files-tool work-files-pv-back"
            title="返回文件列表（Esc）"
            onClick={() => void requestClose()}
          >
            ← 返回列表
          </button>
        </div>
      </header>

      {phase === 'loading' ? (
        <div className="work-files-state">正在读取文件…</div>
      ) : phase === 'error' ? (
        <div className="work-files-state error">
          <span>{error}</span>
          <button type="button" className="work-files-tool" onClick={() => onOpenExternal(rel)}>
            用系统程序打开
          </button>
        </div>
      ) : kind === 'image' ? (
        <div className="work-files-pv-image pui-scroll">
          <img
            src={imageUrl}
            alt={name}
            draggable={false}
            title="点击放大"
            onClick={() => setLightbox(true)}
          />
        </div>
      ) : showEditor ? (
        <div className="work-files-pv-editor">
          <div className="work-files-pv-gutter" ref={gutterRef} aria-hidden="true">
            {lines.map((_, index) => (
              <div key={index} className="work-files-pv-gutter-line">
                {index + 1}
              </div>
            ))}
          </div>
          <div className="work-files-pv-codearea">
            {/* 高亮层（在透明输入框下面）：编辑时同样有语法高亮，滚动同步 */}
            {highlightEnabled && language ? (
              <pre className="work-files-pv-hl md-body" ref={highlightRef} aria-hidden="true">
                {lines.map((line, index) => (
                  <EditorHlLine key={index} line={line} language={language} />
                ))}
              </pre>
            ) : null}
            <textarea
              ref={textareaRef}
              className={`work-files-pv-textarea${highlightEnabled && language ? ' overlay' : ''}`}
              value={draft}
              spellCheck={false}
              wrap="off"
              autoCapitalize="off"
              autoCorrect="off"
              aria-label={`编辑 ${name}`}
              onChange={(event) => {
                setDraft(event.target.value)
                if (notice) setNotice(null)
              }}
              onScroll={(event) => {
                const ta = event.currentTarget
                if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop
                if (highlightRef.current) {
                  highlightRef.current.scrollTop = ta.scrollTop
                  highlightRef.current.scrollLeft = ta.scrollLeft
                }
              }}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault()
                  void save()
                }
              }}
            />
          </div>
        </div>
      ) : showMarkdown ? (
        <div
          className="work-files-pv-body work-files-pv-markdown md-body pui-scroll"
          onClick={onMarkdownClick}
        >
          <div className="md-render" dangerouslySetInnerHTML={{ __html: mdHtml }} />
        </div>
      ) : showHtml ? (
        <div className="work-files-pv-body work-files-pv-html">
          <iframe
            className="work-files-pv-frame"
            title={name}
            sandbox="allow-scripts"
            srcDoc={source}
          />
        </div>
      ) : showCode ? (
        <div className="work-files-pv-body work-files-pv-code md-body pui-scroll">
          {lines.map((line, index) => (
            <div key={index} className="work-files-pv-line">
              <span className="work-files-pv-lineno" aria-hidden="true">
                {index + 1}
              </span>
              {highlightEnabled ? (
                <span
                  className="work-files-pv-src"
                  dangerouslySetInnerHTML={{
                    __html: highlightLineCached(line, language)
                  }}
                />
              ) : (
                <span className="work-files-pv-src">{line || ' '}</span>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {lightbox ? (
        <div
          className="work-files-pv-lightbox"
          role="dialog"
          aria-label="图片放大预览"
          onClick={() => setLightbox(false)}
        >
          <img src={imageUrl} alt={name} draggable={false} />
        </div>
      ) : null}
    </div>
  )
}
