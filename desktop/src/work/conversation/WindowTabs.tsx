/** 标题栏下的标签行：对话 / [任务 · 文件]（同一会话的两个视角）/ 网页标签 + 「+N」溢出菜单。 */
import type { ReactElement } from 'react'
import type { WorkBrowserTab } from '../../../electron/ipc/channels'
import { hostOf } from './format'

export interface WindowTabsProps {
  visibleTabs: WorkBrowserTab[]
  hiddenTabs: WorkBrowserTab[]
  activeId: string | null
  browsing: boolean
  taskOpen: boolean
  /** 文件标签（工作区只读浏览 + 本任务改动过滤；2026-12-27） */
  filesOpen: boolean
  /** 当前任务标题（任务/文件成组提示用；2026-12-27） */
  taskTitle?: string
  /** 当前任务改动文件数（文件标签角标；0 = 不显示） */
  taskChanges?: number
  /** 当前任务正在执行（任务标签运行点） */
  taskBusy?: boolean
  /** 当前任务等你确认/回答（任务标签等待点） */
  taskWaiting?: boolean
  menuOpen: boolean
  onToggleMenu: () => void
  onChat: () => void
  onTask: () => void
  onFiles: () => void
  onActivate: (id: string) => void
  onClose: (id: string) => void
}

export default function WindowTabs({
  visibleTabs,
  hiddenTabs,
  activeId,
  browsing,
  taskOpen,
  filesOpen,
  taskTitle = '',
  taskChanges = 0,
  taskBusy = false,
  taskWaiting = false,
  menuOpen,
  onToggleMenu,
  onChat,
  onTask,
  onFiles,
  onActivate,
  onClose
}: WindowTabsProps): ReactElement {
  const pairTitle = taskTitle
    ? `当前会话：${taskTitle.length > 60 ? `${taskTitle.slice(0, 60)}…` : taskTitle}`
    : '任务与文件属于同一个会话'
  return (
    <div className="work-tabs" role="tablist" aria-label="工作模式标签">
      <div className={`work-tab${browsing || taskOpen || filesOpen ? '' : ' work-tab-active'}`}>
        <button type="button" className="work-tab-main" onClick={onChat}>
          <span className="work-tab-title">对话</span>
        </button>
      </div>
      {/* 任务 + 文件成组：同一会话的两个视角（2026-12-27） */}
      <div className="work-tab-pair" role="group" aria-label="当前会话视图" title={pairTitle}>
        <div className={`work-tab${taskOpen ? ' work-tab-active' : ''}`}>
          <button
            type="button"
            className="work-tab-main"
            title="当前会话的任务进度（任务与文件属于同一个会话）"
            onClick={onTask}
          >
            <span className="work-tab-title">任务</span>
            {taskBusy || taskWaiting ? (
              <span
                className={`work-tab-dot${taskWaiting ? ' work-tab-dot-waiting' : ''}`}
                title={taskWaiting ? '等你确认 / 回答' : '正在执行'}
                aria-label={taskWaiting ? '等待确认' : '正在执行'}
              />
            ) : null}
          </button>
        </div>
        <div className={`work-tab${filesOpen ? ' work-tab-active' : ''}`}>
          <button
            type="button"
            className="work-tab-main"
            title={
              taskChanges > 0
                ? `查看当前任务的工作区文件（本任务改动了 ${taskChanges} 个文件）`
                : '查看当前任务的工作区文件'
            }
            onClick={onFiles}
          >
            <span className="work-tab-title">文件</span>
            {taskChanges > 0 ? (
              <span
                className="work-tab-badge"
                title={`本任务改动了 ${taskChanges} 个文件`}
                aria-label={`${taskChanges} 个文件改动`}
              >
                {taskChanges > 99 ? '99+' : taskChanges}
              </span>
            ) : null}
          </button>
        </div>
      </div>
      {visibleTabs.map((tab) => (
        <div
          key={tab.id}
          className={`work-tab${activeId === tab.id ? ' work-tab-active' : ''}`}
          title={tab.url}
        >
          <button
            type="button"
            className="work-tab-main"
            onClick={() => onActivate(tab.id)}
          >
            {tab.loading ? <span className="work-tab-spinner" aria-hidden="true" /> : null}
            <span className="work-tab-title">{tab.title || hostOf(tab.url)}</span>
          </button>
          <button
            type="button"
            className="work-tab-close"
            aria-label={`关闭 ${tab.title}`}
            onClick={() => onClose(tab.id)}
          >
            ×
          </button>
        </div>
      ))}
      {hiddenTabs.length > 0 ? (
        <div className="work-tab-more-wrap" onPointerDown={(event) => event.stopPropagation()}>
          <button
            type="button"
            className={`work-tab-more${
              hiddenTabs.some((tab) => tab.id === activeId) ? ' work-tab-active' : ''
            }`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={onToggleMenu}
          >
            +{hiddenTabs.length} ▾
          </button>
          {menuOpen ? (
            <div
              className="work-tabs-menu"
              role="menu"
              onPointerDown={(event) => event.stopPropagation()}
            >
              {hiddenTabs.map((tab) => (
                <div className="work-tabs-menu-row" key={tab.id}>
                  <button
                    type="button"
                    role="menuitem"
                    className="work-tabs-menu-main"
                    onClick={() => onActivate(tab.id)}
                  >
                    {tab.title || hostOf(tab.url)}
                  </button>
                  <button
                    type="button"
                    className="work-tabs-menu-close"
                    aria-label={`关闭 ${tab.title}`}
                    onClick={() => onClose(tab.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
