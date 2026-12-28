/**
 * 执行过程中的防绕路提醒（2026-12-28）：根据工具调用/结果序列生成一次性 system 提醒。
 *
 * 规则（每任务每类最多一次，总量最多 6 条，避免刷屏）：
 *  - search_text 连续 2 次零命中 → 换关键词/确认 path 或改 read_file；
 *  - MCP 浏览器点击累计 8 次 → 改用一次性验证脚本（MCP 只快速查看）；
 *  - 同一条 bash 命令执行 3 次 → 换方案/看上次结果；
 *  - 同一 read_file 范围读 2 次 → 复用已读内容；
 *  - 首次编辑文件 → 提醒完成后验证（只跑相关测试）；
 *  - 工具调用累计 60 次 → 收束范围、准备收尾。
 *
 * 纯状态机（无 Electron/IO 依赖），service 在轨迹回调里喂记录。
 */
export interface ReminderEvent {
  kind: string
  text: string
}

export interface ReminderRecord {
  type?: string
  toolCallId?: string
  name?: string
  args?: unknown
  output?: string
  isError?: boolean
  [key: string]: unknown
}

const VERIFY_COMMAND_RE =
  /(?:\b(?:test|tests|tsc|eslint|build|lint|vitest|jest|pytest|mocha)\b|npm\s+(?:run\s+)?(?:test|build|lint|typecheck)|yarn\s+(?:test|build|lint)|pnpm\s+(?:test|build|lint)|go\s+test|cargo\s+test|node\s+\S*verify)/i
const MUTATING_TOOLS = new Set(['edit_file', 'write_file', 'delete_path'])

export class PathReminderTracker {
  private pending = new Map<string, { name: string; args: Record<string, unknown> }>()
  private zeroSearch = 0
  private mcpClicks = 0
  private totalToolCalls = 0
  private commandCounts = new Map<string, number>()
  private readCounts = new Map<string, number>()
  private editsSinceVerify = 0
  private sent = new Set<string>()
  /** 每任务最多发 6 条提醒（防刷屏） */
  static readonly MAX_REMINDERS = 6

  private emit(events: ReminderEvent[], kind: string, text: string): void {
    if (this.sent.has(kind) || this.sent.size >= PathReminderTracker.MAX_REMINDERS) return
    this.sent.add(kind)
    events.push({ kind, text })
  }

  onRecord(record: ReminderRecord): ReminderEvent[] {
    const events: ReminderEvent[] = []
    if (!record || typeof record !== 'object') return events
    if (record.type === 'tool_call') {
      const id = String(record.toolCallId ?? '')
      const name = String(record.name ?? '')
      const args =
        record.args && typeof record.args === 'object'
          ? (record.args as Record<string, unknown>)
          : {}
      if (id) this.pending.set(id, { name, args })
      this.totalToolCalls += 1
      if (this.totalToolCalls >= 60) {
        this.emit(
          events,
          'budget',
          '本任务工具调用已超过 60 次：收束范围、聚焦关键路径，别继续扩大探索，准备验证并收尾。'
        )
      }
      if (name.startsWith('mcp__') && /browser_click/i.test(name)) {
        this.mcpClicks += 1
        if (this.mcpClicks >= 8) {
          this.emit(
            events,
            'mcp-clicks',
            '已经用 MCP 浏览器点击 8 次：改用一次性验证脚本（或先停止手点），MCP 只用于快速查看/确认元素。'
          )
        }
      }
      return events
    }
    if (record.type !== 'tool_result') return events
    const id = String(record.toolCallId ?? '')
    const pending = id ? this.pending.get(id) : undefined
    if (id) this.pending.delete(id)
    const name = String(record.name ?? pending?.name ?? '')
    const args = pending?.args ?? {}
    const output = String(record.output ?? '')

    if (name === 'search_text') {
      const miss = output.includes('没有找到') || output.includes('扫描 0 个文件')
      if (miss) this.zeroSearch += 1
      else this.zeroSearch = 0
      if (this.zeroSearch >= 2) {
        this.emit(
          events,
          'search-empty',
          'search_text 连续没有命中：先确认 path 是目录/改用 read_file 或换更准确的关键词，别继续换相近词空搜。'
        )
      }
    } else {
      this.zeroSearch = 0
    }

    if (name === 'bash') {
      const command = typeof args.command === 'string' ? args.command.trim().replace(/\s+/g, ' ') : ''
      if (command) {
        const count = (this.commandCounts.get(command) ?? 0) + 1
        this.commandCounts.set(command, count)
        if (count >= 3) {
          const snippet = command.length > 60 ? `${command.slice(0, 60)}…` : command
          this.emit(
            events,
            `repeat-command:${command}`,
            `同一条 bash 命令已执行 ${count} 次（${snippet}）：先看上次输出或换方案，不要重复盲跑。`
          )
        }
        if (VERIFY_COMMAND_RE.test(command)) this.editsSinceVerify = 0
      }
    }

    if (name === 'read_file') {
      const path = typeof args.path === 'string' ? args.path : ''
      const offset = typeof args.offset === 'number' ? args.offset : 0
      const limit = typeof args.limit === 'number' ? args.limit : ''
      const key = `${path}|${offset}|${limit}`
      if (path) {
        const count = (this.readCounts.get(key) ?? 0) + 1
        this.readCounts.set(key, count)
        if (count >= 2) {
          this.emit(
            events,
            `repeat-read:${key}`,
            `同一范围已读过（${path} offset=${offset}${limit !== '' ? ` limit=${limit}` : ''}）：直接使用已读内容，别重复读取。`
          )
        }
      }
    }

    if (MUTATING_TOOLS.has(name)) {
      this.editsSinceVerify += 1
      if (this.editsSinceVerify === 1) {
        this.emit(
          events,
          'verify-reminder',
          '已修改文件：完成后记得按项目实际可用的测试/脚本验证相关改动（只跑相关测试，别反复跑全量）。'
        )
      }
    }
    return events
  }
}
