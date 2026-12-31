/**
 * SQLite 轻量封装（对齐 Python 端 shared/db.py）：pet.db 连接 + 幂等建表。
 *
 * 驱动用 N-API 的 sqlite3 包（预编译/NAPI_VERSION=6 构建，Node 与 Electron 通用），
 * 与原 Python sqlite3 使用同一个 pet.db 文件与同一套表结构（WAL、外键、5s 忙等待）。
 */
import sqlite3 from 'sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDataDir } from './paths'

export const DB_FILE_NAME = 'pet.db'

export function getDbPath(dbPath?: string): string {
  return dbPath ?? join(getDataDir(), DB_FILE_NAME)
}

/** 建表语句（与 Python shared/db.py §6.2 字段级一致；全部 IF NOT EXISTS，幂等）。 */
export const SCHEMA_STATEMENTS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,
    title       TEXT,
    created_at  INTEGER NOT NULL,
    ended_at    INTEGER
  )
  `,
  `
  CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id  TEXT NOT NULL REFERENCES sessions(id),
    role        TEXT NOT NULL,
    content     TEXT NOT NULL,
    emotion     TEXT,
    created_at  INTEGER NOT NULL
  )
  `,
  'CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at)',
  `
  CREATE TABLE IF NOT EXISTS memories (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    text        TEXT NOT NULL,
    kind        TEXT NOT NULL,
    importance  REAL DEFAULT 0.5,
    created_at  INTEGER NOT NULL,
    last_used_at INTEGER
  )
  `,
  `
  CREATE TABLE IF NOT EXISTS profile (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  )
  `,
  `
  CREATE TABLE IF NOT EXISTS reminders (
    id          TEXT PRIMARY KEY,
    text        TEXT NOT NULL,
    due_at      TEXT NOT NULL,
    repeat_rule TEXT,
    status      TEXT NOT NULL DEFAULT 'scheduled',
    created_at  TEXT NOT NULL,
    fired_at    TEXT,
    session_id  TEXT
  )
  `,
  'CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at)',
  `
  CREATE TABLE IF NOT EXISTS reminder_events (
    id              TEXT PRIMARY KEY,
    reminder_id     TEXT NOT NULL,
    batch_id        TEXT NOT NULL,
    text            TEXT NOT NULL,
    due_at          TEXT NOT NULL,
    fired_at        TEXT NOT NULL,
    acknowledged_at TEXT,
    late            INTEGER NOT NULL DEFAULT 0
  )
  `,
  'CREATE INDEX IF NOT EXISTS idx_reminder_events_unread ON reminder_events(acknowledged_at, fired_at)',
  'CREATE INDEX IF NOT EXISTS idx_reminder_events_fired ON reminder_events(fired_at)',
  `
  CREATE TABLE IF NOT EXISTS saved_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    name_key    TEXT NOT NULL,
    kind        TEXT NOT NULL,
    value       TEXT NOT NULL,
    is_dir      INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  )
  `,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_saved_items_name_key ON saved_items(name_key)',
  'CREATE INDEX IF NOT EXISTS idx_saved_items_kind ON saved_items(kind)',
  `
  CREATE TABLE IF NOT EXISTS forgotten_values (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    value_key   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
  )
  `,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_forgotten_values_key ON forgotten_values(value_key)'
]

export interface RunResult {
  changes: number
  lastID: number
}

export class LocalDatabase {
  private readonly raw: sqlite3.Database

  private constructor(raw: sqlite3.Database) {
    this.raw = raw
  }

  /** 打开（必要时创建）pet.db 并确保表结构就绪。 */
  static async open(dbPath?: string): Promise<LocalDatabase> {
    const path = getDbPath(dbPath)
    mkdirSync(dirname(path), { recursive: true })
    const raw = await new Promise<sqlite3.Database>((resolve, reject) => {
      const db = new sqlite3.Database(path, (err) => (err ? reject(err) : resolve(db)))
    })
    const conn = new LocalDatabase(raw)
    raw.configure('busyTimeout', 5000)
    await conn.exec('PRAGMA journal_mode=WAL')
    await conn.exec('PRAGMA foreign_keys=ON')
    await conn.exec('PRAGMA busy_timeout=5000')
    for (const statement of SCHEMA_STATEMENTS) await conn.exec(statement)
    return conn
  }

  exec(sql: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.raw.exec(sql, (err) => (err ? reject(err) : resolve()))
    })
  }

  run(sql: string, params: unknown[] = []): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      this.raw.run(sql, params, function onDone(this: sqlite3.RunResult, err: Error | null) {
        if (err) reject(err)
        else resolve({ changes: this.changes, lastID: this.lastID })
      })
    })
  }

  get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      this.raw.get(sql, params, (err, row) => {
        if (err) reject(err)
        else resolve(row as T | undefined)
      })
    })
  }

  all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      this.raw.all(sql, params, (err, rows) => {
        if (err) reject(err)
        else resolve((rows ?? []) as T[])
      })
    })
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.raw.close((err) => (err ? reject(err) : resolve()))
    })
  }
}
