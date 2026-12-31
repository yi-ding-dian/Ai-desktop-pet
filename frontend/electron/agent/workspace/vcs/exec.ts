/**
 * 版本库命令执行封装（2026-12-31 移植自 svn-git src/vcs/exec.ts，精简为本页只读所需）。
 *
 * 只保留：超时（超时杀整棵进程树）、输出上限、混合编码解码（diff/内容型输出）。
 * 解析一律走 XML / porcelain 机器格式，与系统语言无关，所以不强制 LC_ALL=C
 * （C locale 下 svn 无法转换中文文件名，会报 E000022）。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'

/** 优雅中断宽限期：先 SIGINT，超时后再 SIGKILL */
const GRACE_MS = 1200
/** 输出上限默认 16MB */
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024

/** 还活着的子进程：应用退出时统一收掉，避免留下孤儿进程 */
const liveChildren = new Set<ChildProcess>()

function trackChild(child: ChildProcess): void {
  liveChildren.add(child)
  child.on('close', () => liveChildren.delete(child))
  child.on('error', () => liveChildren.delete(child))
}

/** 应用退出时杀掉还在跑的子进程（回主进程退出钩子调用） */
export function killAllChildren(): void {
  for (const child of liveChildren) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
      else child.kill('SIGKILL')
    } catch {
      /* 已退出：忽略 */
    }
  }
  liveChildren.clear()
}

/** 杀掉子进程及其派生进程：Unix 杀整个进程组（负 pid）；Windows 用 taskkill 杀进程树 */
function killProcessTree(child: ChildProcess, graceful = false): void {
  const pid = child.pid
  try {
    if (graceful && pid && process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGINT')
      } catch {
        /* 进程已退出：忽略 */
      }
      const timer = setTimeout(() => {
        try {
          process.kill(-pid, 0) // 组里还有进程才杀，避免误伤复用的进程组 ID
          process.kill(-pid, 'SIGKILL')
        } catch {
          /* 组已空 */
        }
      }, GRACE_MS)
      timer.unref()
      return
    }
    if (genericWindows(graceful, pid)) return
    if (process.platform === 'win32') {
      if (pid) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else if (pid) {
      process.kill(-pid, 'SIGKILL')
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    /* ESRCH（进程已退出）等：忽略 */
  }
}

/** Windows 优雅结束：先不带 /F 请求退出，宽限期后再强杀进程树 */
function genericWindows(graceful: boolean, pid: number | undefined): boolean {
  if (!graceful || process.platform !== 'win32') return false
  if (pid) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T'], { stdio: 'ignore', windowsHide: true, timeout: 2000 })
    } catch {
      /* 已退出 */
    }
  }
  const timer = setTimeout(() => {
    try {
      if (pid) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
    } catch {
      /* 已退出 */
    }
  }, GRACE_MS)
  timer.unref()
  return true
}

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })
const utf8Lenient = new TextDecoder('utf-8')
const gb18030 = new TextDecoder('gb18030')

/** 解码可能混合编码的子进程输出（UTF-8 元信息 + GBK 文件内容行）：整块严格 UTF-8 成功就按 UTF-8；
 *  否则整块解两次、按行挑（某行 UTF-8 版含 � 说明不是 UTF-8 → 取 GB18030 版）。 */
export function decodeMixedText(buf: Uint8Array): string {
  try {
    utf8Fatal.decode(buf)
    return utf8Lenient.decode(buf)
  } catch {
    /* 不是纯 UTF-8，往下判 */
  }
  if (buf.includes(0)) return utf8Lenient.decode(buf) // 二进制守卫
  const u = utf8Lenient.decode(buf).split('\n')
  const g = gb18030.decode(buf).split('\n')
  if (u.length !== g.length) return gb18030.decode(buf)
  const out = new Array<string>(u.length)
  for (let i = 0; i < u.length; i += 1) out[i] = u[i].includes('�') ? g[i] : u[i]
  return out.join('\n')
}

export interface RunOptions {
  cwd?: string
  timeoutMs?: number
  /** 输出上限（字节） */
  maxBuffer?: number
  /** 'auto'：按混合编码探测解码（diff / 内容型输出用）；默认 utf8（带路径的机器输出必须用） */
  decode?: 'utf8' | 'auto'
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  /** 超时被杀 */
  timedOut?: boolean
}

export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const spawnOpts = {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
      env: process.env,
      // 独立进程组（Unix）：超时能连孙进程一起杀
      detached: process.platform !== 'win32',
      // 别让子进程弹黑窗（后台常驻模式没有控制台）
      windowsHide: true
    }
    const child = spawn(cmd, args, spawnOpts)
    trackChild(child)

    const dec = (b: Buffer): string => (opts.decode === 'auto' ? decodeMixedText(b) : b.toString('utf8'))
    const maxBuffer = opts.maxBuffer ?? DEFAULT_MAX_BUFFER
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutLen = 0
    let stderrLen = 0
    let done = false

    const finish = (code: number, extra: Partial<RunResult> = {}): RunResult => ({
      code,
      stdout: dec(Buffer.concat(stdout)),
      stderr: dec(Buffer.concat(stderr)),
      ...extra
    })

    const timeout = opts.timeoutMs
      ? setTimeout(() => {
          if (!done) {
            done = true
            killProcessTree(child)
            resolve(finish(-1, { timedOut: true }))
          }
        }, opts.timeoutMs)
      : null

    child.stdout.on('data', (d: Buffer) => {
      if (stdoutLen < maxBuffer) {
        stdout.push(d)
        stdoutLen += d.length
      }
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderrLen < maxBuffer) {
        stderr.push(d)
        stderrLen += d.length
      }
    })
    child.on('error', (err) => {
      if (timeout) clearTimeout(timeout)
      if (done) return
      done = true
      reject(err)
    })
    child.on('close', (code) => {
      if (timeout) clearTimeout(timeout)
      if (done) return
      done = true
      resolve(finish(code ?? -1))
    })
  })
}
