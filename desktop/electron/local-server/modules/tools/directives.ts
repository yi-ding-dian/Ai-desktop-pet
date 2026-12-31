/**
 * 内置指令词表（对齐 Python 端 modules/tools/directives.py）：快通道匹配 + 提醒强制工具判定。
 */

const DIRECTIVES: Array<[RegExp, string]> = [
  [/打开设置|设置面板/, 'open_settings'],
  [/打开工作模式|打开工作台|进入工作模式/, 'open_work']
]

const REMINDER_ACTION = /提醒我|提醒一下|到.{0,6}提醒|叫我|记得.{0,8}(?:提醒|叫我)/
const REMINDER_TIME =
  /(?:\d|[零一二三四五六七八九十两半]+)\s*(?:点|分钟|分|小时|天)|\d{1,2}[:：]\d{2}/

export function matchDirective(text: string): string | null {
  for (const [pattern, toolName] of DIRECTIVES) {
    if (pattern.test(text)) return toolName
  }
  return null
}

export function matchForcedTool(text: string): string | null {
  const content = (text || '').trim()
  if (!content) return null
  if (REMINDER_ACTION.test(content) && REMINDER_TIME.test(content)) return 'create_reminder'
  return null
}
