/**
 * 任务改动文件汇总（2026-12-27）：从任务步骤抽「这个任务改了哪些工作区文件」。
 *
 * 数据来源：步骤上的 fileChange（edit_file / write_file / delete_path，主进程在工具
 * 开始前记下，随步骤一起落盘）+ diff 摘要（+/- 行数）。只统计执行成功（status='done'）的步骤；
 * bash 里 mv/rm/sed 之类的改动不在统计内（工具改动口径，UI 上注明）。
 *
 * 2026-12-29：新增按用户轮次分组（collectFileChangeRounds / mergeRoundChanges）。
 * 轮次来源：第 1 轮 = 任务原话（state.task），之后每个 kind='round' 追问步骤各算一轮；
 * 轮次标签展示用户输入摘要（16 字）+ 悬浮全文。已处理轮次（ackedRound）只隐藏不删除。
 */
import type {
  AgentFileChangeKind,
  AgentStep,
  AgentStepDiff
} from '../../../../electron/ipc/channels'
import { roundBaseOf } from '../../shared/compact-round'

/** 文件在本次任务里的最终变更状态（新建后又被改 → created；删了又写回 → 以最后一次为准） */
export type FileChangeStatus = AgentFileChangeKind

export interface FileChangeStepRef {
  stepId: string
  title: string
  /** 该步骤自身的操作类型（同一文件可能先新增再修改） */
  change: FileChangeStatus
  /** 该步骤所属用户轮次（1 起；2026-12-29） */
  round?: number
  startedAt: number
  added: number
  deleted: number
  diff?: AgentStepDiff
}

export interface FileChangeEntry {
  /** 相对工作区路径（正斜杠） */
  path: string
  change: FileChangeStatus
  /** 本任务累计新增行数 */
  added: number
  /** 本任务累计删除行数 */
  deleted: number
  /** 涉及步骤（按发生顺序） */
  steps: FileChangeStepRef[]
  /** 版本库改动的原始状态码（仅「版本库改动」模式有值：M/A/D/C/R/!；2026-12-31） */
  vcsCode?: string
}

export type FileChangeMap = Map<string, FileChangeEntry>

/** 统一变更路径写法（去掉 ./、反斜杠、重复斜杠） */
export function normalizeChangePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/{2,}/g, '/')
}

/** 步骤状态流转：同一文件多次改动时的最终状态 */
function nextStatus(previous: FileChangeStatus | undefined, kind: FileChangeStatus): FileChangeStatus {
  if (!previous) return kind
  if (kind === 'deleted') return 'deleted'
  if (kind === 'created') return 'created'
  // modified：新建过的文件保持 created；其余为 modified
  return previous === 'created' ? 'created' : 'modified'
}

/** 汇总一批步骤里所有成功的文件改动（round 有值时写到每个步骤引用上） */
function collectFromSteps(steps: readonly AgentStep[], round?: number): FileChangeMap {
  const map: FileChangeMap = new Map()
  for (const step of steps) {
    if (step.kind !== 'tool' || step.status !== 'done') continue
    // 旧任务（2026-12-27 之前落盘的步骤）没有 fileChange：退回按 diff.path 记为「修改」
    const change = step.fileChange
    const rawPath = change?.path || step.diff?.path || ''
    if (!rawPath) continue
    const path = normalizeChangePath(rawPath)
    if (!path) continue
    const kind: FileChangeStatus = change?.change ?? 'modified'
    const added = step.diff?.added ?? 0
    const deleted = step.diff?.deleted ?? 0
    let entry = map.get(path)
    if (!entry) {
      entry = { path, change: kind, added: 0, deleted: 0, steps: [] }
      map.set(path, entry)
    }
    entry.change = nextStatus(entry.change, kind)
    entry.added += added
    entry.deleted += deleted
    entry.steps.push({
      stepId: step.id,
      title: step.title,
      change: kind,
      ...(round !== undefined ? { round } : {}),
      startedAt: step.startedAt,
      added,
      deleted,
      ...(step.diff ? { diff: step.diff } : {})
    })
  }
  return map
}

/** 汇总任务步骤里所有成功的文件改动 */
export function collectFileChanges(steps: readonly AgentStep[]): FileChangeMap {
  return collectFromSteps(steps)
}

export interface FileChangeCounts {
  total: number
  created: number
  modified: number
  deleted: number
}

export function fileChangeCounts(map: FileChangeMap): FileChangeCounts {
  const counts: FileChangeCounts = { total: 0, created: 0, modified: 0, deleted: 0 }
  for (const entry of map.values()) {
    counts.total += 1
    counts[entry.change] += 1
  }
  return counts
}

