/** 加载技能工具（load_skill，2026-12-28）：按需加载技能索引里的完整说明（只读）。 */
import { Type } from 'typebox'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { ok, type ToolContext } from './common'

export function createLoadSkillTool(ctx: ToolContext): AgentTool {
  const tool: AgentTool = {
    name: 'load_skill',
    label: '加载技能',
    description:
      '加载技能索引（系统提示「可用技能」）里某个技能的完整说明（只读）。需要某类做事方法时先看索引再调用；同一任务已加载过的技能不会重复返回正文。',
    parameters: Type.Object({
      name: Type.String({ description: '技能名（见系统提示里的可用技能索引）' })
    }),
    executionMode: 'parallel',
    execute: async (_id, params) => {
      const name = String((params as { name?: unknown }).name ?? '').trim()
      if (!name) throw new Error('技能名不能为空')
      if (!ctx.loadSkill) throw new Error('技能功能不可用')
      const result = await ctx.loadSkill(name)
      if (!result.ok) throw new Error(result.text)
      return ok(result.text)
    }
  }
  return tool
}
