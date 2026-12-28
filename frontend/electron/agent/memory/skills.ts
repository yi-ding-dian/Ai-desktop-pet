/**
 * 任务模式技能（skills，2026-12-28）：可复用的做事方法/检查单，按需加载（渐进披露）。
 *
 * 来源与优先级（同名后者覆盖前者）：
 *  - 内置（builtin）：随应用发布（ui-verify / grill-review / debugging）
 *  - 用户级：<userData>/skills/<name>/SKILL.md
 *  - 项目级：<workspace>/.pet/skills/<name>/SKILL.md
 * 格式：SKILL.md 顶部 --- frontmatter（name / description 单行）--- 正文。
 * 安全：只读文本、不执行脚本；不跟随符号链接、不越出工作区/userData；正文上限 32KB。
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { join } from 'node:path'
import { isInsideRoot, resolveWorkspace } from '../workspace/workspace'

export type SkillSource = 'builtin' | 'user' | 'project'

export interface SkillMeta {
  name: string
  description: string
  source: SkillSource
}

export interface SkillEntry extends SkillMeta {
  body: string
}

/** 单个技能正文上限（字节） */
export const MAX_SKILL_BYTES = 32 * 1024
/** 索引里 description 最大长度 */
const MAX_DESCRIPTION_CHARS = 120
/** 技能名允许字符（字母/数字/下划线/连字符/中文等） */
const SKILL_NAME_RE = /^[\p{L}\p{N}_-]{1,40}$/u

const UI_VERIFY_BODY = `# 界面 / 页面 / 交互改动的浏览器验证

按下面顺序验证关键路径，不要停在「看起来没问题」：
1. 先看项目有没有现成的 e2e/浏览器测试或验证脚本，优先复用它的启动方式与断言写法。
2. 没有现成的就写一个尽量小的临时验证脚本，一次跑完关键断言：
   - 用项目已安装的 playwright + 本机 chromium；默认浏览器路径找不到时，按项目 e2e 测试里查找 chromium 的方式指定 executablePath；
   - 验证后清理临时文件与启动的服务。
3. mcp__ 开头的浏览器 MCP 工具只用于快速查看页面/确认元素：
   - 不要用 MCP 一步步手工点完整个流程，也不要手工点一遍再写脚本重复验证；
   - MCP 截图/输出可能只返回标记，不要猜文件保存路径去 read_file。
4. 临时脚本先探测页面/选择器就绪再跑完整断言，避免反复等超时。
5. 自己启动的验证服务用完用 kill 进程停止，不要用 shutdown/reboot 类命令（会被危险命令策略拦截）。
6. 环境确实起不了浏览器就如实说明，不要卡住，也不要用它当借口跳过单测/构建。`

const GRILL_REVIEW_BODY = `# 严格评审（用户明确要求评审）

先不要直接认同或只给温和建议，按下面审视当前方案/计划：
- 逐项质询：目标是否明确、隐含假设、边界条件、替代方案、失败与回滚、验收标准；
- 指出反例与最可能出错的地方；对拿不准的取舍列出必须由用户拍板的问题（优先用 ask_user，2–4 个选项并把推荐项放第一位）；
- 最后输出修订后的计划（目标 / 改动 / 验证 / 风险），并单列「假设 / 风险 / 反例」。`

const DEBUGGING_BODY = `# 报错 / 反复失败的排查流程

1. 先读原始报错与上下文（堆栈、命令退出码、日志相关行），不要凭经验直接改。
2. 定位触发点：用最小范围复现（单测 / 最小命令 / 最小脚本），确认原因再动手。
3. 一次只改一个原因；改完立刻用相关测试或最小复现验证，不要反复盲试同一命令。
4. 同一方案失败两次就停下来换思路，或向用户说明阻塞点。
5. 完成后说明根因、改动与验证结果。`

export const BUILTIN_SKILLS: SkillEntry[] = [
  {
    name: 'ui-verify',
    description: '界面/页面/交互改动的浏览器验证流程（复用 e2e、最小脚本一次断言、MCP 只查看）',
    source: 'builtin',
    body: UI_VERIFY_BODY
  },
  {
    name: 'grill-review',
    description: '严格评审方案/计划：质询假设、边界、替代方案、风险，给出修订计划',
    source: 'builtin',
    body: GRILL_REVIEW_BODY
  },
  {
    name: 'debugging',
    description: '报错/反复失败的排查流程：读原始错误、最小复现、一次改一个原因',
    source: 'builtin',
    body: DEBUGGING_BODY
  }
]

export function isValidSkillName(raw: unknown): raw is string {
  return typeof raw === 'string' && SKILL_NAME_RE.test(raw.trim())
}

