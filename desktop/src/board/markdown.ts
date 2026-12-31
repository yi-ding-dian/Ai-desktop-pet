/**
 * 黑板 Markdown 渲染（讲解卡用）：markdown-it + highlight.js。
 *
 * 设计要点（对齐设计文档 §7.5.5 步 2"Markdown/代码高亮"，2026-10-15 用户验收改为渐进渲染）：
 *  - **流式渐进渲染**：token 阶段每次到达即整块重渲染（渲染源 = 当前 streamText），
 *    用户能看到标题/列表/代码块逐步成形，而不是等 reply_end（reply_end 要等 TTS 音频帧送完）；
 *  - **半围栏兜底**：流式中途/被截断（interrupted）的文本可能停在未闭合的 ``` 围栏内，
 *    renderMarkdownSafe 会临时补合，保证代码块立即成形且不吞后续内容（见 closeOpenFences）；
 *  - html 关闭（AI 输出不放行裸 HTML，防样式污染）；linkify 打开（裸 URL 可点）；
 *    换行按软换行渲染（breaks:true，教学场景讲究行内断句）；
 *  - 语言包按需注册（控制打包体积），未注册语言自动降级为纯文本代码块；
 *  - 深色主题 CSS 由调用侧引入（highlight.js/styles/github-dark.css + board.css 覆盖）。
 */
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from 'markdown-it'
import hljs from 'highlight.js/lib/core'

// 常用语言按需注册（教学场景高频：python/js/ts/json/bash 等；其余按纯文本渲染）
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdownLang from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

hljs.registerLanguage('bash', bash)
hljs.registerLanguage('c', c)
hljs.registerLanguage('cpp', cpp)
hljs.registerLanguage('css', css)
hljs.registerLanguage('diff', diff)
hljs.registerLanguage('go', go)
hljs.registerLanguage('java', java)
hljs.registerLanguage('javascript', javascript)
hljs.registerLanguage('json', json)
hljs.registerLanguage('markdown', markdownLang)
hljs.registerLanguage('python', python)
hljs.registerLanguage('rust', rust)
hljs.registerLanguage('sql', sql)
hljs.registerLanguage('typescript', typescript)
hljs.registerLanguage('xml', xml)
hljs.registerLanguage('yaml', yaml)

/** HTML 转义（与 markdown-it 内置 escapeHtml 同规则；此处独立定义，避免构造器内自引用造成类型循环） */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 复制按钮图标（两个叠放的圆角方框；currentColor 跟按钮文字色） */
const COPY_ICON =
  '<svg class="md-code-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<rect x="9" y="9" width="11" height="11" rx="2.2"/>' +
  '<path d="M5 15 H4.6 A1.6 1.6 0 0 1 3 13.4 V5.6 A1.6 1.6 0 0 1 4.6 4 H12.4 A1.6 1.6 0 0 1 14 5.6 V6"/>' +
  '</svg>'

/**
 * 代码块 HTML（2026-12-24 样式对齐聊天产品常见布局）：
 * 顶部条 = 左侧语言标签（cpp/python…，无语言显示 text）+ 右侧「复制」按钮（图标 + 文字）；
 * 下方是代码本体。点击处理见 copyCodeFromClick。
 */
function codeBlockHtml(lang: string, innerHtml: string): string {
  const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : ''
  const label = escapeHtml(lang || 'text')
  return (
    '<div class="md-code">' +
    '<div class="md-code-head">' +
    `<span class="md-code-lang">${label}</span>` +
    `<button type="button" class="md-code-copy" aria-label="复制代码">${COPY_ICON}` +
    '<span class="md-code-copy-label">复制</span></button>' +
    '</div>' +
    `<pre class="hljs code-block"><code${langClass}>${innerHtml}</code></pre>` +
    '</div>'
  )
}

const md: MarkdownItInstance = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true
})

/**
 * fenced code 渲染（2026-12-24 从 highlight 选项改为自定义 fence 规则）：
 * markdown-it 只有在 highlight 返回值以 `<pre` 开头时才直接采用，否则会在外面再包一层
 * `<pre><code>`——那会让 .md-code 出现双层边框。这里自己接管 fence 输出，只画一层。
 */
md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx]
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : ''
  const lang = info ? info.split(/\s+/g)[0] : ''
  const str = token.content
  if (lang && hljs.getLanguage(lang)) {
    try {
      const inner = hljs.highlight(str, { language: lang, ignoreIllegals: true }).value
      return `${codeBlockHtml(lang, inner)}\n`
    } catch {
      /* 高亮失败 → 落到下面的纯文本分支 */
    }
  }
  return `${codeBlockHtml('', escapeHtml(str))}\n`
}

/**
 * 代码块「复制」按钮点击（工作窗 / 任务模式 / 黑板共用的事件委托入口）。
 * 命中 .md-code-copy 时把同组 <pre><code> 的文本写入剪贴板并给出「已复制」反馈，返回 true；
 * 未命中返回 false（调用方继续处理链接点击等）。
 */
