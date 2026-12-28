/**
 * 「记忆」分区（settings 域 panels 层）：
 *  - 长期记忆开关（memory.enabled，宠物对话用）；
 *  - 任务记忆（2026-12-24）：任务模式 Agent 的文件式记忆列表（全局 + 各项目），
 *    点击条目或目录用系统默认程序打开查看；由 Agent 在任务中自行保存，这里只读展示。
 */
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import Section from '../components/section'
import { SwitchRow } from '../components/fields'
import { Button, showConfirm } from '../../shared/ui'
import { getPetBridge } from '../../shared/pet-bridge'
import type { AgentLearningState, AgentMemoryGroup } from '../../../electron/ipc/channels'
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

function formatReflectTime(at: number): string {
  try {
    return new Date(at).toLocaleString('zh-CN', {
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
  /** 自动复盘记录 + 累计费用 + 开关（2026-12-28） */
  const [learning, setLearning] = useState<AgentLearningState | null>(null)
  const [learningLoading, setLearningLoading] = useState(true)
  const [learningError, setLearningError] = useState('')
  const [savingEnabled, setSavingEnabled] = useState(false)
  const [learningTick, setLearningTick] = useState(0)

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

  useEffect(() => {
    let alive = true
    setLearningLoading(true)
    setLearningError('')
    try {
      void getPetBridge()
        .agent.getLearningState()
        .then((state) => {
          if (alive) setLearning(state)
        })
        .catch((err) => {
          if (alive) setLearningError((err as Error)?.message || '读取自动复盘记录失败')
        })
        .finally(() => {
          if (alive) setLearningLoading(false)
        })
    } catch {
      setLearningError('当前环境无法读取自动复盘记录')
      setLearningLoading(false)
    }
    return () => {
      alive = false
    }
  }, [learningTick])

  const reload = useCallback(() => {
    setTick((value) => value + 1)
    setLearningTick((value) => value + 1)
  }, [])

  const toggleLearning = useCallback(
    (enabled: boolean): void => {
      setSavingEnabled(true)
      setLearningError('')
      try {
        void getPetBridge()
          .agent.setReflectionEnabled(enabled)
          .then((result) => {
            if (!result?.ok) {
              setLearningError('保存自动复盘开关失败')
              return
            }
            setLearning((prev) =>
              prev ? { ...prev, enabled: result.enabled } : prev
            )
          })
          .catch((err) => setLearningError((err as Error)?.message || '保存自动复盘开关失败'))
          .finally(() => setSavingEnabled(false))
      } catch {
        setSavingEnabled(false)
        setLearningError('当前环境无法修改自动复盘开关')
      }
    },
    []
  )

  const clearLearning = useCallback((): void => {
    void showConfirm({
      anchor: null,
      title: '清空自动复盘记录？',
      message: '只清空复盘历史与费用记录，已写入的任务记忆不会删除。',
      confirmText: '清空',
      danger: true
    }).then((ok) => {
      if (!ok) return
      try {
        void getPetBridge()
          .agent.clearReflections()
          .then(() => setLearningTick((value) => value + 1))
          .catch((err) => setLearningError((err as Error)?.message || '清空失败'))
      } catch {
        setLearningError('当前环境无法清空复盘记录')
      }
    })
  }, [])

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
                      {item.source?.startsWith('reflection:') ? ' · 自动复盘' : ''}
                      {formatUpdated(item.updated) ? ` · ${formatUpdated(item.updated)}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </Section>

      <Section
        title="自动复盘"
        desc="任务结束后后台提炼可复用经验写入任务记忆（费用单独记录，不计入任务费用）；可查看每次复盘内容、花费与开关。"
      >
        <SwitchRow
          label="任务自动复盘"
          hint="同任务只复盘一次；简单任务、临时工作区不复盘；关闭后不再产生复盘花费"
          checked={learning?.enabled ?? true}
          onCheckedChange={(v) => toggleLearning(v)}
        />
        <div className="mem-toolbar">
          <span className="mem-summary">
            {learningLoading || savingEnabled
              ? '读取中…'
              : learning
                ? `共 ${learning.totals.count} 次复盘 · 累计费用 ¥${learning.totals.cost.toFixed(4)} · 输入 ${learning.totals.input} / 缓存 ${learning.totals.cacheRead} / 输出 ${learning.totals.output} tokens`
                : '暂无数据'}
          </span>
          <span className="mem-reflect-actions">
            <Button
              size="sm"
              variant="ghost"
              onClick={clearLearning}
              disabled={!learning || learning.records.length === 0}
            >
              清空记录
            </Button>
            <Button size="sm" onClick={reload} loading={loading || learningLoading}>
              刷新
            </Button>
          </span>
        </div>
        {learningError ? <div className="mem-error">{learningError}</div> : null}
        {learning && learning.records.length > 0 ? (
          <div className="mem-reflect-list">
            {learning.records.map((record) => (
              <details className="mem-reflect-item" key={`${record.taskId}-${record.at}`}>
                <summary>
                  <span className={`mem-reflect-status mem-reflect-status-${record.status}`}>
                    {record.status === 'done' ? '✓ 已复盘' : '✗ 失败'}
                  </span>
                  <span className="mem-reflect-title" title={record.taskTitle}>
                    {record.taskTitle || '（无标题任务）'}
                  </span>
                  <span className="mem-reflect-meta">{formatReflectTime(record.at)}</span>
                  {record.status === 'done' ? (
                    <span className="mem-reflect-meta">
                      写入 {record.appliedCount ?? 0} / 跳过 {record.skippedCount ?? 0}
                    </span>
                  ) : null}
                  <span className="mem-reflect-meta">
                    {record.usage?.cost !== undefined ? `¥${record.usage.cost.toFixed(4)}` : '费用未知'}
                    {record.durationMs ? ` · ${(record.durationMs / 1000).toFixed(1)}s` : ''}
                  </span>
                </summary>
                <div className="mem-reflect-body">
                  <div>
                    触发：{record.trigger || '—'}
                    {record.usage
                      ? ` · tokens 输入 ${record.usage.input} / 缓存 ${record.usage.cacheRead} / 输出 ${record.usage.output}`
                      : ''}
                    {record.model ? ` · 模型 ${record.model}` : ''}
                  </div>
                  {record.summary ? <div>复盘：{record.summary}</div> : null}
                  {record.error ? <div className="mem-error">失败原因：{record.error}</div> : null}
                  {record.candidates && record.candidates.length > 0 ? (
                    <ul className="mem-reflect-candidates">
                      {record.candidates.map((item, index) => (
                        <li key={`${item.name}-${index}`}>
                          <strong>{item.content}</strong>
                          <span>
                            {' '}
                            （{item.scope === 'user' ? '全局' : '项目'} · {item.type} · 置信度{' '}
                            {item.confidence.toFixed(2)}）
                          </span>
                          <span>
                            {' '}
                            → {item.applied ? '已写入记忆' : `跳过：${item.skipReason ?? '未写入'}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {record.digest ? (
                    <details className="mem-reflect-digest-wrap">
                      <summary>查看复盘输入摘要（{record.digestChars ?? record.digest.length} 字）</summary>
                      <pre className="mem-reflect-digest">{record.digest}</pre>
                    </details>
                  ) : null}
                </div>
              </details>
            ))}
          </div>
        ) : !learningLoading ? (
          <div className="mem-empty">还没有复盘记录</div>
        ) : null}
      </Section>
    </>
  )
}
