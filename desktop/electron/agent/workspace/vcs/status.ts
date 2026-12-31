/**
 * 版本库只读查询（2026-12-31）：文件标签「版本库改动」模式的数据源。
 *
 * 从 svn-git 定向移植只读核心（exec / detect / status-codes / status 解析 / diff），
 * 只查当前工作区范围，不联网（不 fetch / 不 status -u）：
 *  - 自动识别工作区所属版本库（Git / SVN；同层 .git 优先）；
 *  - Git：`git status --porcelain=v1 -unormal -- .`（输出路径相对仓库根，换算成相对工作区）；
 *  - SVN：`svn status --xml --non-interactive .`（输出路径相对 cwd；输出过大降级 `-N` 浅扫）；
 *  - 未跟踪 / 未版本化（?）、已忽略（I）、外部引用（X）也返回（浏览目录角标显示 ? / I / X；
 *    前端改动计数/仅看改动会过滤掉这些非改动码）；
 *  - diff：Git 用 `git diff HEAD -- <rel>`（无 HEAD 的新仓库退回 --cached + 工作区）；
 *    SVN 用 `svn diff -- <rel>`。
 */
import { statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { XMLParser } from 'fast-xml-parser'
import { resolveWorkspace } from '../workspace'
import { detectRepo, type RepoInfo } from './detect'
import { run, type RunOptions, type RunResult } from './exec'
import { GIT_UNMERGED, mapGitCode, SVN_ITEM_MAP } from './status-codes'
import type {
  VcsDiffResult,
  VcsEntry,
  VcsInfoResult,
  VcsStatusResult,
  VcsType
} from '../../types'

/** svn status --xml 输出上限：超过则降级为 -N 浅扫（防超大工作副本解析卡死） */
const MAX_SVN_STATUS_BYTES = 4 * 1024 * 1024
/** 输出缓冲上限 */
const STATUS_MAX_BUFFER = 32 * 1024 * 1024
const DIFF_MAX_BUFFER = 8 * 1024 * 1024

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' })

type SafeRun = { ok: true; result: RunResult } | { ok: false; error: string }

async function safeRun(cmd: 'git' | 'svn', args: string[], opts: RunOptions): Promise<SafeRun> {
  try {
    const result = await run(cmd, args, opts)
    if (result.timedOut) {
      return { ok: false, error: `${cmd} 命令超时（工作副本过大或磁盘较慢）` }
    }
    return { ok: true, result }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      const name = cmd === 'git' ? 'Git' : 'SVN'
      return { ok: false, error: `未找到 ${cmd} 命令，请先安装 ${name} 命令行工具` }
    }
    return { ok: false, error: (err as Error).message || `${cmd} 执行失败` }
  }
}

function relSlash(from: string, to: string): string {
  return relative(from, to).split('\\').join('/')
}

function normalizeSvnPath(raw: string, workspace: string): string {
  const text = raw.replace(/\\/g, '/')
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) return relSlash(workspace, resolve(text))
  return text.replace(/^\.\//, '')
}

/** svn status --xml 解析（移植自 svn-git status-parse.ts）：未版本化/忽略/外部不列出 */
export function parseSvnStatusXml(stdout: string, workspace: string): VcsEntry[] {
  let doc: { status?: { target?: unknown } }
  try {
    doc = xml.parse(stdout) as { status?: { target?: unknown } }
  } catch {
    return []
  }
  const targets = doc?.status?.target ?? []
  const list: VcsEntry[] = []
  for (const target of Array.isArray(targets) ? targets : [targets]) {
    const entries = (target as { entry?: unknown })?.entry
    if (!entries) continue
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const rec = entry as Record<string, unknown>
      const relPath = normalizeSvnPath(String(rec['@_path'] ?? ''), workspace)
      if (!relPath) continue
      const wc = (rec['wc-status'] ?? {}) as Record<string, unknown>
      const item = String(wc['@_item'] ?? 'none')
      if (item === 'none' || item === 'normal') continue
      const code = SVN_ITEM_MAP[item]
      if (!code) continue
      const isDir = String(wc['@_kind'] ?? rec['@_kind'] ?? 'file') === 'dir'
      list.push({ path: relPath, code, isDir })
    }
  }
  // 缺失目录（item=missing 不带 kind）：存在以它为前缀的子条目即为目录
  for (const entry of list) {
    if (entry.code === '!' && !entry.isDir && list.some((x) => x.path.startsWith(entry.path + '/'))) {
      entry.isDir = true
    }
  }
  return list
}

function unquote(s: string): string {
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s) as string
    } catch {
      return s
    }
  }
  return s
}

/** 去掉仓库根相对路径的 scope 前缀，变成相对工作区路径；不在工作区范围内返回 null */
function stripScope(pathRelRepo: string, scope: string): string | null {
  if (!scope) return pathRelRepo
  if (pathRelRepo === scope) return null
  const prefix = `${scope}/`
  return pathRelRepo.startsWith(prefix) ? pathRelRepo.slice(prefix.length) : null
}

