/**
 * 长期记忆工具（2026-12-24）：list / read / save / delete。
 *
 * 存储与索引在 ../memory.ts（文件式，全局 + 项目两级）；
 * 什么时候写由模型自行判断 + 用户自然语言「记住」触发（规则写在 prompt.ts）。
 */
import { Type } from 'typebox'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  deleteMemory,
  ensureProjectDir,
  globalMemoryDir,
  listMemories,
  projectMemoryDir,
  readMemory,
  saveMemory
} from '../memory/memory'
import { ok, type ToolContext } from './common'
import type { MemoryScope } from '../types'

function parseScope(raw: unknown, required: boolean): MemoryScope | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) {
    if (required) throw new Error('scope 必填：user（全局）或 project（当前项目）')
    return null
  }
  if (text === 'user' || text === 'global') return 'user'
  if (text === 'project') return 'project'
  throw new Error('scope 只能是 user（全局）或 project（当前项目）')
}

export function createMemoryTool(ctx: ToolContext): AgentTool {
  const baseDir = (): string => {
    if (!ctx.memoryBaseDir) throw new Error('记忆目录未配置，无法读写记忆')
    return ctx.memoryBaseDir
  }
  const dirOf = (scope: MemoryScope, forWrite: boolean): string => {
    if (scope === 'user') return globalMemoryDir(baseDir())
    return forWrite
      ? ensureProjectDir(baseDir(), ctx.workspace)
      : projectMemoryDir(baseDir(), ctx.workspace)
  }

  const memory: AgentTool = {
    name: 'memory',
    executionMode: 'sequential',
    label: '长期记忆',
    description:
      '跨任务的长期记忆（全局 + 当前项目，文件式保存）。' +
      'action=list 查看全部记忆索引；action=read 读某条正文；' +
      'action=save 新建或覆盖一条（scope=user 存用户偏好/习惯，scope=project 存当前项目的约定/踩坑/背景）；' +
      'action=delete 删除一条。保存前先 list 看有没有重复，有旧的就同名 save 更新。' +
      '只在用户明确说“记住”或出现非显而易见、以后仍有用的事实时保存；' +
      '不要保存代码里一眼能看出的事实、一次性信息、密钥/密码/Token。',
    parameters: Type.Object({
      action: Type.String({ description: 'list / read / save / delete' }),
      scope: Type.Optional(
        Type.String({ description: 'user（全局）/ project（当前项目）；save、delete 必填' })
      ),
      name: Type.Optional(
        Type.String({ description: '记忆名称（简短可读，如 代码风格 / api-base-url）' })
      ),
      description: Type.Optional(
        Type.String({ description: '一句话摘要（save 用；会注入索引与前缀）' })
      ),
      type: Type.Optional(
        Type.String({
          description: 'user（偏好）/ feedback（用户纠正）/ project（项目背景）/ reference（外部资源）'
        })
      ),
      content: Type.Optional(Type.String({ description: '记忆正文（save 必填）' }))
    }),
    execute: async (_id, params) => {
      const p = params as {
        action?: string
        scope?: string
        name?: string
        description?: string
        type?: string
        content?: string
      }
      const action = String(p.action ?? '').trim().toLowerCase()

      if (action === 'list') {
        const scope = parseScope(p.scope, false)
        const sections: string[] = []
        const addSection = (label: string, dir: string): void => {
          const entries = listMemories(dir)
          if (entries.length === 0) {
            sections.push(`### ${label}\n（暂无）`)
            return
          }
          sections.push(
            `### ${label}\n` +
              entries
                .map((entry) =>
                  entry.description ? `- ${entry.name}：${entry.description}` : `- ${entry.name}`
                )
                .join('\n')
          )
        }
        if (scope !== 'project') addSection('全局（scope=user）', dirOf('user', false))
        if (scope !== 'user') addSection('当前项目（scope=project）', dirOf('project', false))
        const entries = listMemories(dirOf('user', false)).length + listMemories(dirOf('project', false)).length
        if (entries === 0) return ok('还没有任何记忆。')
        return ok(sections.join('\n\n'))
      }

      if (action === 'read') {
        const name = String(p.name ?? '').trim()
        if (!name) throw new Error('read 需要提供 name')
        const scope = parseScope(p.scope, false)
        const scopes: MemoryScope[] = scope ? [scope] : ['project', 'user']
        for (const item of scopes) {
          const found = readMemory(dirOf(item, false), name)
          if (!found) continue
          const label = item === 'user' ? '全局' : '当前项目'
          const head = [`# ${found.entry.name}（${label} / ${found.entry.type}）`]
          if (found.entry.description) head.push(`摘要：${found.entry.description}`)
          if (found.entry.updated) head.push(`更新：${found.entry.updated}`)
          return ok(`${head.join('\n')}\n\n${found.content}`)
        }
        throw new Error(`没有找到记忆「${name}」`)
      }

      if (action === 'save') {
        const scope = parseScope(p.scope, true) as MemoryScope
        const name = String(p.name ?? '').trim()
        if (!name) throw new Error('save 需要提供 name')
        const content = String(p.content ?? '')
        if (!content.trim()) throw new Error('save 需要提供 content')
        const entry = saveMemory(dirOf(scope, true), {
          name,
          description: p.description,
          type: p.type,
          content
        })
        const label = scope === 'user' ? '全局' : '当前项目'
        return ok(
          `已记住（${label}）：${entry.name}${entry.description ? ` — ${entry.description}` : ''}\n文件：${entry.path}`
        )
      }

      if (action === 'delete') {
        const scope = parseScope(p.scope, true) as MemoryScope
        const name = String(p.name ?? '').trim()
        if (!name) throw new Error('delete 需要提供 name')
        const deleted = deleteMemory(dirOf(scope, true), name)
        if (!deleted) {
          throw new Error(`没有找到记忆「${name}」（${scope === 'user' ? '全局' : '当前项目'}）`)
        }
        return ok(`已删除记忆（${scope === 'user' ? '全局' : '当前项目'}）：${deleted.name}`)
      }

      throw new Error(`未知 action：${action || '（空）'}（可用：list / read / save / delete）`)
    }
  }
  return memory
}