/** 解析 SKILL.md：返回 frontmatter 的 name/description 与正文；缺 description 或格式坏返回 null */
export function parseSkillFile(
  text: string,
  fallbackName = ''
): { name: string; description: string; body: string } | null {
  const clean = (text ?? '').replace(/^﻿/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(clean)
  if (!match) return null
  const meta: Record<string, string> = {}
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!m) continue
    let value = m[2].trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    meta[m[1].toLowerCase()] = value
  }
  const name = (meta.name || fallbackName || '').trim()
  const description = (meta.description || '').trim()
  if (!isValidSkillName(name) || !description) return null
  return { name, description, body: match[2].trim() }
}

/** 读取某目录下全部 <name>/SKILL.md（跳过符号链接与超限文件） */
function scanSkillsDir(
  dir: string,
  source: SkillSource,
  projectRoot?: string
): SkillEntry[] {
  let realDir: string
  try {
    realDir = realpathSync(dir)
  } catch {
    return []
  }
  if (projectRoot && !isInsideRoot(projectRoot, realDir)) return []
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(realDir, { withFileTypes: true }) as import('node:fs').Dirent[]
  } catch {
    return []
  }
  const out: SkillEntry[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const file = join(realDir, entry.name, 'SKILL.md')
    try {
      const info = lstatSync(file)
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_SKILL_BYTES) continue
      const text = readFileSync(file, 'utf8')
      if (text.includes('\0')) continue
      const parsed = parseSkillFile(text, entry.name)
      if (!parsed) continue
      out.push({
        name: parsed.name,
        description: parsed.description.slice(0, MAX_DESCRIPTION_CHARS),
        source,
        body: parsed.body
      })
    } catch {
      /* 单个技能损坏：跳过 */
    }
  }
  return out
}

/** 列出全部可用技能（builtin < user < project，同名后者覆盖） */
export function listSkillEntries(
  workspace: string | null | undefined,
  userDataDir: string
): SkillEntry[] {
  const map = new Map<string, SkillEntry>()
  const put = (entry: SkillEntry): void => {
    const key = entry.name.toLowerCase()
    if (!map.has(key)) {
      map.set(key, entry)
      return
    }
    // 同名覆盖：只允许更高优先级覆盖低优先级（按调用顺序 user 覆盖 builtin、project 覆盖 user）
    const order: Record<SkillSource, number> = { builtin: 0, user: 1, project: 2 }
    const prev = map.get(key) as SkillEntry
    if (order[entry.source] >= order[prev.source]) map.set(key, entry)
  }
  for (const item of BUILTIN_SKILLS) put(item)
  if (userDataDir) {
    for (const item of scanSkillsDir(join(userDataDir, 'skills'), 'user')) put(item)
  }
  if (workspace) {
    try {
      const root = resolveWorkspace(workspace)
      const dir = join(root, '.pet', 'skills')
      if (existsSync(dir)) {
        for (const item of scanSkillsDir(dir, 'project', root)) put(item)
      }
    } catch {
      /* 工作区不可用：忽略项目技能 */
    }
  }
  return [...map.values()]
}

/** 只取索引信息（不含正文） */
export function listAvailableSkills(
  workspace: string | null | undefined,
  userDataDir: string
): SkillMeta[] {
  return listSkillEntries(workspace, userDataDir).map(({ name, description, source }) => ({
    name,
    description,
    source
  }))
}

/** 按名字加载技能（返回最高优先级来源的正文）；不存在/名字非法返回 null */
export function loadSkillByName(
  rawName: string,
  workspace: string | null | undefined,
  userDataDir: string
): SkillEntry | null {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!isValidSkillName(name)) return null
  const lower = name.toLowerCase()
  return (
    listSkillEntries(workspace, userDataDir).find((item) => item.name.toLowerCase() === lower) ?? null
  )
}

/** 系统提示里的技能索引块（一行一个，描述已截断） */
export function buildSkillsIndexBlock(skills: readonly SkillMeta[]): string {
  if (skills.length === 0) return ''
  const label: Record<SkillSource, string> = {
    builtin: '内置',
    user: '用户',
    project: '项目'
  }
  return skills
    .map(
      (item) =>
        `- ${item.name}（${label[item.source]}）：${item.description.slice(0, MAX_DESCRIPTION_CHARS)}`
    )
    .join('\n')
}

/** 从用户消息中提取显式 `/技能名`（匹配到哪些交给调用方按可用技能过滤） */
export function extractSlashSkillNames(text: string): string[] {
  const out: string[] = []
  const re = /(?:^|[\s，,。；;：:])\/([\p{L}\p{N}_-]{1,40})(?=$|[\s，,。；;：:])/gu
  for (const match of (text ?? '').matchAll(re)) {
    const name = match[1]
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}
