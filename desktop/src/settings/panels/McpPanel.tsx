/**
 * 「MCP」分区（2026-12-26，独立设置页）：MCP 服务器卡片 + 工具白名单配置。
 *
 * 数据来自主进程 userData/mcp.json（window.pet.agent.getMcpConfig/setMcpConfig/getMcpStatus）。
 * 即时保存：开关/信任级别/工具勾选/增删服务器都直接写盘并重载连接（下次新任务生效）。
 *
 * 每个 MCP 服务器一张独立卡片（2026-12-26 分组改版）：
 *  - 卡片头：MCP 名称/id + 启用 + 信任级别 +「查看工具（已放开 x / 共 y）」+ 删除（自定义）；
 *  - 展开后列出该服务器的工具，分「已放开」「未放开」两节（组内按名称排序），
 *    每项显示模型侧完整工具名 mcp__<serverId>__<tool> + 描述；勾选/取消即时保存并归到对应小节；
 *  - 全部取消 = 显式 tools: []（该 MCP 一个都不放开）；tools 缺省 = 全部放开（兼容旧配置）。
 */
import { useEffect, useState, type ReactElement } from 'react'
import { Button } from '../../shared/ui'
import { getPetBridge } from '../../shared/pet-bridge'
import Section from '../components/section'
import { Field, SelectField, SwitchRow, TextField } from '../components/fields'
import type {
  McpConfig,
  McpServerConfig,
  McpServerStatus,
  McpToolSummary
} from '../../../electron/ipc/channels'

function parseArgs(text: string): string[] {
  // 简单按空白拆（路径含空格请在 mcp.json 里直接用数组）
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
}

/** 当前 server 已放开的工具名集合：tools 缺省 = 全部；显式数组（含 []）= 仅名单内 */
function exposedSetOf(server: McpServerConfig, tools: McpToolSummary[]): Set<string> {
  if (server.tools === undefined) return new Set(tools.map((tool) => tool.name))
  return new Set(server.tools)
}

const byName = (a: McpToolSummary, b: McpToolSummary): number => a.name.localeCompare(b.name)

