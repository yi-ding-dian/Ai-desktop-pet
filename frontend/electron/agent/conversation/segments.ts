/**
 * 任务压缩段快照存储（2026-12-30）。
 *
 * 同一任务按压缩切段：当前段数据仍在 state 里（实时推送/落盘）；
 * 压缩前的旧段完整快照（steps / todos / 该段用量 / 已处理）存在
 * userData/agent-segments/<taskId>.json，重启后仍可按段回看。
 *
 * 纯 node（不 import electron），方便离线测试。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentTaskSegment } from '../types'

const SEGMENTS_VERSION = 1

export function segmentsFilePath(taskId: string, dir: string): string {
  return join(dir, `${taskId}.json`)
}

/** 读旧段快照（文件不存在返回 []；损坏告警后回退 []） */
export function loadSegments(taskId: string, dir: string): AgentTaskSegment[] {
  if (!taskId) return []
  const file = segmentsFilePath(taskId, dir)
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown; segments?: unknown }
    if (!raw || !Array.isArray(raw.segments)) return []
    return raw.segments
      .filter(
        (item): item is AgentTaskSegment =>
          Boolean(item) && typeof item === 'object' && typeof (item as AgentTaskSegment).index === 'number'
      )
      .map((item) => ({ ...item, steps: Array.isArray(item.steps) ? item.steps : [], todos: Array.isArray(item.todos) ? item.todos : [] }))
      .sort((a, b) => a.index - b.index)
  } catch (err) {
    console.warn('[agent] 旧段快照读取失败：', (err as Error).message)
    return []
  }
}

/** 原子写旧段快照（临时文件 + rename） */
export function saveSegments(
  taskId: string,
  dir: string,
  segments: readonly AgentTaskSegment[]
): void {
  if (!taskId) return
  try {
    mkdirSync(dir, { recursive: true })
    const file = segmentsFilePath(taskId, dir)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: SEGMENTS_VERSION, segments }), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    console.warn('[agent] 旧段快照保存失败：', (err as Error).message)
  }
}

export function deleteSegments(taskId: string, dir: string): void {
  if (!taskId) return
  try {
    rmSync(segmentsFilePath(taskId, dir), { force: true })
  } catch {
    /* 忽略 */
  }
}

/** 清理没有对应任务的旧段快照（任务被删/被裁掉后遗留） */
export function pruneSegments(knownIds: readonly string[], dir: string): void {
  const known = new Set(knownIds)
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.tmp')) {
        rmSync(join(dir, name), { force: true })
        continue
      }
      if (!name.endsWith('.json')) continue
      if (known.has(basename(name, '.json'))) continue
      rmSync(join(dir, name), { force: true })
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[agent] 清理旧段快照失败：', (err as Error).message)
    }
  }
}
