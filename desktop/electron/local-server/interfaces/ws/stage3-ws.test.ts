/**
 * local-server 阶段 3 WS 集成自测（npm run test:stage3-ws）：
 * 记忆本设置页 WS 处理器（列表/保存/程序权限/改名/删除/文件已删）、提醒快照与历史、
 * 宠物事件（摸头情绪）、行为引擎下发 behavior 指令与 behavior_done 回报。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { LocalServer } from '../../server'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-ws-stage3-'))

const CONFIG_TEXT = `[llm]
base_url = "https://mock.example/v1"
model = "mock-model"
active_profile = "default"

[[llm.profiles]]
id = "default"
name = "默认配置"
base_url = "https://mock.example/v1"
model = "mock-model"

[voice]
enabled = false
provider = "edge"
voice = "zh-CN-XiaoxiaoNeural"

[memory]
enabled = false

[search]
enabled = false

[behavior]
enabled = true
proactive_enabled = true
greeting = true
quiet_hours = []
idle_min_seconds = 0.01
idle_max_seconds = 0.01

[reminders]
enabled = true
`

interface AnyEnvelope {
  v: number
  id: string
  reply_to: string | null
  type: string
  ts: number
  data: Record<string, unknown>
}

let idCounter = 0
class TestClient {
  events: AnyEnvelope[] = []

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw) => {
      try {
        this.events.push(JSON.parse(raw.toString('utf-8')) as AnyEnvelope)
      } catch {
        /* ignore */
      }
    })
  }

  static connect(port: number): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      const client = new TestClient(ws)
      ws.once('open', () => resolve(client))
      ws.once('error', reject)
    })
  }

  send(type: string, data: Record<string, unknown> = {}): string {
    idCounter += 1
    const id = `c_${idCounter}`
    this.ws.send(JSON.stringify({ v: 1, id, reply_to: null, type, ts: Date.now(), data }))
    return id
  }

  async waitFor(
    predicate: (event: AnyEnvelope) => boolean,
    timeoutMs = 4000
  ): Promise<AnyEnvelope> {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const index = this.events.findIndex(predicate)
      if (index >= 0) return this.events.splice(index, 1)[0]
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`等待事件超时；已收到：${JSON.stringify(this.events.map((e) => e.type))}`)
  }

  close(): void {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

async function main(): Promise<void> {
  const dir = path.join(tmpRoot, 'data')
  fs.mkdirSync(dir, { recursive: true })
  const configPath = path.join(dir, 'config.toml')
  fs.writeFileSync(configPath, CONFIG_TEXT, 'utf-8')
  const dbPath = path.join(dir, 'pet.db')
  const server = new LocalServer({
    token: 'stage3-token',
    appVersion: '9.9.9',
    dbPath,
    configPath,
    fetchImpl: (async () => new Response('{}', { status: 404 })) as typeof fetch,
    secretDeps: {
      env: { PET_LLM_KEY: 'sk-mock-key-123456' },
      platform: 'linux',
      keyringReadImpl: async () => null
    },
    secretWriteDeps: { platform: 'linux', keyringWriteImpl: async () => true }
  })
  const ready = await server.start()

  const pet = await TestClient.connect(ready.port)
  const petHello = pet.send('hello', {
    token: 'stage3-token',
    protocol_version: 1,
    app_version: '1.0.0',
    client_role: 'pet'
  })
  const petAck = await pet.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === petHello)
  assert.equal(petAck.data.ok, true)

  await check('WS 记忆本：设置窗保存/程序权限/改名/删除/文件已删', async () => {
    const settings = await TestClient.connect(ready.port)
    const helloId = settings.send('hello', {
      token: 'stage3-token',
      protocol_version: 1,
      app_version: '1.0.0',
      client_role: 'settings'
    })
    await settings.waitFor((ev) => ev.type === 'hello_ack' && ev.reply_to === helloId)

    // 空列表
    const listId = settings.send('memory_book_list', {})
    const list = await settings.waitFor((ev) => ev.type === 'memory_book_items' && ev.reply_to === listId)
    assert.deepEqual(list.data, { count: 0, items: [] })

    // 设置窗保存链接（允许程序条目）
    const saveId = settings.send('memory_book_save', {
      items: [{ name: '博客', kind: 'link', value: 'https://example.com' }]
    })
    const saved = await settings.waitFor((ev) => ev.type === 'memory_book_result' && ev.reply_to === saveId)
    assert.equal(saved.data.ok, true)
    assert.equal(saved.data.code, 'items_saved')
    const snap1 = await settings.waitFor((ev) => ev.type === 'memory_book_items' && ev.reply_to === saveId)
    assert.equal((snap1.data as { count: number }).count, 1)
    assert.equal((snap1.data as { items: Array<Record<string, unknown>> }).items[0].name, '博客')

    // 设置窗保存程序条目（允许）
    const progFile = path.join(dir, 'runme.sh')
    fs.writeFileSync(progFile, '#!/bin/sh\necho hi\n')
    fs.chmodSync(progFile, 0o755)
    const progId = settings.send('memory_book_save', {
      items: [{ name: '测试程序', kind: 'program', value: progFile }]
    })
    const progSaved = await settings.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === progId
    )
    assert.equal(progSaved.data.ok, true)

    // 宠物窗保存程序被拒（对话路径不允许）
    const petProgId = pet.send('memory_book_save', {
      items: [{ name: '坏程序', kind: 'program', value: progFile }]
    })
    const petProg = await pet.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === petProgId
    )
    assert.equal(petProg.data.ok, false)
    assert.match(String(petProg.data.message), /只能在设置 → 记忆本里手动添加/)

    // 改名
    const renameId = settings.send('memory_book_rename', {
      old_name: '博客',
      new_name: '我的博客'
    })
    const renamed = await settings.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === renameId
    )
    assert.equal(renamed.data.ok, true)
    assert.match(String(renamed.data.message), /我的博客/)

    // 再保存一个普通路径条目（path 类）；文件已删回调只清理 path 类记录
    const noteFile = path.join(dir, 'note.txt')
    fs.writeFileSync(noteFile, 'note')
    const noteId = settings.send('memory_book_save', {
      items: [{ name: '笔记文件', value: noteFile }]
    })
    const noteSaved = await settings.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === noteId
    )
    assert.equal(noteSaved.data.ok, true)
    const fileDeletedId = settings.send('memory_book_file_deleted', { path: noteFile })
    const fileDeleted = await settings.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === fileDeletedId
    )
    assert.equal(fileDeleted.data.ok, true)
    const snapAfter = await settings.waitFor(
      (ev) => ev.type === 'memory_book_items' && ev.reply_to === fileDeletedId
    )
    assert.equal((snapAfter.data as { count: number }).count, 2)

    // 删除记录（trust）：删除博客后只剩程序条目
    const delId = settings.send('memory_book_delete', { names: ['我的博客'] })
    const deleted = await settings.waitFor(
      (ev) => ev.type === 'memory_book_result' && ev.reply_to === delId
    )
    assert.equal(deleted.data.ok, true)
    const snapEmpty = await settings.waitFor(
      (ev) => ev.type === 'memory_book_items' && ev.reply_to === delId
    )
    assert.equal((snapEmpty.data as { count: number }).count, 1)
    settings.close()
  })

  await check('WS 提醒：空快照/历史/已读/删除返回两份快照', async () => {
    const remId = pet.send('get_reminders', { limit: 50 })
    const reminders = await pet.waitFor((ev) => ev.type === 'reminders' && ev.reply_to === remId)
    assert.deepEqual(reminders.data, {
      items: [],
      unread_count: 0,
      pending: [],
      pending_count: 0
    })
    const ackId = pet.send('ack_reminders', { ids: [], all: true })
    const acked = await pet.waitFor((ev) => ev.type === 'reminders' && ev.reply_to === ackId)
    assert.equal(acked.data.unread_count, 0)
    const histId = pet.send('get_reminder_history', { date: null, limit: 200 })
    const hist = await pet.waitFor((ev) => ev.type === 'reminder_history' && ev.reply_to === histId)
    assert.equal(hist.data.read_count, 0)
    assert.equal(hist.data.unread_count, 0)
    assert.equal(hist.data.pending_count, 0)
    assert.match(String(hist.data.date), /^\d{4}-\d{2}-\d{2}$/)
    const delId = pet.send('delete_reminder_item', { id: 'r_nope' })
    const afterRem = await pet.waitFor((ev) => ev.type === 'reminders' && ev.reply_to === delId)
    assert.equal(afterRem.data.unread_count, 0)
    const afterHist = await pet.waitFor(
      (ev) => ev.type === 'reminder_history' && ev.reply_to === delId
    )
    assert.equal(afterHist.data.pending_count, 0)
  })

  await check('WS 宠物事件：摸头情绪回应与行为引擎下发/回报', async () => {
    const tapId = pet.send('pet_event', { kind: 'tap_head', payload: {} })
    void tapId
    const emotion = await pet.waitFor((ev) => ev.type === 'emotion' && ev.data.emotion === 'happy')
    assert.equal(emotion.data.message_id, '')
    assert.equal(emotion.data.intensity, 0.9)

    // 行为引擎已启动（idle 0.01s），应下发 behavior 指令
    const behavior = await pet.waitFor((ev) => ev.type === 'behavior', 3000)
    const behaviorId = String(behavior.data.id)
    assert.ok(behaviorId.startsWith('b_'))
    assert.ok(['walk', 'look_around', 'nap', 'sleep'].includes(String(behavior.data.name)))
    const params = behavior.data.params as Record<string, unknown>
    assert.equal(typeof params.duration_ms, 'number')
    pet.send('behavior_done', { id: behaviorId, interrupted: false })
    pet.send('env_update', { pet_state: 'idle', system_idle_seconds: 0 })
    // 不应出现处理异常错误
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(pet.events.some((ev) => ev.type === 'error'), false)
  })

  pet.close()
  await server.stop()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.stage3-ws 全部通过（${passed} 项）`)
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