/** 状态角标字母（沿用 svn/git 习惯） */
export function fileChangeLetter(kind: FileChangeStatus): string {
  if (kind === 'created') return 'A'
  if (kind === 'deleted') return 'D'
  return 'M'
}

/** 版本库统一状态码 → 现有三类改动状态（M 修改 / A·R 新增 / D·! 删除 / C·~ 归修改） */
export function vcsCodeToStatus(code: string): FileChangeStatus {
  if (code === 'A' || code === 'R') return 'created'
  if (code === 'D' || code === '!') return 'deleted'
  return 'modified'
}

/** 版本库统一状态码中文名 */
export function vcsCodeLabel(code: string): string {
  switch (code) {
    case 'M':
      return '修改'
    case 'A':
      return '新增'
    case 'D':
      return '删除'
    case 'C':
      return '冲突'
    case 'R':
      return '替换'
    case '!':
      return '缺失'
    case '~':
      return '类型变更'
    case '?':
      return '未跟踪'
    case 'I':
      return '已忽略'
    case 'X':
      return '外部引用'
    default:
      return '变更'
  }
}

/** 状态中文名 */
export function fileChangeLabel(kind: FileChangeStatus): string {
  if (kind === 'created') return '新增'
  if (kind === 'deleted') return '删除'
  return '修改'
}

/** 筛选条件：空集合 = 全部；否则命中任一状态即可 */
export function matchesChangeFilter(entry: FileChangeEntry, active: ReadonlySet<FileChangeStatus>): boolean {
  return active.size === 0 || active.has(entry.change)
}

/** 按筛选条件列出改动文件（按路径升序；未筛选时也排序便于浏览） */
export function listChangedFiles(map: FileChangeMap, active?: ReadonlySet<FileChangeStatus>): FileChangeEntry[] {
  const entries = [...map.values()].filter((entry) => !active || matchesChangeFilter(entry, active))
  entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))
  return entries
}