/** git status --porcelain=v1 解析（移植自 svn-git git.ts 的 status 解析） */
export function parseGitStatusPorcelain(stdout: string, scope: string): VcsEntry[] {
  const list: VcsEntry[] = []
  for (const line of stdout.split('\n')) {
    if (!line || line.length < 4) continue
    const xy = line.slice(0, 2)
    if (xy === '!!') {
      // 已忽略（.gitignore 命中）→ 'I'（仅浏览角标显示；--ignored 输出目录带尾斜杠）
      let relIgnoredRepo = unquote(line.slice(3).trim())
      if (relIgnoredRepo.endsWith('/')) relIgnoredRepo = relIgnoredRepo.slice(0, -1)
      const ignoredPath = stripScope(relIgnoredRepo, scope)
      if (ignoredPath !== null) list.push({ path: ignoredPath, code: 'I', isDir: false })
      continue
    }
    let rest = line.slice(3)
    let origRaw: string | undefined
    const arrow = rest.indexOf(' -> ')
    if (arrow > 0) {
      origRaw = unquote(rest.slice(0, arrow).trim())
      rest = rest.slice(arrow + 4)
    }
    let relPathRepo = unquote(rest.trim())
    if (relPathRepo.endsWith('/')) relPathRepo = relPathRepo.slice(0, -1)
    const main = mapGitCode(xy[0] ?? ' ')
    const wc = mapGitCode(xy[1] ?? ' ')
    // 未合并状态整对判断（AA/DD/AU… 拆开会被当成新增）
    let code = GIT_UNMERGED.has(xy) ? 'C' : main === ' ' ? wc : main
    if (code === ' ') continue
    // 工作区列删除（" D"）= 磁盘缺失（可 checkout 恢复），只有 index 列 D（git rm）才是版本库删除
    if (code === 'D' && xy[0] !== 'D') code = '!'
    const path = stripScope(relPathRepo, scope)
    if (path === null) continue
    const origPath = origRaw !== undefined ? (stripScope(origRaw, scope) ?? undefined) : undefined
    list.push({ path, code, isDir: false, ...(origPath ? { origPath } : {}) })
  }
  return list
}

/** 磁盘信息：是否目录 + 最后修改时间（ms）；已删除/缺失条目返回 { isDir: false, mtime: 0 } */
function statOnDisk(workspace: string, rel: string): { isDir: boolean; mtime: number } {
  try {
    const st = statSync(join(workspace, rel))
    return { isDir: st.isDirectory(), mtime: Math.round(st.mtimeMs) }
  } catch {
    return { isDir: false, mtime: 0 }
  }
}

function sortEntries(entries: VcsEntry[]): VcsEntry[] {
  entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }))
  return entries
}

function workspaceOf(rawWorkspace: unknown): { workspace: string; repo: RepoInfo | null } | { error: string } {
  if (typeof rawWorkspace !== 'string') return { error: '工作区不能为空' }
  let workspace: string
  try {
    workspace = resolveWorkspace(rawWorkspace)
  } catch (err) {
    return { error: (err as Error).message || '工作区无效' }
  }
  return { workspace, repo: detectRepo(workspace) }
}

/** 工作区属于哪种版本库（轻量：只向上找 .git / .svn，不跑命令） */
export function getVcsInfo(rawWorkspace: unknown): VcsInfoResult {
  const info = workspaceOf(rawWorkspace)
  if ('error' in info) return { ok: false, error: info.error }
  return { ok: true, type: info.repo ? info.repo.type : null }
}

function readableError(result: RunResult): string {
  const text = result.stderr.trim().split('\n').filter(Boolean).slice(0, 3).join(' ')
  return text || `命令失败（退出码 ${result.code}）`
}

async function gitStatus(repo: RepoInfo, workspace: string): Promise<VcsStatusResult> {
  const res = await safeRun(
    'git',
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-unormal', '--ignored', '--', '.'],
    { cwd: workspace, timeoutMs: 20_000, maxBuffer: STATUS_MAX_BUFFER }
  )
  if (!res.ok) return { ok: false, error: res.error }
  if (res.result.code !== 0) return { ok: false, error: readableError(res.result) }
  const scope = relSlash(repo.root, workspace)
  const entries = parseGitStatusPorcelain(res.result.stdout, scope)
  for (const entry of entries) {
    const st = statOnDisk(workspace, entry.path)
    entry.isDir = st.isDir
    entry.mtime = st.mtime
  }
  return { ok: true, type: 'git', entries: sortEntries(entries) }
}

