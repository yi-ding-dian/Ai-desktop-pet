/**
 * 会话主链路处理器（阶段 2a：hello / ping / 历史 / 会话管理 / 补录台词）。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Connection } from '../connection'
import type { HandlerRegistry } from '../dispatcher'
import { PROTOCOL_VERSION, type ClientMessage } from '../../../protocol'
import type { HistoryStore } from '../../../modules/chat/history'
import { PET_SESSION_ID } from '../../../modules/chat/history'
import type { SessionManager } from '../../../modules/chat/session'

export interface ChatHandlerDeps {
  token: string
  appVersion: string
  sessions: SessionManager
  history: HistoryStore
}

function verifyToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || !provided || !expected) return false
  const a = createHash('sha256').update(provided, 'utf-8').digest()
  const b = createHash('sha256').update(expected, 'utf-8').digest()
  return timingSafeEqual(a, b)
}

export function registerChatHandlers(registry: HandlerRegistry, deps: ChatHandlerDeps): void {
  const { token, appVersion, sessions, history } = deps

  const onPing = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    await ctx.sendEvent('pong', {}, { replyTo: msg.envelope.id })
  }

  const onHello = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const data = msg.data
    const clientProtocol = Number(data.protocol_version)
    const clientRole = data.client_role === 'settings' ? 'settings' : 'pet'
    const ackFailure = {
      ok: false,
      server_version: appVersion,
      protocol_version: PROTOCOL_VERSION
    }
    if (clientProtocol !== PROTOCOL_VERSION) {
      await ctx.sendEvent('hello_ack', ackFailure, { replyTo: msg.envelope.id })
      await ctx.sendError(
        'VERSION_MISMATCH',
        `协议版本不匹配：客户端 ${clientProtocol}，服务端 ${PROTOCOL_VERSION}`,
        { fatal: true, replyTo: msg.envelope.id }
      )
      ctx.requestClose(1008, 'protocol version mismatch')
      return
    }
    if (!verifyToken(data.token, token)) {
      await ctx.sendEvent('hello_ack', ackFailure, { replyTo: msg.envelope.id })
      await ctx.sendError('AUTH_FAILED', 'token 校验失败', {
        fatal: true,
        replyTo: msg.envelope.id
      })
      ctx.requestClose(1008, 'auth failed')
      return
    }
    const targetSessionId =
      ctx.sessionId || (clientRole === 'pet' ? PET_SESSION_ID : null)
    const session = await sessions.start(targetSessionId)
    ctx.sessionId = session.id
    ctx.authed = true
    ctx.clientRole = clientRole
    await ctx.sendEvent(
      'hello_ack',
      {
        ok: true,
        session_id: session.id,
        server_version: appVersion,
        protocol_version: PROTOCOL_VERSION
      },
      { replyTo: msg.envelope.id }
    )
    console.log(
      `[local-server] 连接 ${ctx.id} 鉴权通过，session=${session.id} role=${clientRole}`
    )
  }

  const onLoadHistory = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const raw = msg.data.session_id
    const sessionId = String(
      (typeof raw === 'string' && raw ? raw : '') || ctx.sessionId || ''
    ).trim()
    const limit = typeof msg.data.limit === 'number' ? msg.data.limit : 20
    const messages = sessionId ? await history.recentMessages(sessionId, limit) : []
    await ctx.sendEvent(
      'history',
      { session_id: sessionId, messages },
      { replyTo: msg.envelope.id }
    )
    console.log(`[local-server] 历史回填 session=${sessionId || '(无)'} 条数=${messages.length}`)
  }

  const onListConversations = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const rows = await history.listConversations()
    const items = rows.map((row) => ({
      id: String(row.id),
      title: String(row.title),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      message_count: Number(row.message_count),
      kind: String(row.kind || 'chat')
    }))
    await ctx.sendEvent('conversations', { items }, { replyTo: msg.envelope.id })
  }

  const onRenameConversation = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const id = String(msg.data.id ?? '')
    const title = String(msg.data.title ?? '').trim()
    let ok = false
    if (title.length > 0 && title.length <= 50) {
      ok = await history.renameSession(id, title)
    }
    await ctx.sendEvent(
      'conversation_renamed',
      { id, title, ok },
      { replyTo: msg.envelope.id }
    )
  }

  const onDeleteConversation = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const id = String(msg.data.id ?? '')
    if (ctx.isReplying(id)) {
      await ctx.sendEvent('conversation_deleted', { id, ok: false }, { replyTo: msg.envelope.id })
      return
    }
    const ok = await history.deleteSession(id)
    if (ok) {
      sessions.remove(id)
      if (ctx.sessionId === id) ctx.sessionId = ''
    }
    await ctx.sendEvent('conversation_deleted', { id, ok }, { replyTo: msg.envelope.id })
  }

  const onDeleteMessage = async (ctx: Connection, msg: ClientMessage): Promise<void> => {
    const raw = msg.data.session_id
    const sessionId = String(
      (typeof raw === 'string' && raw ? raw : '') || ctx.sessionId || ''
    ).trim()
    let session = sessionId ? sessions.get(sessionId) : undefined
    if (!session && sessionId) {
      session = await sessions.start(sessionId)
    }
    if (!session) {
      await ctx.sendEvent(
        'message_deleted',
        { id: Number(msg.data.id), ok: false, session_id: sessionId },
        { replyTo: msg.envelope.id }
      )
      return
    }
    const messageId = Number(msg.data.id)
    const ok = await history.deleteMessage(session.id, messageId)
    if (ok) await session.reloadHistory()
    await ctx.sendEvent(
      'message_deleted',
      { id: messageId, ok, session_id: session.id },
      { replyTo: msg.envelope.id }
    )
    console.log(`[local-server] 删除消息 session=${session.id} id=${messageId} ok=${ok}`)
  }

  const onNoteAssistantMessage = async (ctx: Connection, _msg: ClientMessage): Promise<void> => {
    if (!ctx.sessionId) return
    const session = sessions.get(ctx.sessionId)
    if (!session) return
    const text = String(_msg.data.text ?? '').trim()
    if (!text) return
    if (await session.hasMessage('assistant', text)) return
    await session.appendMessage('assistant', text)
    console.log(`[local-server] 补录助手台词（本地气泡）session=${session.id} len=${text.length}`)
  }

  registry.register('ping', onPing)
  registry.register('hello', onHello)
  registry.register('load_history', onLoadHistory)
  registry.register('list_conversations', onListConversations)
  registry.register('rename_conversation', onRenameConversation)
  registry.register('delete_conversation', onDeleteConversation)
  registry.register('delete_message', onDeleteMessage)
  registry.register('note_assistant_message', onNoteAssistantMessage)
}
