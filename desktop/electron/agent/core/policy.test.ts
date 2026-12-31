/**
 * 执行模式权限策略离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decideToolCall } from './policy'
import type { ExecutionMode } from '../types'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-policy-')))
const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-policy-out-')))
const outsideFile = path.join(outsideDir, 'a.txt')

function decide(
  mode: ExecutionMode,
  toolName: string,
  args: unknown
): ReturnType<typeof decideToolCall> {
  return decideToolCall({ mode, toolName, args, workspace: root })
}

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

async function main(): Promise<void> {
  check('读类工具四模式都放行', () => {
    for (const mode of ['standard', 'auto', 'full', 'plan'] as ExecutionMode[]) {
      assert.deepEqual(decide(mode, 'read_file', { path: outsideFile }), { action: 'allow' })
      assert.deepEqual(decide(mode, 'search_text', { query: 'x' }), { action: 'allow' })
      assert.deepEqual(decide(mode, 'ask_user', { question: 'q', options: ['a', 'b'] }), {
        action: 'allow'
      })
    }
  })

  check('标准：工作区内写/改/删免确认', () => {
    assert.deepEqual(decide('standard', 'write_file', { path: 'a.txt', content: 'x' }), {
      action: 'allow'
    })
    assert.deepEqual(decide('standard', 'edit_file', { path: 'a.txt' }), { action: 'allow' })
    assert.deepEqual(decide('standard', 'delete_path', { path: 'a.txt' }), { action: 'allow' })
  })

  check('标准：工作区外写/删要确认', () => {
    assert.equal(decide('standard', 'write_file', { path: outsideFile }).action, 'confirm')
    assert.equal(decide('standard', 'edit_file', { path: outsideFile }).action, 'confirm')
    assert.equal(decide('standard', 'delete_path', { path: outsideFile }).action, 'confirm')
  })

  check('自动：工作区外写/删需确认（2026-12-25 收紧）', () => {
    assert.equal(decide('auto', 'write_file', { path: outsideFile }).action, 'confirm')
    assert.equal(decide('auto', 'edit_file', { path: outsideFile }).action, 'confirm')
    assert.equal(decide('auto', 'delete_path', { path: outsideFile }).action, 'confirm')
    // 工作区内仍直接放行
    assert.deepEqual(decide('auto', 'write_file', { path: 'a.txt', content: 'x' }), {
      action: 'allow'
    })
  })

  check('全自动：工作区外写/删直接放行，危险命令直接拒绝不弹卡', () => {
    assert.deepEqual(decide('full', 'write_file', { path: outsideFile }), { action: 'allow' })
    assert.deepEqual(decide('full', 'delete_path', { path: outsideFile }), { action: 'allow' })
    assert.deepEqual(decide('full', 'bash', { command: 'npm test' }), { action: 'allow' })
    const danger = decide('full', 'bash', { command: 'rm -rf /' })
    assert.equal(danger.action, 'deny')
    const memory = decide('full', 'memory', { action: 'delete', name: 'x' })
    assert.deepEqual(memory, { action: 'allow' })
  })

  check('计划：写/改/删/命令一律拒绝', () => {
    for (const tool of ['write_file', 'edit_file', 'delete_path']) {
      assert.equal(decide('plan', tool, { path: 'a.txt' }).action, 'deny')
    }
    assert.equal(decide('plan', 'bash', { command: 'ls' }).action, 'deny')
  })

  check('bash：标准一律确认、自动只拦致命、全自动拒危险、计划拒绝', () => {
    assert.equal(decide('standard', 'bash', { command: 'ls' }).action, 'confirm')
    const safe = decide('auto', 'bash', { command: 'npm test' })
    assert.equal(safe.action, 'allow')
    const danger = decide('auto', 'bash', { command: 'format C:' })
    assert.equal(danger.action, 'confirm')
    assert.ok(danger.action === 'confirm' && danger.dangerous)
    assert.equal(decide('plan', 'bash', { command: 'npm test' }).action, 'deny')
  })

  check('提交类命令：自动/全自动也需确认（2026-12-30）', () => {
    for (const command of [
      'svn commit -m "x"',
      'svn merge ^/trunk',
      'git -C /tmp/a commit -m x',
      'git push'
    ]) {
      const auto = decide('auto', 'bash', { command })
      assert.equal(auto.action, 'confirm', `auto: ${command}`)
      assert.ok(auto.action === 'confirm' && !auto.dangerous)
      const full = decide('full', 'bash', { command })
      assert.equal(full.action, 'confirm', `full: ${command}`)
      assert.ok(full.action === 'confirm' && !full.dangerous)
      const std = decide('standard', 'bash', { command })
      assert.equal(std.action, 'confirm', `standard: ${command}`)
    }
    // 只读/普通版本库命令不受影响
    assert.deepEqual(decide('auto', 'bash', { command: 'svn status' }), { action: 'allow' })
    assert.deepEqual(decide('full', 'bash', { command: 'git log -1' }), { action: 'allow' })
  })

  check('bash 提权：自动需确认，全自动放行，沙箱不可用不额外确认', () => {    const sandbox = { enabled: true, available: true }
    const auto = (args: Record<string, unknown>) =>
      decideToolCall({
        mode: 'auto',
        toolName: 'bash',
        args: { command: 'npm install', ...args },
        workspace: root,
        sandbox
      })
    assert.equal(auto({}).action, 'allow')
    const net = auto({ network: true })
    assert.equal(net.action, 'confirm')
    assert.ok(net.action === 'confirm' && !net.dangerous)
    const outside = auto({ outside: true })
    assert.equal(outside.action, 'confirm')
    // 全自动：提权直接放行
    const full = decideToolCall({
      mode: 'full',
      toolName: 'bash',
      args: { command: 'npm install', outside: true },
      workspace: root,
      sandbox
    })
    assert.deepEqual(full, { action: 'allow' })
    // 沙箱不可用：本来就在宿主执行，不需要额外确认
    const degraded = decideToolCall({
      mode: 'auto',
      toolName: 'bash',
      args: { command: 'npm install', outside: true },
      workspace: root,
      sandbox: { enabled: true, available: false }
    })
    assert.deepEqual(degraded, { action: 'allow' })
  })

  check('系统目录：所有模式都拒绝', () => {
    const systemRoot = process.env.SystemRoot ?? process.env.windir ?? '/etc'
    const target = path.join(systemRoot, 'pet-policy-test.txt')
    for (const mode of ['standard', 'auto', 'full', 'plan'] as ExecutionMode[]) {
      assert.equal(decide(mode, 'write_file', { path: target }).action, 'deny')
    }
  })

  check('删除工作区根与包含工作区的上级目录：拒绝', () => {
    assert.equal(decide('auto', 'delete_path', { path: '.' }).action, 'deny')
    assert.equal(decide('auto', 'delete_path', { path: path.dirname(root) }).action, 'deny')
  })

  check('非法路径与未知工具：拒绝', () => {
    assert.equal(decide('standard', 'write_file', { path: '\\\\server\\share\\a' }).action, 'deny')
    assert.equal(decide('standard', 'write_file', { path: 'a\0b' }).action, 'deny')
    assert.equal(decide('standard', 'unknown_tool', {}).action, 'deny')
  })

  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(outsideDir, { recursive: true, force: true })
  console.log('policy.test 全部通过')
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
