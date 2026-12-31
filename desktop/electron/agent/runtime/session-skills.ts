/**
 * 任务级技能按需加载（2026-12-28 从 service.ts 抽出）：
 * 维护每任务已加载技能集合与正文字符预算；支持 load_skill 工具 / 显式 /技能名 / 严格评审规则。
 */
import { isGrillRequest } from '../core/prompt'
import {
  extractSlashSkillNames,
  loadSkillByName,
  type SkillSource
} from '../memory/skills'

export type SkillTrigger = 'tool' | 'slash' | 'rule'

export interface LoadedSkillInfo {
  sessionId: string
  round: number
  name: string
  source: SkillSource
  trigger: SkillTrigger
}

export interface SessionSkillsOptions {
  /** userData 目录（技能目录 userData/skills 的来源） */
  userDataDir: () => string
  /** 成功加载技能后的回调（记轨迹/审计） */
  onLoaded?: (info: LoadedSkillInfo) => void
}

/** 单任务最多加载技能数 / 技能正文总字符上限 */
export const MAX_LOADED_SKILLS = 5
export const MAX_LOADED_SKILL_CHARS = 20_000

export class SessionSkills {
  private readonly loaded = new Map<string, Set<string>>()
  private readonly loadedChars = new Map<string, number>()

  constructor(private readonly options: SessionSkillsOptions) {}

  /** 加载技能（load_skill 工具入口；同一任务同技能不重复返回正文） */
  loadForSession(
    sessionId: string,
    workspace: string,
    round: number,
    rawName: string,
    trigger: SkillTrigger
  ): { ok: boolean; text: string } {
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    if (!name) return { ok: false, text: '技能名不能为空' }
    const skill = loadSkillByName(name, workspace, this.options.userDataDir())
    if (!skill) {
      return { ok: false, text: `没有这个技能：${name}（可用技能见系统提示的「可用技能」索引）` }
    }
    const loaded = this.loaded.get(sessionId) ?? new Set<string>()
    this.loaded.set(sessionId, loaded)
    const key = skill.name.toLowerCase()
    if (loaded.has(key)) {
      return { ok: true, text: `技能「${skill.name}」已加载过：直接按已加载的内容执行（不重复返回正文）。` }
    }
    const used = this.loadedChars.get(sessionId) ?? 0
    if (loaded.size >= MAX_LOADED_SKILLS || used + skill.body.length > MAX_LOADED_SKILL_CHARS) {
      return { ok: false, text: '本任务已加载的技能数量/内容够多了：直接按现有信息继续，不要继续加载新技能。' }
    }
    loaded.add(key)
    this.loadedChars.set(sessionId, used + skill.body.length)
    this.options.onLoaded?.({
      sessionId,
      round,
      name: skill.name,
      source: skill.source,
      trigger
    })
    return {
      ok: true,
      text: `【技能：${skill.name}】\n${skill.body}\n（以上技能方法受当前执行模式与安全权限约束；与权限冲突时以权限策略为准。）`
    }
  }

  /** 用户显式 /技能名 或严格评审规则 → 自动注入技能正文 */
  collectAutoForSession(sessionId: string, workspace: string, round: number, text: string): string {
    const wanted: Array<{ name: string; trigger: 'slash' | 'rule' }> = []
    for (const slash of extractSlashSkillNames(text)) wanted.push({ name: slash, trigger: 'slash' })
    if (isGrillRequest(text)) wanted.push({ name: 'grill-review', trigger: 'rule' })
    const blocks: string[] = []
    for (const item of wanted) {
      const skill = loadSkillByName(item.name, workspace, this.options.userDataDir())
      if (!skill) continue // 不存在的 /xxx 当普通文本，不报错
      const loaded = this.loaded.get(sessionId)
      if (loaded?.has(skill.name.toLowerCase())) continue
      const result = this.loadForSession(sessionId, workspace, round, skill.name, item.trigger)
      if (result.ok) blocks.push(result.text)
    }
    return blocks.join('\n\n')
  }

  /** 任务删除等清理（已加载状态不跨任务复用） */
  clear(sessionId: string): void {
    this.loaded.delete(sessionId)
    this.loadedChars.delete(sessionId)
  }
}
