/**
 * 磁盘体检用例（对齐 Python 端 application/disk_service.py）：
 * disk_report 只读统计；clean_disk 仅白名单 key + 用户清理意图的前置校验。
 */
import {
  buildDiskReport,
  renderReport,
  resolveCleanTargets
} from './report'
import type { CleanupTarget, DiskReport } from './models'

export const CLEAN_KEYS = new Set([
  'user_temp',
  'chrome_cache',
  'edge_cache',
  'firefox_cache',
  'thumbnails',
  'user_cache',
  'browser_cache'
])

const CLEAN_INTENT =
  /(清理|清一下|清一清|清了|清掉|清空|删除|删掉|删了|释放空间|腾空间|清缓存|清垃圾)/
const CLEAN_NEGATION = /(不要|别|先别|不用|暂时不).{0,6}(清理|清一下|清掉|清空|删除|删掉|清缓存)/

export function cleanupIntent(userText: string): boolean {
  const text = userText || ''
  if (!text || CLEAN_NEGATION.test(text)) return false
  return CLEAN_INTENT.test(text)
}

export class DiskService {
  private readonly builder: () => Promise<DiskReport>
  private readonly cleanResolver: () => Promise<CleanupTarget[]>

  constructor(options: {
    builder?: () => Promise<DiskReport>
    cleanResolver?: () => Promise<CleanupTarget[]>
  } = {}) {
    this.builder = options.builder ?? (() => buildDiskReport())
    this.cleanResolver = options.cleanResolver ?? (() => resolveCleanTargets())
  }

  async reportFromTool(): Promise<Record<string, unknown>> {
    const report = await this.builder()
    return {
      ok: true,
      code: 'disk_reported',
      message: '磁盘情况我看看～',
      model_content: renderReport(report)
    }
  }

  async prepareClean(
    args: Record<string, unknown>,
    userText: string
  ): Promise<Record<string, unknown>> {
    const raw = args.targets
    if (!Array.isArray(raw) || raw.length === 0) {
      return {
        ok: false,
        code: 'clean_missing',
        message: '要清理哪些缓存？告诉我需要清的项目。'
      }
    }
    const requested: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') {
        return { ok: false, code: 'clean_bad_target', message: '清理项目格式不正确。' }
      }
      const key = item.trim()
      if (!key) continue
      if (!CLEAN_KEYS.has(key)) {
        return {
          ok: false,
          code: 'clean_unknown_target',
          message: `『${key}』不是可代清理的项目。可用：${Array.from(CLEAN_KEYS).sort().join('、')}`
        }
      }
      if (!requested.includes(key)) requested.push(key)
    }
    if (requested.length === 0) {
      return {
        ok: false,
        code: 'clean_missing',
        message: '要清理哪些缓存？告诉我需要清的项目。'
      }
    }
    if (!cleanupIntent(userText)) {
      return {
        ok: false,
        code: 'clean_not_requested',
        message: '你是想清理这些缓存吗？请明确说“清理……”之后，我才会弹确认气泡。'
      }
    }
    const targets = await this.cleanResolver()
    const byKey = new Map(targets.filter((item) => item.key).map((item) => [item.key, item]))
    const missing = requested.filter((key) => !byKey.has(key))
    if (missing.length > 0) {
      return {
        ok: false,
        code: 'clean_target_missing',
        message:
          `这些位置现在没有找到缓存：${missing.join('、')}。` +
          '可能已经被清理过，或者浏览器没有装/没用过。'
      }
    }
    const totalSize = requested.reduce((sum, key) => sum + (byKey.get(key)?.size ?? 0), 0)
    if (totalSize <= 0) {
      return {
        ok: false,
        code: 'clean_empty',
        message: '这些位置现在是空的，没有需要清理的内容。'
      }
    }
    return { ok: true, args: { targets: requested } }
  }
}
