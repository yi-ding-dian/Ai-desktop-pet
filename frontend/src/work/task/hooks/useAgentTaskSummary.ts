/**
 * 工作窗共用的当前任务摘要（2026-12-27，任务 / 文件标签联动）：
 * 订阅主进程 agent 当前状态，派生任务标题、状态与本次改动文件数（A/M/D），
 * 供顶栏标签成组角标（任务运行点 / 文件改动数）与「查看文件」跳转使用。
 */
import { useEffect, useMemo, useState } from 'react'
import type { AgentState } from '../../../../electron/ipc/channels'
import {
  collectFileChangeRounds,
  fileChangeCounts,
  pendingChanges,
  type FileChangeCounts
} from '../../files/lib/file-changes'
import { agentBridge } from '../agent-bridge'

export interface AgentTaskSummary {
  /** 是否有选中的任务（idle 视为没有） */
  active: boolean
  taskId: string
  /** 任务文字（列表显示用，过长由调用方截断） */
  title: string
  status: AgentState['status']
  workspace: string
  /** 正在执行（运行/排队/准备中） */
  busy: boolean
  /** 等你确认 / 等你提交 */
  waiting: boolean
  counts: FileChangeCounts
}

export function useAgentTaskSummary(): AgentTaskSummary {
  const [state, setState] = useState<AgentState | null>(null)
  useEffect(() => {
    const api = agentBridge()
    if (!api) return
    let alive = true
    void api
      .getState()
      .then((snapshot) => {
        if (alive) setState(snapshot)
      })
      .catch(() => {
        /* 拿不到状态：按无任务处理 */
      })
    const off = api.onState((snapshot) => setState(snapshot))
    return () => {
      alive = false
      off()
    }
  }, [])

  return useMemo(() => {
    const status = state?.status ?? 'idle'
    // 只计未处理轮次（已处理轮次不再计入角标；2026-12-29）
    const counts = fileChangeCounts(
      pendingChanges(collectFileChangeRounds(state), state?.ackedRound ?? 0)
    )
    return {
      active: Boolean(state && status !== 'idle' && state.workspace),
      taskId: state?.id ?? '',
      title: (state?.task ?? '').trim(),
      status,
      workspace: state?.workspace ?? '',
      busy: status === 'running' || status === 'preparing' || status === 'queued',
      waiting: status === 'waiting',
      counts
    }
  }, [state])
}
