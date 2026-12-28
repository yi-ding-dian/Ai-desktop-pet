/**
 * 任务工作区（2026-10-26 从 TaskPanel 抽出）。
 *
 * 负责：默认工作区加载、路径校验（400ms 防抖 + 请求序号防串结果）、
 * 选择目录、设为默认。页面级错误提示通过 onError 回调（清空传 null）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { agentBridge } from '../agent-bridge'
import { errorText } from '../error-text'

export interface WorkspaceCheck {
  status: 'checking' | 'valid' | 'invalid'
  error: string | null
}

export interface TaskWorkspaceOptions {
  /** 页面通用错误提示（清空传 null） */
  onError: (message: string | null) => void
}

export interface TaskWorkspaceControls {
  workspace: string
  setWorkspace: (path: string) => void
  workspaceCheck: WorkspaceCheck
  wsNotice: string | null
  /** 清掉 400ms 防抖的待校验定时器（开始任务前调用） */
  clearWsTimer: () => void
  checkWorkspace: (raw: string) => Promise<boolean>
  ensureWorkspace: () => Promise<boolean>
  handleWorkspaceChange: (value: string) => void
  handleWorkspaceBlur: () => void
  pickWorkspace: () => Promise<void>
  setWorkspaceAsDefault: () => Promise<void>
}

