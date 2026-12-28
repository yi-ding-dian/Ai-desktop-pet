/** 任务对话记录落盘 / 裁剪离线自测：npm run test:agent-transcript */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { buildAgent, thinkingLevelsForModel } from '../core/pi'
import {
  deleteTranscript,
  hasTranscript,
  loadTranscript,
  pruneTranscripts,
  sanitizeMessages,
  saveTranscript,
  trimMessages
} from './transcript'

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

const system = (text: string): AgentMessage =>
  ({ role: 'system', content: text, timestamp: 1 }) as unknown as AgentMessage
const user = (text: string): AgentMessage =>
  ({ role: 'user', content: [{ type: 'text', text }], timestamp: 2 }) as unknown as AgentMessage
const assistant = (content: unknown[]): AgentMessage =>
  ({ role: 'assistant', content, timestamp: 3 }) as unknown as AgentMessage
const toolResult = (id: string, content: unknown[]): AgentMessage =>
  ({ role: 'toolResult', toolCallId: id, toolName: 'read_file', content, isError: false, timestamp: 4 }) as unknown as AgentMessage

function main(): void {
  const dir = mkdtempSync(join(tmpdir(), 'pet-transcript-'))
  try {
    check('装配：历史追加在新 system 之后（不覆盖当天提示词）', () => {
      const built = buildAgent({
        apiKey: 'test-key',
        baseUrl: '',
        model: 'deepseek-chat',
        mode: 'standard',
        tools: [],
        beforeToolCall: async () => undefined,
        history: [user('历史问题'), assistant([{ type: 'text', text: '历史回答' }])]
      })
      const messages = built.agent.state.messages
      assert.equal(messages[0].role, 'system')
      assert.equal(messages[1].role, 'user')
      assert.equal(messages[2].role, 'assistant')
    })

    check('思考强度：按模型过滤支持档位', () => {
      assert.deepEqual(thinkingLevelsForModel('deepseek-flash'), ['low', 'high', 'max'])
      assert.deepEqual(thinkingLevelsForModel('deepseek-v4-pro'), ['high', 'max'])
      // 未知模型按官方模板（Flash）取
      assert.deepEqual(thinkingLevelsForModel('my-custom'), ['low', 'high', 'max'])
    })

    check('装配：思考强度传入 Agent 初始状态', () => {
      const built = buildAgent({
        apiKey: 'test-key',
        baseUrl: '',
        model: 'deepseek-flash',
        mode: 'standard',
        thinkingLevel: 'low',
        tools: [],
        beforeToolCall: async () => undefined
      })
      assert.equal(built.agent.state.thinkingLevel, 'low')
    })

    check('保存/读取：开头的 system 不落盘，装配时按当天配置重建', () => {
      const result = saveTranscript(
        't1',
        [
          system('旧的系统提示'),
          user('你好'),
          assistant([{ type: 'text', text: '在' }])
        ],
        '概要',
        dir
      )
      assert.equal(result.saved, true)
      const loaded = loadTranscript('t1', dir)
      assert.ok(loaded)
      assert.equal(loaded.length, 2)
      assert.equal(loaded[0].role, 'user')
      assert.equal(loaded[1].role, 'assistant')
    })

    check('原样保存：思考/图片/长工具结果/长参数读回完全一致（大字段落资源文件）', () => {
      const longArg = 'x'.repeat(5_000)
      const longResult = 'y'.repeat(20_000)
      const imageData = 'B'.repeat(3_000)
      const messages = [
        system('提示'),
        user('看图'),
        assistant([
          { type: 'thinking', thinking: '内部推理'.repeat(1000) },
          { type: 'text', text: '我看看' },
          {
            type: 'toolCall',
            id: 'c1',
            name: 'write_file',
            arguments: { path: 'a.txt', content: longArg }
          }
        ]),
        toolResult('c1', [
          { type: 'text', text: longResult },
          { type: 'image', data: imageData, mimeType: 'image/png' }
        ])
      ]
      saveTranscript('t-roundtrip', [system('提示'), user('看图'), ...messages.slice(2)], '概要', dir)
      // 落盘 JSON 本身不包含超长内容（已落资源文件）
      const rawFile = readFileSync(join(dir, 't-roundtrip.json'), 'utf8')
      assert.ok(!rawFile.includes(longArg))
      assert.ok(!rawFile.includes(longResult))
      assert.ok(!rawFile.includes(imageData))
      assert.equal(existsSync(join(dir, 't-roundtrip.assets')), true)

      const loaded = loadTranscript('t-roundtrip', dir)
      assert.ok(loaded)
      assert.equal(loaded.length, 3)
      const assistantMessage = loaded[1] as unknown as {
        content: Array<Record<string, unknown>>
      }
      const thinking = assistantMessage.content.find((block) => block.type === 'thinking') as {
        thinking: string
      }
      assert.equal(thinking.thinking, '内部推理'.repeat(1000))
      const call = assistantMessage.content.find((block) => block.type === 'toolCall') as {
        arguments: { content: string; path: string }
      }
      assert.equal(call.arguments.content, longArg)
      assert.equal(call.arguments.path, 'a.txt')
      const result = loaded[2] as unknown as {
        content: Array<Record<string, unknown>>
      }
      assert.equal(result.content[0].text, longResult)
      assert.equal(result.content[1].type, 'image')
      assert.equal(result.content[1].data, imageData)
      assert.equal(result.content[1].mimeType, 'image/png')
    })

    check('清理：只去掉基座 system 与界面专用字段，不改内容', () => {
      const cleaned = sanitizeMessages([
        system('提示'),
        user('看图'),
        assistant([
          { type: 'thinking', thinking: '内部推理' },
          { type: 'text', text: '我看看' },
          {
            type: 'toolCall',
            id: 'c1',
            name: 'write_file',
            arguments: { path: 'a.txt', content: 'x'.repeat(5000) }
          }
        ]),
        {
          ...toolResult('c1', [{ type: 'text', text: 'y'.repeat(20_000) }]),
          details: { secret: 1 },
          nestedCalls: [{ id: 'n1' }]
        } as unknown as AgentMessage
      ])
      assert.equal(cleaned.some((message) => message.role === 'system'), false)
      const assistantMessage = cleaned.find((message) => message.role === 'assistant') as unknown as {
        content: Array<Record<string, unknown>>
      }
      assert.equal(assistantMessage.content.some((block) => block.type === 'thinking'), true)
      const call = assistantMessage.content.find((block) => block.type === 'toolCall') as {
        arguments: { content: string }
      }
      assert.equal(call.arguments.content.length, 5000)
      const result = cleaned.find((message) => message.role === 'toolResult') as unknown as {
        content: Array<Record<string, unknown>>
        details?: unknown
        nestedCalls?: unknown
      }
      assert.equal(result.content[0].text, 'y'.repeat(20_000))
      assert.equal(result.details, undefined)
      assert.equal(result.nestedCalls, undefined)
      // 资源引用不应出现在运行中的消息上
      assert.equal((assistantMessage.content[2] as Record<string, unknown>).argumentsRef, undefined)
    })

    check('半轮工具调用：没有结果的尾部整段丢弃', () => {
      const cleaned = sanitizeMessages([
        user('开始'),
        assistant([
          { type: 'toolCall', id: 'a', name: 'read_file', arguments: { path: 'a' } },
          { type: 'toolCall', id: 'b', name: 'read_file', arguments: { path: 'b' } }
        ]),
        toolResult('a', [{ type: 'text', text: '只有一半' }])
      ])
      assert.deepEqual(
        cleaned.map((message) => message.role),
        ['user']
      )
    })

    check('裁剪：从 user 处对齐，并插入带标记的概要', () => {
      const messages: AgentMessage[] = []
      for (let i = 0; i < 120; i += 1) {
        messages.push(user(`第 ${i} 轮`), assistant([{ type: 'text', text: 'x'.repeat(5_000) }]))
      }
      const { kept, dropped } = trimMessages(messages, 4_000, 400)
      assert.ok(dropped > 0)
      assert.ok(kept.length > 0)
      assert.equal(kept[0].role, 'user')

      saveTranscript('t2', messages, '【概要】前面的内容', dir)
      const loaded = loadTranscript('t2', dir)
      assert.ok(loaded)
      assert.equal(loaded[0].role, 'system')
      assert.equal((loaded[0] as unknown as { transcriptRecap?: boolean }).transcriptRecap, true)
      assert.ok(String((loaded[0] as unknown as { content: string }).content).includes('概要'))
    })

    check('再次保存：旧概要不会滚雪球', () => {
      const long: AgentMessage[] = [user('起点')]
      for (let i = 0; i < 120; i += 1) {
        long.push(user(`轮 ${i}`), assistant([{ type: 'text', text: 'z'.repeat(5_000) }]))
      }
      saveTranscript('t3', long, '旧概要', dir)
      const first = loadTranscript('t3', dir)
      assert.ok(first)
      assert.equal(
        (first[0] as unknown as { transcriptRecap?: boolean }).transcriptRecap,
        true
      )

      // 在带旧概要的历史上继续追加，再次触发裁剪
      const messages = [system('新提示'), ...first]
      for (let i = 0; i < 30; i += 1) {
        messages.push(user(`追加 ${i}`), assistant([{ type: 'text', text: 'y'.repeat(5_000) }]))
      }
      saveTranscript('t3', messages, '新概要', dir)
      const loaded = loadTranscript('t3', dir)
      assert.ok(loaded)
      const recaps = loaded.filter(
        (message) => (message as unknown as { transcriptRecap?: boolean }).transcriptRecap === true
      )
      assert.equal(recaps.length, 1)
      assert.ok(
        String((recaps[0] as unknown as { content: string }).content).includes('新概要')
      )
    })

    check('旧版 v1 文件仍可读取（向后兼容）', () => {
      writeFileSync(
        join(dir, 'legacy.json'),
        JSON.stringify({
          version: 1,
          messages: [
            { role: 'system', content: '旧系统提示', timestamp: 1 },
            { role: 'user', content: [{ type: 'text', text: '旧消息' }], timestamp: 2 }
          ]
        }),
        'utf8'
      )
      const loaded = loadTranscript('legacy', dir)
      assert.ok(loaded)
      assert.equal(loaded.length, 1)
      assert.equal(loaded[0].role, 'user')
      assert.equal((loaded[0] as unknown as { content: Array<{ text: string }> }).content[0].text, '旧消息')
    })

    check('损坏文件：返回 null，不当成空上下文', () => {
      writeFileSync(join(dir, 'broken.json'), '{not json', 'utf8')
      assert.equal(loadTranscript('broken', dir), null)
    })

    check('删除/修剪旧任务：transcript 与资源目录一并清理', () => {
      assert.equal(existsSync(join(dir, 't-roundtrip.assets')), true)
      assert.equal(hasTranscript('t1', dir), true)
      pruneTranscripts(['t2', 't-roundtrip'], dir)
      assert.equal(hasTranscript('t1', dir), false)
      assert.equal(hasTranscript('t2', dir), true)
      assert.equal(hasTranscript('t-roundtrip', dir), true)
      deleteTranscript('t-roundtrip', dir)
      assert.equal(hasTranscript('t-roundtrip', dir), false)
      assert.equal(existsSync(join(dir, 't-roundtrip.assets')), false)
      deleteTranscript('t2', dir)
      assert.equal(hasTranscript('t2', dir), false)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main()
