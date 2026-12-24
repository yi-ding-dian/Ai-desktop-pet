/**
 * 「记忆」分区（settings 域 panels 层）：
 *  - 长期记忆开关（memory.enabled，宠物对话用）；
 *  - 任务记忆（2026-12-24）：任务模式 Agent 的文件式记忆列表（全局 + 各项目），
 *    点击条目或目录用系统默认程序打开查看；由 Agent 在任务中自行保存，这里只读展示。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import Section from '../components/section'
import { SwitchRow } from '../components/fields'
import { Button } from '../../shared/ui'
import { getPetBridge } from '../../shared/pet-bridge'
import type { AgentMemoryGroup } from '../../../electron/ipc/channels'
import type { PanelProps } from './panel-props'

function formatUpdated(iso: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  try {
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return ''
  }
}

export default function MemoryPanel({ form, setField }: PanelProps): ReactElement {
  const [groups, setGroups] = useState<AgentMemoryGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    try {
      void getPetBridge()
        .agent.listMemories()
        .then((list) => {
          if (alive) setGroups(Array.isArray(list) ? list : [])
        })
        .catch((err) => {
          if (alive) setError((err as Error)?.message || '读取任务记忆失败')
        })
        .finally(() => {
          if (alive) setLoading(false)
        })
    } catch {
      setError('当前环境无法读取任务记忆')
      setLoading(false)
    }
    return () => {
      alive = false
    }
  }, [tick])

  const reload = useCallback(() => setTick((value) => value + 1), [])

  const open = useCallback((target: string): void => {
    try {
      void getPetBridge()
        .system.openPath(target)
        .then((result: { ok: boolean; message?: string }) => {
          if (!result.ok) setError(result.message || '打不开这个文件')
        })
        .catch(() => setError('打不开这个文件'))
    } catch {
      setError('当前环境无法打开文件')
    }
  }, [])

  const total = groups.reduce((sum, group) => sum + group.items.length, 0)

  return (
    <>
      <Section title="记忆" desc="长期记忆（结构化档案 + 规则召回，本地存储）。">
        <SwitchRow
          label="长期记忆"
          hint="它会记住你的偏好与约定，聊天时自然用上"
          checked={form.memoryEnabled}
          onCheckedChange={(v) => setField('memoryEnabled', v)}
        />
      </Section>

      <Section
        title="任务记忆"
        desc="任务模式 Agent 的长期记忆（全局 + 项目，Markdown 文件，本地存储）。你对它说「记住…」或它判断值得记时会保存；点击条目可打开查看。"
      >
        <div className="mem-toolbar">
          <span className="mem-summary">
            {loading ? '读取中…' : `共 ${total} 条记忆`}
          </span>
          <Button size="sm" onClick={reload} loading={loading}>
            刷新
          </Button>
        </div>
        {error ? <div className="mem-error">{error}</div> : null}
        {groups.map((group) => (
          <div className="mem-group" key={`${group.scope}-${group.dir}`}>
            <div className="mem-group-head">
              <span className="mem-group-title" title={group.title}>
                {group.scope === 'user' ? '全局记忆' : `项目：${group.title}`}
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => open(group.dir)}
                title={group.dir}
              >
                打开目录
              </Button>
            </div>
            {group.items.length === 0 ? (
              <div className="mem-empty">还没有记忆</div>
            ) : (
              <div className="mem-list">
                {group.items.map((item) => (
                  <button
                    key={item.path}
                    type="button"
                    className="mem-item"
                    title={item.path}
                    onClick={() => open(item.path)}
                  >
                    <span className="mem-item-name">{item.name}</span>
                    <span className="mem-item-desc">
                      {item.description || '（无摘要）'}
                    </span>
                    <span className="mem-item-meta">
                      {item.type}
                      {formatUpdated(item.updated) ? ` · ${formatUpdated(item.updated)}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </Section>
    </>
  )
}
