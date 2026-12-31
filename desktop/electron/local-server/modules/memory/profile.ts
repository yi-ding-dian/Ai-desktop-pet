/**
 * 用户画像 KV 读写（对齐 Python 端 modules/memory/profile.py）：profile 表。
 */
import type { LocalDatabase } from '../../shared/db'

export const MAX_KEY_LEN = 32
export const MAX_VALUE_LEN = 200

export interface ProfileItem {
  key: string
  value: string
  updated_at: number
}

export class ProfileStore {
  constructor(private readonly db: LocalDatabase) {}

  async set(key: string, value: string, updatedAt?: number): Promise<ProfileItem> {
    const cleanKey = (key || '').trim().slice(0, MAX_KEY_LEN)
    const cleanValue = (value || '').trim().slice(0, MAX_VALUE_LEN)
    if (!cleanKey || !cleanValue) throw new Error('画像 key/value 不能为空')
    const stamp = updatedAt ?? Date.now()
    await this.db.run(
      'INSERT INTO profile (key, value, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      [cleanKey, cleanValue, stamp]
    )
    return { key: cleanKey, value: cleanValue, updated_at: stamp }
  }

  async get(key: string): Promise<string | null> {
    const row = await this.db.get<{ value: string }>('SELECT value FROM profile WHERE key = ?', [
      (key || '').trim()
    ])
    return row ? String(row.value) : null
  }

  async all(): Promise<ProfileItem[]> {
    const rows = await this.db.all<ProfileItem>(
      'SELECT key, value, updated_at FROM profile ORDER BY updated_at DESC, key ASC'
    )
    return rows.map((row) => ({
      key: String(row.key),
      value: String(row.value),
      updated_at: Number(row.updated_at)
    }))
  }

  async delete(key: string): Promise<boolean> {
    const result = await this.db.run('DELETE FROM profile WHERE key = ?', [(key || '').trim()])
    return result.changes > 0
  }

  async count(): Promise<number> {
    const row = await this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM profile')
    return Number(row?.n ?? 0)
  }
}