export function useTaskWorkspace({
  onError
}: TaskWorkspaceOptions): TaskWorkspaceControls {
  const [workspace, setWorkspace] = useState('')
  const [workspaceCheck, setWorkspaceCheck] = useState<WorkspaceCheck>({
    status: 'checking',
    error: null
  })
  const wsTimerRef = useRef<number | null>(null)
  /** 校验请求序号：输入变化后旧请求的结果直接丢弃 */
  const wsSeqRef = useRef(0)
  /** 最近一次校验通过的路径：点文件夹按钮时输入无效则恢复到这里 */
  const lastValidRef = useRef('')
  const [wsNotice, setWsNotice] = useState<string | null>(null)

  const clearWsTimer = useCallback((): void => {
    if (wsTimerRef.current === null) return
    window.clearTimeout(wsTimerRef.current)
    wsTimerRef.current = null
  }, [])

  useEffect(() => () => clearWsTimer(), [clearWsTimer])

  // 默认工作区：新任务每次从这里开始；配置无效 → 行内提示，不静默换目录
  useEffect(() => {
    const api = agentBridge()
    if (!api?.getDefaultWorkspace) {
      setWorkspaceCheck({ status: 'invalid', error: '任务模式不可用：请重启应用' })
      return
    }
    let alive = true
    void api
      .getDefaultWorkspace()
      .then((path) => {
        if (!alive) return
        setWorkspace(path)
        lastValidRef.current = path
        // 主进程解析默认工作区时已经做过存在性/目录校验
        setWorkspaceCheck({ status: 'valid', error: null })
      })
      .catch((err) => {
        if (!alive) return
        setWorkspaceCheck({ status: 'invalid', error: errorText(err) })
      })
    return () => {
      alive = false
    }
  }, [])

  /** 校验工作区（与主进程 agentService.start 同一套规则）；返回是否可用及错误原因 */
  const validateWorkspace = useCallback(
    async (raw: string): Promise<{ ok: boolean; path: string; error: string | null }> => {
      const api = agentBridge()
      const text = raw.trim()
      if (!api) {
        setWorkspaceCheck({ status: 'invalid', error: '任务模式不可用：请重启应用' })
        return { ok: false, path: '', error: '任务模式不可用：请重启应用' }
      }
      if (!text) {
        wsSeqRef.current += 1
        setWorkspaceCheck({ status: 'invalid', error: '工作区不能为空' })
        return { ok: false, path: '', error: '工作区不能为空' }
      }
      const seq = wsSeqRef.current + 1
      wsSeqRef.current = seq
      setWorkspaceCheck({ status: 'checking', error: null })
      try {
        const result = await api.validateWorkspace(text)
        if (wsSeqRef.current !== seq) return { ok: false, path: '', error: null }
        if (result.ok) {
          const path = result.path ?? text
          lastValidRef.current = path
          setWorkspaceCheck({ status: 'valid', error: null })
          return { ok: true, path, error: null }
        }
        const error = result.error ?? '工作区不可用'
        setWorkspaceCheck({ status: 'invalid', error })
        return { ok: false, path: '', error }
      } catch (err) {
        if (wsSeqRef.current !== seq) return { ok: false, path: '', error: null }
        const error = errorText(err)
        setWorkspaceCheck({ status: 'invalid', error })
        return { ok: false, path: '', error }
      }
    },
    []
  )

  /** 校验工作区；返回是否可用 */
  const checkWorkspace = useCallback(
    async (raw: string): Promise<boolean> => (await validateWorkspace(raw)).ok,
    [validateWorkspace]
  )

  /** 输入路径：去资源管理器「复制为路径」带的首尾引号，400ms 防抖校验 */
  const handleWorkspaceChange = useCallback(
    (value: string): void => {
      const trimmed = value.trim()
      const next =
        trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
          ? trimmed.slice(1, -1)
          : value
      setWorkspace(next)
      onError(null)
      setWsNotice(null)
      clearWsTimer()
      wsSeqRef.current += 1 // 让在途的旧校验结果失效
      if (!next.trim()) {
        setWorkspaceCheck({ status: 'invalid', error: '工作区不能为空' })
        return
      }
      setWorkspaceCheck({ status: 'checking', error: null })
      wsTimerRef.current = window.setTimeout(() => {
        wsTimerRef.current = null
        void checkWorkspace(next)
      }, 400)
    },
    [checkWorkspace, clearWsTimer, onError]
  )

  const handleWorkspaceBlur = useCallback((): void => {
    clearWsTimer()
    void checkWorkspace(workspace)
  }, [checkWorkspace, clearWsTimer, workspace])

  /** 开始/设为默认前的兜底：valid 直接用，否则现场校验 */
  const ensureWorkspace = useCallback(async (): Promise<boolean> => {
    if (workspaceCheck.status === 'valid') return true
    return checkWorkspace(workspace)
  }, [checkWorkspace, workspace, workspaceCheck.status])

  /**
   * 手动选目录：先即时校验当前手输路径——
   *  - 有效：对话框定位到该路径打开；选中后更新输入
   *  - 无效：不弹对话框，提示原因并把输入恢复为最近一次有效路径
   * 只对当前草稿生效；要长期使用需另点「设为默认」。
   */
  const pickWorkspace = useCallback(async (): Promise<void> => {
    const api = agentBridge()
    if (!api) return
    clearWsTimer()
    const check = await validateWorkspace(workspace)
    if (!check.ok) {
      // error 为 null = 结果已被更新的请求作废，不处理
      if (!check.error) return
      const fallback = lastValidRef.current
      // 校验刚写了 invalid 状态：恢复前作废它（及任何在途请求）
      wsSeqRef.current += 1
      if (!fallback) return
      setWorkspace(fallback)
      setWorkspaceCheck({ status: 'valid', error: null })
      setWsNotice(
        `工作区不可用${check.error ? `：${check.error}` : ''}，已恢复为「${fallback}」`
      )
      window.setTimeout(() => setWsNotice(null), 4000)
      return
    }
    try {
      const picked = await api.pickWorkspace(check.path)
      if (!picked) return
      clearWsTimer()
      wsSeqRef.current += 1
      setWorkspace(picked)
      onError(null)
      void checkWorkspace(picked)
    } catch (err) {
      onError(errorText(err))
    }
  }, [checkWorkspace, clearWsTimer, onError, validateWorkspace, workspace])

  /** 把当前目录写回 config.toml，下次新任务仍从这里开始 */
  const setWorkspaceAsDefault = useCallback(async (): Promise<void> => {
    const api = agentBridge()
    const target = workspace.trim()
    if (!api || !target) return
    clearWsTimer()
    if (!(await ensureWorkspace())) return
    try {
      const result = await api.setDefaultWorkspace(target)
      if (!result.ok) {
        setWorkspaceCheck({
          status: 'invalid',
          error: result.error ?? '保存默认工作区失败'
        })
        return
      }
    } catch (err) {
      setWorkspaceCheck({ status: 'invalid', error: errorText(err) })
      return
    }
    setWsNotice(`已把「${target}」设为默认工作区`)
    window.setTimeout(() => setWsNotice(null), 4000)
  }, [workspace, ensureWorkspace, clearWsTimer])

  return {
    workspace,
    setWorkspace,
    workspaceCheck,
    wsNotice,
    clearWsTimer,
    checkWorkspace,
    ensureWorkspace,
    handleWorkspaceChange,
    handleWorkspaceBlur,
    pickWorkspace,
    setWorkspaceAsDefault
  }
}
