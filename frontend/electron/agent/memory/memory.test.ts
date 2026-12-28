/**
 * 任务模式长期记忆离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-memory
 *
 * 覆盖：全局/项目隔离、索引重建、同名更新、名称校验、损坏容错、
 * system 提示注入块、设置页分组列表、memory 工具行为、权限策略。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  buildMemoryIndexBlock,
  deleteMemory,
  deleteMemoryFileAt,
  deleteProjectMemoryDir,
  ensureProjectDir,
  globalMemoryDir,
  listAllMemoryGroups,
  listMemories,
  normalizeMemoryName,
  projectMemoryDir,
  readMemory,
  saveMemory
} from './memory'
import { createTools } from '../tools'
import { decideToolCall } from '../core/policy'
import type { ExecutionMode } from '../types'

const userData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-')))
const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-ws-')))
const otherWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-ws2-')))

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok - ${name}`))
    .catch((err) => {
      console.error(`FAIL - ${name}`)
      throw err
    })
}

async function main(): Promise<void> {
  await check('名称为空/非法/与索引冲突时拒绝', () => {
    assert.throws(() => normalizeMemoryName(''))
    assert.throws(() => normalizeMemoryName('   '))
    assert.throws(() => normalizeMemoryName('///'))
    assert.throws(() => normalizeMemoryName('memory'))
    assert.throws(() => normalizeMemoryName('MEMORY'))
    assert.throws(() => normalizeMemoryName('a'.repeat(61)))
    assert.equal(normalizeMemoryName('代码风格'), '代码风格')
    assert.equal(normalizeMemoryName('a/b\\c'), 'a-b-c')
    assert.equal(normalizeMemoryName('../evil'), '-evil')
  })

  await check('保存全局/项目记忆并重建索引', () => {
    const globalDir = globalMemoryDir(userData)
    const projectDir = ensureProjectDir(userData, workspace)
    saveMemory(globalDir, {
      name: '代码风格',
      description: '用户偏好中文注释',
      type: 'user',
      content: '所有注释用中文，不要用英文注释。'
    })
    saveMemory(projectDir, {
      name: 'api-base-url',
      description: '后端内部端点走 127.0.0.1',
      type: 'project',
      content: '主进程通过 /internal 端点访问后端。'
    })
    assert.equal(listMemories(globalDir).length, 1)
    assert.equal(listMemories(projectDir).length, 1)
    const index = fs.readFileSync(path.join(globalDir, 'MEMORY.md'), 'utf8')
    assert.ok(index.includes('- [代码风格](代码风格.md) — 用户偏好中文注释'))
    const file = fs.readFileSync(path.join(projectDir, 'api-base-url.md'), 'utf8')
    assert.ok(file.startsWith('---\n'))
    assert.ok(file.includes('type: project'))
    assert.ok(file.includes('主进程通过 /internal 端点访问后端。'))
  })

  await check('同名保存为更新（保留 created、不产生重复文件）', () => {
    const dir = globalMemoryDir(userData)
    const before = listMemories(dir)[0]
    const updated = saveMemory(dir, {
      name: '代码风格',
      description: '更新后的摘要',
      type: 'user',
      content: '新的正文'
    })
    assert.equal(updated.created, before.created)
    assert.equal(listMemories(dir).length, 1)
    const read = readMemory(dir, '代码风格')
    assert.ok(read)
    assert.equal(read.content, '新的正文')
    assert.equal(read.entry.description, '更新后的摘要')
  })

  await check('全局/项目互相隔离；项目目录按工作区区分', () => {
    const ws1Dir = projectMemoryDir(userData, workspace)
    const ws2Dir = projectMemoryDir(userData, otherWorkspace)
    assert.notEqual(ws1Dir, ws2Dir)
    assert.equal(readMemory(globalMemoryDir(userData), 'api-base-url'), null)
    assert.equal(readMemory(ws1Dir, 'api-base-url')?.content, '主进程通过 /internal 端点访问后端。')
    assert.equal(readMemory(ws2Dir, 'api-base-url'), null)
  })

  await check('删除记忆并同步索引；不存在返回 null', () => {
    const dir = globalMemoryDir(userData)
    saveMemory(dir, { name: 'temp', description: '临时', type: 'reference', content: 'x' })
    assert.equal(listMemories(dir).length, 2)
    const deleted = deleteMemory(dir, 'temp')
    assert.ok(deleted)
    assert.equal(listMemories(dir).length, 1)
    const index = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')
    assert.ok(!index.includes('temp'))
    assert.equal(deleteMemory(dir, 'temp'), null)
  })

  await check('无 frontmatter 的 md 文件容错读取', () => {
    const dir = globalMemoryDir(userData)
    fs.writeFileSync(path.join(dir, 'plain.md'), '只有正文没有 frontmatter')
    const entries = listMemories(dir)
    const plain = entries.find((entry) => entry.name === 'plain')
    assert.ok(plain)
    assert.equal(readMemory(dir, 'plain')?.content, '只有正文没有 frontmatter')
    fs.unlinkSync(path.join(dir, 'plain.md'))
    const after = listMemories(dir)
    assert.ok(!after.some((entry) => entry.name === 'plain'))
  })

  await check('注入块：空时为空串；有记忆时含全局与项目索引', () => {
    const emptyData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-empty-')))
    assert.equal(buildMemoryIndexBlock(emptyData, workspace), '')
    const block = buildMemoryIndexBlock(userData, workspace)
    assert.ok(block.includes('### 全局（scope=user）'))
    assert.ok(block.includes('### 当前项目（scope=project）'))
    assert.ok(block.includes('[代码风格](代码风格.md) — 更新后的摘要'))
    assert.ok(block.includes('[api-base-url](api-base-url.md)'))
    // 正文不注入索引块
    assert.ok(!block.includes('主进程通过 /internal 端点访问后端。'))
  })

  await check('设置页分组列表：全局 + 所有项目', () => {
    saveMemory(ensureProjectDir(userData, otherWorkspace), {
      name: 'ws2-note',
      description: '另一个项目',
      type: 'project',
      content: 'x'
    })
    const groups = listAllMemoryGroups(userData)
    assert.equal(groups[0].scope, 'user')
    assert.equal(groups[0].items.length, 1)
    const projectGroups = groups.filter((group) => group.scope === 'project')
    assert.equal(projectGroups.length, 2)
    const ws1 = projectGroups.find((group) => group.workspace === workspace)
    assert.ok(ws1)
    assert.equal(ws1.items[0].name, 'api-base-url')
    assert.ok(fs.existsSync(ws1.items[0].path))
  })

  await check('设置页删除：记忆文件/项目目录校验与清理', () => {
    const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-del-')))
    const wsA = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-del-ws-')))
    try {
      const wsDir = ensureProjectDir(data, wsA)
      saveMemory(wsDir, {
        name: 'note-a',
        description: 'tmp',
        type: 'reference',
        content: 'x'
      })
      const filePath = listMemories(wsDir)[0].path
      // 越界路径 / 索引文件拒绝
      assert.equal(deleteMemoryFileAt(data, '/etc/passwd').ok, false)
      assert.equal(
        deleteMemoryFileAt(data, path.join(wsDir, 'MEMORY.md')).ok,
        false
      )
      // 删除单个记忆文件并重建索引
      assert.equal(deleteMemoryFileAt(data, filePath).ok, true)
      assert.equal(fs.existsSync(filePath), false)
      assert.ok(
        !fs
          .readFileSync(path.join(wsDir, 'MEMORY.md'), 'utf8')
          .includes('note-a')
      )
      // 整个项目删除：拒绝非项目目录，允许 projects/<id>
      assert.equal(deleteProjectMemoryDir(data, globalMemoryDir(data)).ok, false)
      assert.equal(deleteProjectMemoryDir(data, wsDir).ok, true)
      assert.equal(fs.existsSync(wsDir), false)
    } finally {
      fs.rmSync(data, { recursive: true, force: true })
      fs.rmSync(wsA, { recursive: true, force: true })
    }
  })

  await check('memory 工具：save / list / read / delete', async () => {
    const toolData = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-mem-tool-')))
    const tools = createTools({
      workspace,
      onTodo: () => undefined,
      memoryBaseDir: toolData
    }) as AgentTool[]
    const memory = tools.find((tool) => tool.name === 'memory')
    assert.ok(memory)
    const exec = async (params: unknown): Promise<string> => {
      const result = await memory.execute('t', params, undefined, undefined)
      return result.content
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n')
    }
    assert.ok((await exec({ action: 'list' })).includes('还没有任何记忆'))
    const saved = await exec({
      action: 'save',
      scope: 'project',
      name: '约定',
      description: '提交前先跑测试',
      type: 'feedback',
      content: '改动后必须跑 npm test'
    })
    assert.ok(saved.includes('已记住（当前项目）：约定'))
    assert.ok((await exec({ action: 'list' })).includes('约定：提交前先跑测试'))
    const read = await exec({ action: 'read', name: '约定' })
    assert.ok(read.includes('改动后必须跑 npm test'))
    const removed = await exec({ action: 'delete', scope: 'project', name: '约定' })
    assert.ok(removed.includes('已删除记忆（当前项目）：约定'))
    await assert.rejects(() => exec({ action: 'read', name: '约定' }))
    await assert.rejects(() => exec({ action: 'save', scope: 'project', name: 'x', content: '' }))
  })

  await check('权限策略：读/列放行；计划禁写删；标准删除需确认；自动放行', () => {
    const decide = (mode: ExecutionMode, args: unknown) =>
      decideToolCall({ mode, toolName: 'memory', args, workspace })
    for (const mode of ['standard', 'auto', 'plan'] as ExecutionMode[]) {
      assert.deepEqual(decide(mode, { action: 'list' }), { action: 'allow' })
      assert.deepEqual(decide(mode, { action: 'read', name: 'x' }), { action: 'allow' })
    }
    assert.equal(decide('plan', { action: 'save', scope: 'user', name: 'x' }).action, 'deny')
    assert.equal(decide('plan', { action: 'delete', scope: 'user', name: 'x' }).action, 'deny')
    assert.equal(decide('standard', { action: 'save', scope: 'user', name: 'x' }).action, 'allow')
    assert.equal(decide('standard', { action: 'delete', scope: 'user', name: 'x' }).action, 'confirm')
    assert.equal(decide('auto', { action: 'save', scope: 'user', name: 'x' }).action, 'allow')
    assert.equal(decide('auto', { action: 'delete', scope: 'user', name: 'x' }).action, 'allow')
  })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
