/**
 * 目录大小（2026-12-27，移植 svn-git use-dir-sizes.ts）：
 * 当前浏览目录里各文件夹的总大小（异步、并发受限、按 rel 缓存）。
 *
 *  - 网格/列表渲染后，对其中目录项排队请求 agent:dir-size（主进程有 30 秒缓存与扫描上限）；
 *  - resetKey 变化（切工作区/目录/隐藏文件开关/搜索结果）时清空重算；
 *    forceKey 变化（刷新、保存文件）时清空且请求带 force 跳过主进程缓存；
 *  - 结果与文件大小一样格式化展示，partial 加 "+"；
 *  - 树模式不显示目录大小，调用方传空 dirs 即可（不发请求）。
 */
import { useEffect, useRef, useState } from 'react'
import { agentBridge } from '../../task/agent-bridge'
import { formatFileSize } from '../lib/file-changes'

export interface DirSizeValue {
  size: number
  partial: boolean
}

/** undefined = 尚未请求/不适用；'loading' = 排队/计算中；null = 失败 */
export type DirSizeState = DirSizeValue | 'loading' | null

/** 并发请求上限：避免一次进大目录时几十个目录同时扫盘 */
const CONCURRENCY = 2

/** 展示用文本：加载中 "…"；失败返回 ''（不占位）；超限加 '+' 表示至少这么大 */
export function formatDirSize(state: DirSizeState | undefined): string | undefined {
  if (state === undefined) return undefined
  if (state === 'loading') return '…'
  if (state === null) return ''
  return `${formatFileSize(state.size)}${state.partial ? '+' : ''}`
}

export function useDirSizes(opts: {
  workspace?: string | null
  dirs: string[]
  resetKey?: string | number
  forceKey?: string | number
}): Map<string, DirSizeState> {
  const { workspace, dirs, resetKey, forceKey } = opts
  const cacheRef = useRef<Map<string, DirSizeState>>(new Map())
  const queueRef = useRef<string[]>([])
  const runningRef = useRef(0)
  const genRef = useRef(0)
  const stateRef = useRef({
    workspace: workspace ?? '',
    resetKey: resetKey ?? '',
    forceKey: forceKey ?? ''
  })
  const [, forceRender] = useState(0)
  const dirsKey = dirs.join('\n')

  useEffect(() => {
    const prev = stateRef.current
    const nextWorkspace = workspace ?? ''
    const nextReset = resetKey ?? ''
    const nextForce = forceKey ?? ''
    // 强制刷新：清掉前端缓存并让本次请求跳过主进程 30 秒缓存
    const force = prev.forceKey !== nextForce
    if (prev.workspace !== nextWorkspace || prev.resetKey !== nextReset || force) {
      stateRef.current = { workspace: nextWorkspace, resetKey: nextReset, forceKey: nextForce }
      genRef.current += 1
      cacheRef.current = new Map()
      queueRef.current = []
      runningRef.current = 0 // 旧代在途请求完成时按 gen 丢弃，不再递减本代计数
      forceRender((v) => v + 1)
    }
    if (!nextWorkspace) return
    let added = false
    for (const rel of dirs) {
      if (cacheRef.current.has(rel)) continue
      cacheRef.current.set(rel, 'loading')
      queueRef.current.push(rel)
      added = true
    }
    if (!added) return

    const api = agentBridge()
    if (!api?.dirSize) {
      for (const rel of dirs) {
        if (cacheRef.current.get(rel) === 'loading') cacheRef.current.set(rel, null)
      }
      queueRef.current = []
      forceRender((v) => v + 1)
      return
    }

    /** 队列泵：最多 CONCURRENCY 个同时在途，完成一个再取下一个 */
    const pump = (): void => {
      while (runningRef.current < CONCURRENCY && queueRef.current.length > 0) {
        const rel = queueRef.current.shift() as string
        if (cacheRef.current.get(rel) !== 'loading') continue
        const gen = genRef.current
        runningRef.current += 1
        api
          .dirSize(nextWorkspace, rel, force)
          .then((r) => {
            if (gen !== genRef.current) return
            if (cacheRef.current.get(rel) !== 'loading') return
            cacheRef.current.set(
              rel,
              r.ok && typeof r.size === 'number'
                ? { size: r.size, partial: Boolean(r.partial) }
                : null
            )
          })
          .catch(() => {
            if (gen === genRef.current && cacheRef.current.get(rel) === 'loading') {
              cacheRef.current.set(rel, null)
            }
          })
          .finally(() => {
            if (gen !== genRef.current) return
            runningRef.current -= 1
            forceRender((v) => v + 1)
            pump()
          })
      }
    }
    pump()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dirsKey 代表 dirs 内容；pump 只用稳定 ref
  }, [dirsKey, workspace, resetKey, forceKey])

  return cacheRef.current
}