async function svnStatus(workspace: string): Promise<VcsStatusResult> {
  const args = ['status', '--xml', '--non-interactive', '--no-ignore', '.']
  let res = await safeRun('svn', args, {
    cwd: workspace,
    timeoutMs: 30_000,
    maxBuffer: STATUS_MAX_BUFFER
  })
  if (!res.ok) return { ok: false, error: res.error }
  if (res.result.code !== 0) return { ok: false, error: readableError(res.result) }
  let shallow = false
  // 超大工作副本：输出过大时降级为只看当前目录直接子项（svn-git 同策略，防解析卡死）
  if (res.result.stdout.length > MAX_SVN_STATUS_BYTES) {
    shallow = true
    res = await safeRun('svn', ['status', '--xml', '--non-interactive', '--no-ignore', '-N', '.'], {
      cwd: workspace,
      timeoutMs: 30_000,
      maxBuffer: STATUS_MAX_BUFFER
    })
    if (!res.ok) return { ok: false, error: res.error }
    if (res.result.code !== 0) return { ok: false, error: readableError(res.result) }
  }
  const entries = parseSvnStatusXml(res.result.stdout, workspace)
  // 未版本化目录的 kind 属性可能缺失：用磁盘信息补 isDir；同时记录 mtime（角标定位「最近」排序用）
  for (const entry of entries) {
    const st = statOnDisk(workspace, entry.path)
    if (!entry.isDir) entry.isDir = st.isDir
    entry.mtime = st.mtime
  }
  return { ok: true, type: 'svn', entries: sortEntries(entries), ...(shallow ? { shallow: true } : {}) }
}

/** 查询工作区的版本库改动（自动识别 Git / SVN） */
export async function getVcsStatus(rawWorkspace: unknown): Promise<VcsStatusResult> {
  const info = workspaceOf(rawWorkspace)
  if ('error' in info) return { ok: false, error: info.error }
  if (!info.repo) return { ok: false, error: '当前工作区不是 Git / SVN 工作副本' }
  return info.repo.type === 'git'
    ? gitStatus(info.repo, info.workspace)
    : svnStatus(info.workspace)
}

/** 校验工作区内相对路径（允许目标已删除；拒绝绝对路径 / .. / NUL / UNC） */
function normalizeRel(rawRel: unknown): string | { error: string } {
  if (typeof rawRel !== 'string') return { error: '文件路径无效' }
  const text = rawRel.trim().replace(/\\/g, '/')
  if (!text) return { error: '文件路径不能为空' }
  if (text.includes('\0')) return { error: '文件路径包含非法字符' }
  if (text.startsWith('/') || text.startsWith('\\\\') || /^[a-zA-Z]:/.test(text)) {
    return { error: '文件路径超出工作区范围' }
  }
  const segments: string[] = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') return { error: '文件路径超出工作区范围' }
    segments.push(segment)
  }
  if (segments.length === 0) return { error: '文件路径不能为空' }
  return segments.join('/')
}

async function gitDiff(workspace: string, rel: string): Promise<VcsDiffResult> {
  const head = await safeRun('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: workspace,
    timeoutMs: 5000
  })
  if (!head.ok) return { ok: false, error: head.error }
  const diffOpts: RunOptions = {
    cwd: workspace,
    timeoutMs: 20_000,
    decode: 'auto',
    maxBuffer: DIFF_MAX_BUFFER
  }
  if (head.result.code === 0) {
    const res = await safeRun('git', ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--', rel], diffOpts)
    if (!res.ok) return { ok: false, error: res.error }
    if (res.result.code !== 0) return { ok: false, error: readableError(res.result) }
    return { ok: true, output: res.result.stdout }
  }
  // 尚无提交（空仓库）：已暂存（对比空树）+ 未暂存两段拼接
  const staged = await safeRun('git', ['-c', 'core.quotepath=false', 'diff', '--cached', '--', rel], diffOpts)
  if (!staged.ok) return { ok: false, error: staged.error }
  const work = await safeRun('git', ['-c', 'core.quotepath=false', 'diff', '--', rel], diffOpts)
  if (!work.ok) return { ok: false, error: work.error }
  const output = [staged.result.stdout, work.result.stdout].filter((s) => s.length > 0).join('\n')
  return { ok: true, output }
}

async function svnDiff(workspace: string, rel: string): Promise<VcsDiffResult> {
  const res = await safeRun('svn', ['diff', '--non-interactive', '--', rel], {
    cwd: workspace,
    timeoutMs: 20_000,
    decode: 'auto',
    maxBuffer: DIFF_MAX_BUFFER
  })
  if (!res.ok) return { ok: false, error: res.error }
  if (res.result.code !== 0) return { ok: false, error: readableError(res.result) }
  return { ok: true, output: res.result.stdout }
}

/** 单文件版本库 diff（Git / SVN 自动识别） */
export async function getVcsDiff(rawWorkspace: unknown, rawRel: unknown): Promise<VcsDiffResult> {
  const info = workspaceOf(rawWorkspace)
  if ('error' in info) return { ok: false, error: info.error }
  if (!info.repo) return { ok: false, error: '当前工作区不是 Git / SVN 工作副本' }
  const rel = normalizeRel(rawRel)
  if (typeof rel !== 'string') return { ok: false, error: rel.error }
  return info.repo.type === 'git'
    ? gitDiff(info.workspace, rel)
    : svnDiff(info.workspace, rel)
}

export type { VcsType }
