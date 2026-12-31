/**
 * WS 协议 v1 编解码（对齐 Python 端 backend/interfaces/ws/protocol.py 的对外行为）。
 *
 * 只做信封校验、事件类型白名单与已实现事件的 data 字段校验；业务语义在 handlers。
 */
import { randomUUID } from 'node:crypto'

export const PROTOCOL_VERSION = 1

export type ClientRole = 'pet' | 'settings'

export interface Envelope {
  v: number
  id: string
  reply_to: string | null
  type: string
  ts: number
  data: Record<string, unknown>
}

export class ProtocolError extends Error {
  code: string
  fatal: boolean
  constructor(code: string, message: string, fatal = false) {
    super(message)
    this.code = code
    this.fatal = fatal
  }
}

/** 协议内客户端事件类型（与 Python CLIENT_EVENT_MODELS 对齐）。 */
export const CLIENT_EVENT_TYPES = new Set([
  'hello',
  'user_message',
  'ping',
  'interrupt',
  'conversation_focus',
  'pet_event',
  'get_config',
  'set_config',
  'test_llm',
  'get_profile',
  'note_assistant_message',
  'load_history',
  'delete_message',
  'list_conversations',
  'rename_conversation',
  'delete_conversation',
  'behavior_done',
  'env_update',
  'get_reminders',
  'ack_reminders',
  'get_reminder_history',
  'delete_reminder_item',
  'memory_book_list',
  'memory_book_save',
  'memory_book_rename',
  'memory_book_delete',
  'memory_book_file_deleted',
  'audio_chunk'
])