export default function McpPanel(): ReactElement {
  const [config, setConfig] = useState<McpConfig | null>(null)
  const [statuses, setStatuses] = useState<McpServerStatus[]>([])
  const [toolLists, setToolLists] = useState<Record<string, McpToolSummary[]>>({})
  const [toolErrors, setToolErrors] = useState<Record<string, string>>({})
  const [loadingTools, setLoadingTools] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [draft, setDraft] = useState({ id: '', name: '', command: '', args: '' })

  useEffect(() => {
    let alive = true
    try {
      void getPetBridge()
        .agent.getMcpConfig()
        .then((cfg) => {
          if (alive) setConfig(cfg)
        })
        .catch(() => {
          if (alive) setConfig({ enabled: false, servers: [] })
        })
    } catch {
      setConfig({ enabled: false, servers: [] })
    }
    return () => {
      alive = false
    }
  }, [])

  const persist = async (next: McpConfig, note = ''): Promise<void> => {
    setBusy(true)
    try {
      const res = await getPetBridge().agent.setMcpConfig(next)
      if (res?.config) setConfig(res.config)
      setMessage(res?.ok ? `已保存${note ? `：${note}` : ''}（下次新任务生效）` : `保存失败：${res?.error ?? '未知错误'}`)
    } catch (err) {
      setMessage(`保存失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const refreshStatus = async (): Promise<void> => {
    setBusy(true)
    setMessage('正在检测 MCP 连接…')
    try {
      const st = await getPetBridge().agent.getMcpStatus(true)
      setStatuses(st)
      const lists: Record<string, McpToolSummary[]> = {}
      for (const item of st) {
        if (item.availableTools?.length) lists[item.id] = item.availableTools
      }
      if (Object.keys(lists).length > 0) {
        setToolLists((prev) => ({ ...prev, ...lists }))
      }
      const errs = st.filter((s) => s.error)
      setMessage(
        errs.length > 0
          ? `检测完成，有 ${errs.length} 个服务器出错：${errs.map((s) => `${s.name}：${s.error}`).join('；')}`
          : st.length > 0
            ? `检测完成：${st.map((s) => `${s.name} ${s.availableTools?.length ?? s.tools.length} 个工具`).join('，')}`
            : '没有配置 MCP 服务器'
      )
    } catch (err) {
      setMessage(`检测失败：${(err as Error).message}`)
    } finally {
      setBusy(false)
    }
  }

  const fetchTools = async (server: McpServerConfig): Promise<void> => {
    setLoadingTools((prev) => ({ ...prev, [server.id]: true }))
    setToolErrors((prev) => {
      const next = { ...prev }
      delete next[server.id]
      return next
    })
    try {
      const st = await getPetBridge().agent.getMcpStatus(true, server.id)
      setStatuses(st)
      const entry = st.find((item) => item.id === server.id)
      if (!entry) {
        setToolErrors((prev) => ({ ...prev, [server.id]: '服务器不存在' }))
        return
      }
      const list = entry.availableTools ?? []
      if (list.length > 0) {
        setToolLists((prev) => ({ ...prev, [server.id]: list }))
      }
      if (entry.error) setToolErrors((prev) => ({ ...prev, [server.id]: entry.error! }))
    } catch (err) {
      setToolErrors((prev) => ({ ...prev, [server.id]: (err as Error).message }))
    } finally {
      setLoadingTools((prev) => ({ ...prev, [server.id]: false }))
    }
  }

  const toggleExpand = (server: McpServerConfig): void => {
    const open = !expanded[server.id]
    setExpanded((prev) => ({ ...prev, [server.id]: open }))
    if (!open) return
    const cached = toolLists[server.id]
    if (!cached || cached.length === 0) void fetchTools(server)
  }

  const toggleTool = (server: McpServerConfig, toolName: string): void => {
    if (!config) return
    const tools = toolLists[server.id] ?? []
    const current = server.tools === undefined ? tools.map((tool) => tool.name) : [...server.tools]
    const set = new Set(current)
    if (set.has(toolName)) set.delete(toolName)
    else set.add(toolName)
    // 显式名单：优先按完整工具列表顺序，保留配置里工具列表外的旧名字
    const known = tools.map((tool) => tool.name).filter((name) => set.has(name))
    const extra = [...set].filter((name) => !tools.some((tool) => tool.name === name))
    const nextTools = [...known, ...extra]
    const servers = config.servers.map((item) =>
      item.id === server.id ? { ...item, tools: nextTools } : item
    )
    void persist(
      { ...config, servers },
      nextTools.length === 0 ? '已放开 0 个工具（该 MCP 不向模型开放）' : `已放开 ${nextTools.length} 个工具`
    )
  }

  const updateServer = (index: number, patch: Partial<McpServerConfig>): void => {
    if (!config) return
    const servers = config.servers.map((server, i) => (i === index ? { ...server, ...patch } : server))
    void persist({ ...config, servers }, patch.trust ? `信任级别：${patch.trust}` : '')
  }

  const removeServer = (index: number): void => {
    if (!config) return
    const servers = config.servers.filter((_, i) => i !== index)
    void persist({ ...config, servers }, '已删除服务器')
  }

  const addServer = (): void => {
    if (!config) return
    const id = draft.id.trim()
    const command = draft.command.trim()
    if (!id || !command) {
      setMessage('添加自定义服务器需要填写 id 和启动命令')
      return
    }
    if (config.servers.some((s) => s.id === id)) {
      setMessage(`服务器 id 重复：${id}`)
      return
    }
    const server: McpServerConfig = {
      id,
      name: draft.name.trim() || id,
      enabled: true,
      trust: 'confirm',
      command,
      ...(parseArgs(draft.args).length > 0 ? { args: parseArgs(draft.args) } : {})
    }
    setDraft({ id: '', name: '', command: '', args: '' })
    void persist({ ...config, servers: [...config.servers, server] }, `已添加 ${server.name}`)
  }

  /** 单行工具：完整模型侧工具名 mcp__<serverId>__<tool> + 描述（title 悬浮完整描述） */
  const renderTool = (server: McpServerConfig, tool: McpToolSummary, checked: boolean): ReactElement => (
    <label
      key={tool.name}
      title={tool.description || tool.name}
      style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '4px 2px', cursor: 'pointer' }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={() => toggleTool(server, tool.name)}
        style={{ marginTop: 3 }}
      />
      <span style={{ minWidth: 0, lineHeight: 1.45 }}>
        <code style={{ fontSize: 12 }}>{`mcp__${server.id}__${tool.name}`}</code>
        {tool.description ? (
          <span className="pui-hint" style={{ marginLeft: 8 }}>
            {tool.description.replace(/\s+/g, ' ').slice(0, 120)}
          </span>
        ) : null}
      </span>
    </label>
  )

  if (!config) {
    return (
      <Section title="MCP 工具" desc="挂接 MCP 服务器（内置 Playwright 浏览器预设）；正在读取配置…">
        <div className="pui-hint">读取中…</div>
      </Section>
    )
  }

  return (
    <Section
      title="MCP 工具"
      desc="每个 MCP 服务器一张卡片：任务模式会把已放开的工具以 mcp__ 前缀注入给模型。MCP 服务在本机运行，不受命令沙箱限制；修改即时保存，下次新任务生效。"
    >
      <SwitchRow
        label="启用 MCP 工具"
        hint="关闭后任务不再注入任何 MCP 工具（已配置的服务器保留，随时可再打开）"
        checked={config.enabled}
        onCheckedChange={(value) => void persist({ ...config, enabled: value })}
      />

      {config.servers.map((server, index) => {
        const list = toolLists[server.id]
        const total = list?.length ?? 0
        const open = Boolean(expanded[server.id])
        const exposedCount =
          server.tools === undefined ? (total > 0 ? total : '全部') : server.tools.length
        const exposedSet = list ? exposedSetOf(server, list) : new Set(server.tools ?? [])
        const checkedTools = list ? list.filter((tool) => exposedSet.has(tool.name)).sort(byName) : []
        const uncheckedTools = list ? list.filter((tool) => !exposedSet.has(tool.name)).sort(byName) : []
        const hint =
          server.preset === 'playwright'
            ? '内置 Playwright MCP 随应用分发：优先用系统 Chrome/Edge，其次本机 Playwright 缓存里的 Chromium。'
            : `命令：${[server.command ?? '', ...(server.args ?? [])].join(' ')}`
        return (
          <div
            key={server.id}
            style={{
              border: '1px solid var(--border, #d0d7de)',
              borderRadius: 10,
              padding: '10px 12px',
              marginBottom: 12
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'flex-start',
                gap: 12,
                flexWrap: 'wrap'
              }}
            >
              <div style={{ flex: '1 1 240px', minWidth: 200 }}>
                <div style={{ fontWeight: 600 }}>
                  {server.name}
                  {server.preset === 'playwright' ? '（内置预设）' : ''}
                  <span className="pui-hint" style={{ marginLeft: 8, fontWeight: 400 }}>
                    id: {server.id}
                  </span>
                </div>
                <div className="pui-hint" style={{ marginTop: 2 }}>
                  {hint}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <SwitchRow
                  label="启用"
                  checked={server.enabled}
                  onCheckedChange={(value) => updateServer(index, { enabled: value })}
                />
                <SelectField
                  value={server.trust}
                  onValueChange={(value) =>
                    updateServer(index, { trust: value === 'allow' ? 'allow' : 'confirm' })
                  }
                  options={[
                    { value: 'allow', label: '自动模式：直接允许' },
                    { value: 'confirm', label: '自动模式：每次确认' }
                  ]}
                />
                <Button onClick={() => toggleExpand(server)} disabled={busy && !open}>
                  {open ? '收起工具' : `查看工具（已放开 ${exposedCount}${total > 0 ? ` / 共 ${total}` : ''}）`}
                </Button>
                {server.preset !== 'playwright' ? (
                  <Button onClick={() => removeServer(index)} disabled={busy}>
                    删除
                  </Button>
                ) : null}
              </div>
            </div>

            {open ? (
              <div
                style={{
                  marginTop: 10,
                  borderTop: '1px solid var(--border, #d0d7de)',
                  paddingTop: 8,
                  maxHeight: 360,
                  overflowY: 'auto'
                }}
              >
                {loadingTools[server.id] && !list ? (
                  <div className="pui-hint">正在读取工具列表…</div>
                ) : !list ? (
                  <div className="pui-hint">
                    {toolErrors[server.id]
                      ? `读取失败：${toolErrors[server.id]}`
                      : '暂无工具列表（点击「检测连接」重试）'}
                  </div>
                ) : list.length === 0 ? (
                  <div className="pui-hint">该服务器没有可用工具</div>
                ) : (
                  <>
                    {toolErrors[server.id] ? (
                      <div className="pui-hint" style={{ marginBottom: 4 }}>
                        读取失败：{toolErrors[server.id]}
                      </div>
                    ) : null}
                    <div style={{ fontSize: 12, fontWeight: 600, opacity: 0.75, margin: '4px 0 2px' }}>
                      已放开（{checkedTools.length}）
                    </div>
                    {checkedTools.length > 0 ? (
                      checkedTools.map((tool) => renderTool(server, tool, true))
                    ) : (
                      <div className="pui-hint">（没有放开的工具，模型看不到该 MCP 的任何工具）</div>
                    )}
                    <div style={{ fontSize: 12, fontWeight: 600, opacity: 0.75, margin: '10px 0 2px' }}>
                      未放开（{uncheckedTools.length}）
                    </div>
                    {uncheckedTools.length > 0 ? (
                      uncheckedTools.map((tool) => renderTool(server, tool, false))
                    ) : (
                      <div className="pui-hint">（全部工具都已放开）</div>
                    )}
                  </>
                )}
              </div>
            ) : null}
          </div>
        )
      })}

      <Field label="连接检测" hint="点一次会按当前配置连接所有已启用服务器并拉取工具列表（不启动浏览器页面）">
        <Button onClick={() => void refreshStatus()} disabled={busy}>
          {busy ? '检测中…' : '检测连接'}
        </Button>
      </Field>

      {statuses.length > 0 ? (
        <div className="pui-hint">
          {statuses.map((s) => (
            <div key={s.id}>
              {s.name}：{s.running ? '已连接' : '未连接'} · 已放开 {s.tools.length} / 共{' '}
              {s.availableTools?.length ?? 0} 个工具
              {s.error ? ` · 错误：${s.error}` : ''}
            </div>
          ))}
        </div>
      ) : null}

      <Field label="添加自定义 MCP 服务器" hint="stdio 服务器：填写 id（会进入工具名 mcp__<id>__<tool>，只能用字母数字下划线短横线）、显示名、启动命令与参数；添加后会作为一张新卡片出现">
        <div className="pui-row">
          <TextField value={draft.id} onValueChange={(value) => setDraft((d) => ({ ...d, id: value }))} placeholder="id（如 weather）" />
          <TextField value={draft.name} onValueChange={(value) => setDraft((d) => ({ ...d, name: value }))} placeholder="显示名（如 天气）" />
        </div>
        <div className="pui-row" style={{ marginTop: 8 }}>
          <TextField value={draft.command} onValueChange={(value) => setDraft((d) => ({ ...d, command: value }))} placeholder="启动命令（如 npx、node、uvx）" />
          <TextField value={draft.args} onValueChange={(value) => setDraft((d) => ({ ...d, args: value }))} placeholder="参数（空格分隔）" />
          <Button onClick={addServer} disabled={busy}>
            添加
          </Button>
        </div>
      </Field>

      {message ? <div className="pui-hint">{message}</div> : null}
    </Section>
  )
}