/** 目录相对路径 + 名称 → 相对工作区路径（正斜杠） */
export function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** 文件大小展示（B / KB / MB / GB；与 svn-git 的 formatFileSize 接近） */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 100 ? Math.round(value) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`
}

/** 修改时间展示：今年 M/D HH:mm，跨年 YYYY/M/D HH:mm；无效值返回 '—' */
export function formatMtime(ms: number, now = new Date()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const md = `${date.getMonth() + 1}/${date.getDate()}`
  return date.getFullYear() === now.getFullYear()
    ? `${md} ${time}`
    : `${date.getFullYear()}/${md} ${time}`
}

/** 目录展示名：路径最后一段（根目录用传入的 fallback） */
export function baseName(path: string): string {
  const clean = path.replace(/[\\/]+$/, '')
  const index = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return index >= 0 ? clean.slice(index + 1) : clean
}

/** 相对工作区路径 → 绝对路径（分隔符跟工作区原样）；本身是绝对路径（工作区外改动）时原样返回（2026-12-30） */
export function toAbsPath(workspace: string, rel: string): string {
  if (!rel) return workspace
  const normalized = rel.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    return workspace.includes('\\') ? normalized.split('/').join('\\') : normalized
  }
  const sep = workspace.includes('\\') ? '\\' : '/'
  const base = workspace.replace(/[\\/]+$/, '')
  return `${base}${sep}${rel.split('/').join(sep)}`
}

/**
 * 改动路径是否在当前任务工作区之外（2026-12-30）：绝对路径且不在 workspace 前缀下。
 * 相对路径算工作区内；Windows 盘符路径不区分大小写比较。
 */
export function isOutsideWorkspace(path: string, workspace: string): boolean {
  if (!path || !workspace) return false
  const p = normalizeChangePath(path)
  if (!p.startsWith('/') && !/^[a-zA-Z]:\//.test(p)) return false
  const w = normalizeChangePath(workspace).replace(/\/+$/, '')
  if (!w) return false
  const isWin = /^[a-zA-Z]:\//.test(p) || /^[a-zA-Z]:\//.test(w)
  const pp = isWin ? p.toLowerCase() : p
  const ww = isWin ? w.toLowerCase() : w
  return !(pp === ww || pp.startsWith(`${ww}/`))
}

/** 变更树节点（过滤视图的树形按目录分组；目录节点不一定有 entry） */
export interface ChangeTreeNode {
  name: string
  /** 相对工作区路径 */
  path: string
  dir: boolean
  entry?: FileChangeEntry
  children?: ChangeTreeNode[]
}

/** 把改动文件列表按目录分组为树（目录在前、同类按名称自然排序；纯函数便于测试） */
export function buildChangeTree(entries: readonly FileChangeEntry[]): ChangeTreeNode[] {
  const roots: ChangeTreeNode[] = []
  const dirMap = new Map<string, ChangeTreeNode>()
  for (const entry of entries) {
    const segments = entry.path.split('/').filter(Boolean)
    if (segments.length === 0) continue
    let siblings = roots
    let prefix = ''
    for (let index = 0; index < segments.length - 1; index += 1) {
      const name = segments[index]
      prefix = prefix ? `${prefix}/${name}` : name
      let dirNode = dirMap.get(prefix)
      if (!dirNode) {
        dirNode = { name, path: prefix, dir: true, children: [] }
        dirMap.set(prefix, dirNode)
        siblings.push(dirNode)
      }
      siblings = dirNode.children as ChangeTreeNode[]
    }
    siblings.push({
      name: segments[segments.length - 1],
      path: entry.path,
      dir: false,
      entry
    })
  }
  const sortNodes = (nodes: ChangeTreeNode[]): void => {
    nodes.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    })
    for (const node of nodes) {
      if (node.children) sortNodes(node.children)
    }
  }
  sortNodes(roots)
  return roots
}

// ---------------------------------------------------------------- 用户轮次（2026-12-29）

/** 轮次标签里用户输入的展示字数（用户定稿） */
export const ROUND_INPUT_SUMMARY_CHARS = 16

/** 按用户轮次归组的改动（含没有改动的轮次，便于展示每轮用户输入摘要） */
export interface FileChangeRound {
  /** 用户可见轮次（1 起：1 = 首轮任务原话，之后每次追问各一轮） */
  round: number
  /** 该轮用户完整输入（首轮取任务原话；追问取 round 步骤 title） */
  input: string
  /** 该轮用户输入时间（首轮 = 任务开始时间；追问 = round 步骤时间） */
  startedAt: number
  /** 该轮改动汇总（path → 状态/行数/步骤） */
  changes: FileChangeMap
  counts: FileChangeCounts
  added: number
  deleted: number
}

export interface FileChangeRoundState {
  task?: string
  steps?: readonly AgentStep[]
  /** 任务开始时间（首轮没有 round 步骤时的时间兜底） */
  startedAt?: number
  /** 当前压缩段号（2026-12-30；段≥2 无首轮任务，第 1 个追问=第 1 轮） */
  segmentIndex?: number
}

/** 轮次标签摘要：折叠空白后取前 maxChars 个字符（按码点，避免 emoji 截半），超长加 … */
export function summarizeRoundInput(
  input: string,
  maxChars = ROUND_INPUT_SUMMARY_CHARS
): string {
  const flat = input.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  if (chars.length <= maxChars) return flat
  return `${chars.slice(0, maxChars).join('')}…`
}

/** 轮次标签文字：第 N 轮 · 输入摘要（输入为空时只显示 第 N 轮） */
export function roundText(
  item: Pick<FileChangeRound, 'round' | 'input'>,
  maxChars = ROUND_INPUT_SUMMARY_CHARS
): string {
  const summary = summarizeRoundInput(item.input, maxChars)
  return summary ? `第 ${item.round} 轮 · ${summary}` : `第 ${item.round} 轮`
}

/**
 * 按用户轮次汇总改动：steps 里 kind='round' 的追问步骤是轮次边界；
 * 第一个 round 步骤之前的所有步骤属于第 1 轮（首轮任务原话 = state.task）。
 * 没有 round 步骤的旧任务/单轮任务只返回第 1 轮。
 */
export function collectFileChangeRounds(
  state: FileChangeRoundState | null | undefined
): FileChangeRound[] {
  if (!state) return []
  const steps = state.steps ?? []
  const firstStart = steps[0]?.startedAt ?? state.startedAt ?? 0
  const buckets: {
    round: number
    input: string
    startedAt: number
    steps: AgentStep[]
  }[] = []
  // 段 1 第 1 轮=首轮任务；段≥2 无首轮任务，第 1 个追问就是第 1 轮（2026-12-30）
  const roundBase = roundBaseOf(state)
  let current = {
    round: roundBase,
    input: roundBase === 1 ? (state.task ?? '').trim() : '',
    startedAt: roundBase === 1 ? (state.startedAt ?? firstStart) : firstStart,
    steps: [] as AgentStep[]
  }
  for (const step of steps) {
    if (step.kind === 'round') {
      buckets.push(current)
      current = {
        round: current.round + 1,
        input: (step.title ?? '').trim(),
        startedAt: step.startedAt || firstStart,
        steps: []
      }
      continue
    }
    current.steps.push(step)
  }
  buckets.push(current)
  // 段≥2 初始桶轮次为 0（首轮追问之前的提示步骤）：不输出
  return buckets
    .filter((bucket) => bucket.round >= 1)
    .map((bucket) => {
      const changes = collectFromSteps(bucket.steps, bucket.round)
      let added = 0
      let deleted = 0
      for (const entry of changes.values()) {
        added += entry.added
        deleted += entry.deleted
      }
      return {
        round: bucket.round,
        input: bucket.input,
        startedAt: bucket.startedAt || firstStart,
        changes,
        counts: fileChangeCounts(changes),
        added,
        deleted
      }
    })
}

/** 合并多个轮次的改动（按轮顺序累加；状态按发生顺序流转；步骤引用保留各自 round） */
export function mergeRoundChanges(
  rounds: readonly Pick<FileChangeRound, 'changes'>[]
): FileChangeMap {
  const merged: FileChangeMap = new Map()
  for (const item of rounds) {
    for (const entry of item.changes.values()) {
      let target = merged.get(entry.path)
      if (!target) {
        target = { path: entry.path, change: entry.change, added: 0, deleted: 0, steps: [] }
        merged.set(entry.path, target)
      } else {
        target.change = nextStatus(target.change, entry.change)
      }
      target.added += entry.added
      target.deleted += entry.deleted
      target.steps.push(...entry.steps)
    }
  }
  return merged
}

/** 未处理轮次（round > ackedRound） */
export function pendingRounds(
  rounds: readonly FileChangeRound[],
  ackedRound = 0
): FileChangeRound[] {
  return rounds.filter((item) => item.round > ackedRound)
}

/** 未处理改动合集（任务横幅 / 文件标签角标计数用） */
export function pendingChanges(
  rounds: readonly FileChangeRound[],
  ackedRound = 0
): FileChangeMap {
  return mergeRoundChanges(pendingRounds(rounds, ackedRound))
}

/** 未处理轮次里最后一个有改动的轮次（没有返回 null；用于「本轮改动」标签与标记已处理目标） */
export function lastPendingChangedRound(
  rounds: readonly FileChangeRound[],
  ackedRound = 0
): FileChangeRound | null {
  for (let index = rounds.length - 1; index >= 0; index -= 1) {
    const item = rounds[index]
    if (item.round <= ackedRound) break
    if (item.counts.total > 0) return item
  }
  return null
}

/** 一次「标记本轮已处理」的批次（与主进程 AgentAckBatch 对齐；2026-12-29） */
export interface AckBatch {
  /** 本批次归档到的用户轮次 */
  toRound: number
  /** 点击时间（ms；旧数据兜底 0） */
  at: number
}

/** 已处理批次分组（按点击顺序；用于菜单按批次回看） */
export interface AckBatchGroup {
  /** 批次序号（1 起，按点击顺序） */
  index: number
  fromRound: number
  toRound: number
  at: number
  /** 本批次覆盖的轮次（连续区间） */
  rounds: FileChangeRound[]
  changes: FileChangeMap
  counts: FileChangeCounts
}

/**
 * 把已处理轮次按点击批次分组：
 * - 正常：按 ackedBatches 顺序，每批覆盖 (上一批 toRound+1 .. 本批 toRound)；
 * - 兼容旧数据：只有 ackedRound 没有批次记录时，视为一个批次；batch 记录落后于 ackedRound 时补一段。
 */
export function ackBatchGroups(
  rounds: readonly FileChangeRound[],
  batches: readonly AckBatch[] | undefined,
  ackedRound = 0
): AckBatchGroup[] {
  const normalized: AckBatch[] = []
  let prev = 0
  for (const item of batches ?? []) {
    if (!item || !Number.isFinite(item.toRound)) continue
    const to = Math.max(0, Math.floor(item.toRound))
    if (to <= prev) continue
    normalized.push({ toRound: to, at: Number.isFinite(item.at) ? item.at : 0 })
    prev = to
  }
  if (ackedRound > prev) normalized.push({ toRound: Math.floor(ackedRound), at: 0 })
  const groups: AckBatchGroup[] = []
  let from = 1
  normalized.forEach((batch, position) => {
    const covered = rounds.filter((item) => item.round >= from && item.round <= batch.toRound)
    const changes = mergeRoundChanges(covered)
    groups.push({
      index: position + 1,
      fromRound: from,
      toRound: batch.toRound,
      at: batch.at,
      rounds: covered,
      changes,
      counts: fileChangeCounts(changes)
    })
    from = batch.toRound + 1
  })
  return groups
}