export interface ClientMessage {
  envelope: Envelope
  data: Record<string, unknown>
  type: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dataFail(type: string, detail: string): never {
  throw new ProtocolError('BAD_MESSAGE', `${type} 的 data 校验失败：${detail}`)
}

function requireString(data: Record<string, unknown>, type: string, key: string): string {
  const value = data[key]
  if (typeof value !== 'string') dataFail(type, `${key}: 必须是字符串`)
  return value
}

function optionalStringOrNull(
  data: Record<string, unknown>,
  type: string,
  key: string
): string | null | undefined {
  const value = data[key]
  if (value === undefined || value === null) return value as null | undefined
  if (typeof value !== 'string') dataFail(type, `${key}: 必须是字符串或 null`)
  return value
}

function optionalString(
  data: Record<string, unknown>,
  type: string,
  key: string,
  fallback: string
): string {
  const value = data[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') dataFail(type, `${key}: 必须是字符串`)
  return value
}

function optionalInt(
  data: Record<string, unknown>,
  type: string,
  key: string,
  fallback: number
): number {
  const value = data[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) dataFail(type, `${key}: 必须是数字`)
  return Math.trunc(value)
}

/** 校验并（按需）补全已实现事件的 data 字段；未实现事件保持宽容。 */
function validateData(type: string, data: Record<string, unknown>): void {
  switch (type) {
    case 'user_message': {
      requireString(data, type, 'text')
      optionalStringOrNull(data, type, 'session_id')
      optionalStringOrNull(data, type, 'client_id')
      const attachments = data.attachments
      if (attachments !== undefined && attachments !== null) {
        if (!Array.isArray(attachments)) dataFail(type, 'attachments: 必须是数组')
        for (const item of attachments) {
          if (!isRecord(item) || typeof item.path !== 'string') {
            dataFail(type, 'attachments: 每项必须是含 path 字符串的对象')
          }
        }
      }
      const options = data.options
      if (options !== undefined && options !== null && !isRecord(options)) {
        dataFail(type, 'options: 必须是对象或 null')
      }
      return
    }
    case 'interrupt':
    case 'conversation_focus': {
      optionalStringOrNull(data, type, 'session_id')
      return
    }
    case 'hello': {
      requireString(data, type, 'token')
      const pv = data.protocol_version
      if (typeof pv !== 'number' || !Number.isFinite(pv)) {
        dataFail(type, 'protocol_version: 必须是数字')
      }
      optionalString(data, type, 'app_version', '')
      const role = data.client_role
      if (role !== undefined && role !== null && role !== 'pet' && role !== 'settings') {
        dataFail(type, "client_role: 只能是 'pet' 或 'settings'")
      }
      return
    }
    case 'set_config': {
      const patch = data.patch
      if (patch === undefined || patch === null) {
        data.patch = {}
        return
      }
      if (!isRecord(patch)) dataFail(type, 'patch: 必须是对象')
      return
    }
    case 'test_llm': {
      optionalStringOrNull(data, type, 'base_url')
      optionalStringOrNull(data, type, 'model')
      optionalStringOrNull(data, type, 'key')
      optionalStringOrNull(data, type, 'profile_id')
      return
    }
    case 'load_history': {
      optionalStringOrNull(data, type, 'session_id')
      optionalInt(data, type, 'limit', 20)
      return
    }
    case 'delete_message': {
      const id = data.id
      if (typeof id !== 'number' || !Number.isInteger(id)) {
        dataFail(type, 'id: 必须是整数')
      }
      optionalStringOrNull(data, type, 'session_id')
      return
    }
    case 'rename_conversation': {
      requireString(data, type, 'id')
      requireString(data, type, 'title')
      return
    }
    case 'delete_conversation': {
      requireString(data, type, 'id')
      return
    }
    case 'note_assistant_message': {
      const text = requireString(data, type, 'text')
      if (text.length < 1 || text.length > 500) dataFail(type, 'text: 长度必须在 1–500 之间')
      return
    }
    case 'pet_event': {
      requireString(data, type, 'kind')
      return
    }
    case 'behavior_done': {
      requireString(data, type, 'id')
      if (data.interrupted !== undefined && typeof data.interrupted !== 'boolean') {
        dataFail(type, 'interrupted: 必须是布尔值')
      }
      return
    }
    case 'get_reminders':
    case 'ack_reminders':
    case 'get_reminder_history':
    case 'delete_reminder_item':
    case 'memory_book_list':
    case 'memory_book_save':
    case 'memory_book_rename':
    case 'memory_book_delete':
    case 'memory_book_file_deleted': {
      if (type === 'ack_reminders') {
        const ids = data.ids
        if (ids !== undefined && ids !== null && !Array.isArray(ids)) dataFail(type, 'ids: 必须是数组')
      }
      if (type === 'memory_book_save') {
        const items = data.items
        if (items !== undefined && items !== null && !Array.isArray(items)) {
          dataFail(type, 'items: 必须是数组')
        }
      }
      if (type === 'memory_book_rename') {
        requireString(data, type, 'old_name')
        requireString(data, type, 'new_name')
      }
      if (type === 'memory_book_delete') {
        const names = data.names
        if (names !== undefined && names !== null && !Array.isArray(names)) {
          dataFail(type, 'names: 必须是数组')
        }
      }
      if (type === 'memory_book_file_deleted') requireString(data, type, 'path')
      if (type === 'delete_reminder_item') requireString(data, type, 'id')
      return
    }
    default:
      return
  }
}

/** 解析一条客户端文本帧；失败抛 ProtocolError（BAD_MESSAGE / VERSION_MISMATCH / UNKNOWN_TYPE）。 */
export function parseClientMessage(raw: string): ClientMessage {
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch (err) {
    throw new ProtocolError('BAD_MESSAGE', `JSON 解析失败：${(err as Error).message}`)
  }
  if (!isRecord(obj)) throw new ProtocolError('BAD_MESSAGE', '消息必须是 JSON 对象')

  const v = obj.v === undefined || obj.v === null ? PROTOCOL_VERSION : obj.v
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：v: 必须是整数')
  }
  if (typeof obj.id !== 'string' || obj.id.length === 0) {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：id: 必填字符串')
  }
  if (typeof obj.type !== 'string' || obj.type.length === 0) {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：type: 必填字符串')
  }
  const replyTo = obj.reply_to
  if (replyTo !== undefined && replyTo !== null && typeof replyTo !== 'string') {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：reply_to: 必须是字符串或 null')
  }
  const ts = obj.ts === undefined || obj.ts === null ? Date.now() : obj.ts
  if (typeof ts !== 'number' || !Number.isFinite(ts)) {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：ts: 必须是数字')
  }
  const rawData: unknown = obj.data === undefined || obj.data === null ? {} : obj.data
  if (!isRecord(rawData)) {
    throw new ProtocolError('BAD_MESSAGE', '信封字段校验失败：data: 必须是对象')
  }

  if (v !== PROTOCOL_VERSION) {
    throw new ProtocolError(
      'VERSION_MISMATCH',
      `信封协议版本不支持：${v}（服务端 ${PROTOCOL_VERSION}）`,
      true
    )
  }
  const type = obj.type
  if (!CLIENT_EVENT_TYPES.has(type)) {
    throw new ProtocolError('UNKNOWN_TYPE', `未知事件类型：${type}`)
  }
  const data: Record<string, unknown> = { ...rawData }
  validateData(type, data)

  const envelope: Envelope = {
    v,
    id: obj.id,
    reply_to: (replyTo as string | null | undefined) ?? null,
    type,
    ts,
    data
  }
  return { envelope, data, type }
}

export function makeEnvelope(
  type: string,
  data: unknown = {},
  replyTo: string | null = null
): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: `s_${randomUUID().replace(/-/g, '')}`,
    reply_to: replyTo,
    type,
    ts: Date.now(),
    data: (data && typeof data === 'object' && !Array.isArray(data)
      ? data
      : {}) as Record<string, unknown>
  }
}

export function serializeEnvelope(envelope: Envelope): string {
  return JSON.stringify(envelope)
}


// ---------------------------------------------------------------- 二进制音频帧（§3.5）

export const AUDIO_FRAME_TYPE = 'audio'
export const AUDIO_FORMAT = 'mp3'
export const AUDIO_SAMPLE_RATE = 24000

export function makeAudioHeader(
  messageId: string,
  seq: number,
  final: boolean
): Record<string, unknown> {
  return {
    type: AUDIO_FRAME_TYPE,
    message_id: messageId,
    seq,
    format: AUDIO_FORMAT,
    sample_rate: AUDIO_SAMPLE_RATE,
    final
  }
}

/** 打包二进制音频帧：[4 字节大端 JSON 头长度][JSON 头][音频数据] */
export function packAudioFrame(header: Record<string, unknown>, payload: Buffer): Buffer {
  const head = Buffer.from(JSON.stringify(header), 'utf-8')
  if (head.length > 0xffffffff) throw new Error(`音频帧头过大：${head.length} 字节`)
  const out = Buffer.alloc(4 + head.length + payload.length)
  out.writeUInt32BE(head.length, 0)
  head.copy(out, 4)
  payload.copy(out, 4 + head.length)
  return out
}