export function copyCodeFromClick(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const button = target.closest('.md-code-copy')
  if (!(button instanceof HTMLButtonElement)) return false
  const code = button.closest('.md-code')?.querySelector('pre code')
  const text = code?.textContent ?? ''
  if (!text) return false
  if (button.dataset.copied === '1') return true
  try {
    const bridge = window.pet
    if (bridge?.system?.copyText) {
      void Promise.resolve(bridge.system.copyText(text)).catch(() => undefined)
    } else if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
  } catch {
    /* 剪贴板不可用：仅忽略，按钮仍给出短暂反馈 */
  }
  const label = button.querySelector('.md-code-copy-label')
  const setLabel = (value: string): void => {
    if (label) label.textContent = value
    else button.textContent = value
  }
  button.dataset.copied = '1'
  setLabel('已复制')
  button.classList.add('md-code-copied')
  window.setTimeout(() => {
    delete button.dataset.copied
    setLabel('复制')
    button.classList.remove('md-code-copied')
  }, 1500)
  return true
}

/**
 * 围栏补合（只作用于渲染源，不动 state/消息模型）：
 * 统计"行首 ``` "围栏（markdown-it 判定：行首最多 3 个空格缩进 + 三个反引号）出现次数，
 * 奇数 = 有未闭合围栏 → 尾部临时补 "\n```"，让流式中途的半截代码块能**立即渲染成代码块**
 * （而不是 "```python" 裸奔的纯文本），同时保证后续还未到达的内容不会被吞进代码块。
 * 已闭合文本是恒等变换（终态 fullText 即使被截断——interrupted——也由本函数兜底）。
 */
function closeOpenFences(text: string): string {
  let fences = 0
  for (const line of text.split('\n')) {
    if (/^ {0,3}```/.test(line)) fences++
  }
  return fences % 2 === 1 ? `${text}\n\`\`\`` : text
}

/**
 * 把讲解文本渲染为 HTML（供 dangerouslySetInnerHTML；null/空串安全）。
 * 流式 token 中途与 reply_end 终态共用本函数（渐进渲染 + 半围栏兜底一个入口）。
 */
export function renderMarkdownSafe(text: string | null | undefined): string {
  return md.render(closeOpenFences(text ?? ''))
}

/**
 * 从「来源」列表提取引用编号 → URL（2026-10-18）。
 *
 * 模型输出来源的格式并不稳定，已见到：
 *   ``[1] 《新闻直播间》 … — https://…``
 *   ``1. 《新闻直播间》 … — https://…``
 *   ``1) …`` / ``1、…``（允许前置 ``-`` / ``*``）
 * 这里统一把「方括号编号」或「有序列表编号」映射到该行第一个 URL；正文里的
 * ``[n]`` 与来源的 ``n.`` 共用同一个编号。
 */
export function extractCitationSources(text: string): Map<number, string> {
  const sources = new Map<number, string>()
  for (const line of text.split('\n')) {
    const match = line.match(
      /^\s*(?:[-*]\s*)?(?:\[(\d+)\]|(\d+)[.)、）．])\s*[^\n]*?(https?:\/\/[^\s)>\]]+)/
    )
    if (!match) continue
    const number = Number(match[1] ?? match[2])
    // URL 尾部可能带句号/逗号/分号（模型手写结果），去掉
    const url = match[3].replace(/[.,;。，；]+$/, '')
    if (Number.isInteger(number) && number > 0 && !sources.has(number)) {
      sources.set(number, url)
    }
  }
  return sources
}

/**
 * 把正文里的 ``[n]`` 换成指向来源 URL 的 Markdown 链接。
 *
 * 跳过 fenced code / 行内 code；``(?<!\[)`` 避免把 ``[[1]](url)`` 这类已有链接
 * 再包一层。找不到对应来源时保持原样。
 */
export function linkCitationMarkers(
  text: string,
  sources: Map<number, string>
): string {
  if (sources.size === 0) return text
  let inFence = false
  return text
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      // 行内代码原样保留
      return line
        .split(/(`[^`]*`)/g)
        .map((part, index) => {
          if (index % 2 === 1) return part
          return part.replace(/(?<!\[)\[(\d+)\]/g, (whole, digits: string) => {
            const url = sources.get(Number(digits))
            return url ? `[${whole}](${url})` : whole
          })
        })
        .join('')
    })
    .join('\n')
}

/**
 * Markdown 渲染 + 引用角标可点击（工作窗/黑板共用）。
 * 没有来源列表时退化为普通渲染，行为不变。
 */
export function renderMarkdownWithCitations(
  text: string | null | undefined
): string {
  const raw = text ?? ''
  const sources = extractCitationSources(raw)
  return renderMarkdownSafe(
    sources.size > 0 ? linkCitationMarkers(raw, sources) : raw
  )
}
