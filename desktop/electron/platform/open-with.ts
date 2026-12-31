/**
 * 「用其它程序打开」平台能力（2026-12-27，移植自 svn-git src/platform/win32.ts 的注册表枚举部分）。
 *
 * - Windows：按扩展名从注册表枚举已关联程序（UserChoice + OpenWithList + OpenWithProgids + 默认关联
 *   + 记事本兜底）；支持用指定程序启动、系统「打开方式」选择器（rundll32 shell32,OpenAs_RunDLL）、
 *   从 .exe 提取图标（System.Drawing，返回 PNG data URL）；
 * - 其它平台：不枚举关联程序（菜单只留「用系统默认程序打开」），选择其他应用 / 指定程序返回不支持。
 *
 * 平台分支只出现在本文件（platform/ 目录）；全部用异步子进程（不阻塞主进程 UI）。
 * 本文件只被主进程引用，preload 不得 import（platform/index.ts 才是 preload 用的无 node 模块入口）。
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TextDecoder, promisify } from 'node:util'
import { isWindows } from './index'
import type { OpenWithAppInfo, OpenWithLaunchResult } from './types'

const execFileAsync = promisify(execFile)

/** 系统「打开方式」选择器哨兵（仅 Windows；与 svn-git 同值） */
export const CHOOSE_OPEN_CMD = '__CHOOSE__'

/** reg.exe 输出用系统码页（中文系统 GBK/936）：用 chcp 探测一次再按对应编码解码 */
let decoderPromise: Promise<TextDecoder> | null = null
function getRegDecoder(): Promise<TextDecoder> {
  if (!decoderPromise) {
    decoderPromise = (async () => {
      let label = 'utf-8'
      try {
        const { stdout } = await execFileAsync('chcp', [], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2000
        })
        const num = /(\d{3,5})/.exec(stdout)?.[1]
        if (num && num !== '65001') {
          const map: Record<string, string> = {
            '936': 'gb18030',
            '932': 'shift_jis',
            '949': 'euc-kr',
            '950': 'big5',
            '1250': 'windows-1250',
            '1251': 'windows-1251',
            '1252': 'windows-1252',
            '1253': 'windows-1253',
            '1254': 'windows-1254',
            '1255': 'windows-1255',
            '1256': 'windows-1256',
            '1257': 'windows-1257',
            '1258': 'windows-1258'
          }
          label = map[num] ?? 'utf-8'
        }
      } catch {
        /* 探测失败按 utf-8 */
      }
      try {
        return new TextDecoder(label)
      } catch {
        return new TextDecoder('utf-8')
      }
    })()
  }
  return decoderPromise
}

async function runReg(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('reg', args, {
      encoding: 'buffer',
      windowsHide: true,
      timeout: 4000
    })
    const decoder = await getRegDecoder()
    return decoder.decode(stdout as unknown as Buffer)
  } catch {
    return ''
  }
}

/** reg 对「空值」输出的占位文案（随系统语言本地化）：过滤掉，别当程序名显示 */
const REG_NOT_SET =
  /^\s*\(\s*(?:value\s+not\s+set|not\s+set|数值未设置|值未设置|未设置|未定义|未設定|設定されていません|설정되지 않음|valeur non définie|nicht festgelegt|non definito|no establecido|не задано)\s*\)\s*$/i

function isRegPlaceholder(value: string): boolean {
  return value.trim() === '' || REG_NOT_SET.test(value)
}

/** 查询键下的命名值（REG_ 类型行；值里可能有空格，保留余下全部） */
async function regQuery(key: string): Promise<Record<string, string>> {
  const text = await runReg(['query', key])
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    const match = trimmed.match(/^(\S+)\s+REG_[A-Z_]+\s+(.*)$/)
    if (match?.[1] && match[1] !== '') out[match[1]] = match[2] ?? ''
  }
  return out
}

/** 查询键的默认值（如 shell\open\command 注册的启动命令） */
async function regDefault(key: string): Promise<string> {
  const text = await runReg(['query', key, '/ve'])
  const line = text.split(/\r?\n/).find((item) => /REG_[A-Z_]+\b/.test(item))
  return line?.trim().match(/^\S+\s+REG_[A-Z_]+\s+(.*)$/)?.[1] ?? ''
}

/** 按扩展名枚举系统已关联程序（exec 保留 %1 占位；最多返回 6 个并带图标 data URL） */
async function scanWindowsApps(ext: string): Promise<OpenWithAppInfo[]> {
  const raw: { name: string; exec: string; iconExe: string }[] = []
  const seen = new Set<string>()
  const add = (command: string): void => {
    const expanded = command.replace(/%SystemRoot%|%windir%/gi, (match) =>
      match.toLowerCase() === '%windir%' ? (process.env.windir ?? '') : (process.env.SystemRoot ?? '')
    )
    if (isRegPlaceholder(expanded)) return
    if (!expanded || /%(?!1)/.test(expanded)) return
    if (seen.has(expanded)) return
    seen.add(expanded)
    const exe =
      /^"([^"]+)"/.exec(expanded)?.[1] ?? /^(\S+)/.exec(expanded)?.[1] ?? ''
    const name =
      exe
        .replace(/\\/g, '/')
        .split('/')
        .pop()
        ?.replace(/\.(exe|com|bat|cmd)$/i, '') ?? exe
    raw.push({ name, exec: expanded, iconExe: exe })
  }

  const base = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.${ext}`
  // 1) 用户选定的默认程序 (UserChoice)
  const progId = (await regQuery(`${base}\\UserChoice`)).ProgId
  if (progId && !progId.startsWith('{')) add(await regDefault(`HKCR\\${progId}\\shell\\open\\command`))
  // 2) 最近使用列表 (OpenWithList MRU1..N，值为程序名如 Code.exe / NOTEPAD.EXE)
  const list = await regQuery(`${base}\\OpenWithList`)
  for (const exeName of Object.values(list).sort((a, b) => a.localeCompare(b))) {
    if (!/\.(exe|com|bat|cmd)$/i.test(exeName)) continue
    const cmd =
      (await regDefault(`HKCR\\Applications\\${exeName}\\shell\\open\\command`)) ||
      (await regDefault(`HKCR\\${exeName.replace(/\.exe$/i, '')}\\shell\\open\\command`))
    add(cmd)
  }
  // 3) 该扩展注册的全部 ProgId
  for (const pid of Object.keys(await regQuery(`HKCR\\.${ext}\\OpenWithProgids`))) {
    add(await regDefault(`HKCR\\${pid}\\shell\\open\\command`))
  }
  // 4) 扩展名默认关联（HKCR\.ext 的默认值 → ProgId）
  const defPid = await regDefault(`HKCR\\.${ext}`)
  if (defPid && !defPid.startsWith('{')) add(await regDefault(`HKCR\\${defPid}\\shell\\open\\command`))
  // 兜底：记事本（保证文本类文件都有可选外部程序）
  if (!raw.some((app) => /notepad/i.test(app.exec))) {
    const noteCmd =
      (await regDefault('HKCR\\Applications\\notepad.exe\\shell\\open\\command')) ||
      (await regDefault('HKCR\\notepad\\shell\\open\\command'))
    if (noteCmd) add(noteCmd)
    else {
      const np = join(process.env.SystemRoot ?? 'C:\\Windows', 'system32', 'notepad.exe')
      if (existsSync(np)) add(`"${np}" "%1"`)
    }
  }

  const picked = raw.slice(0, 6)
  const icons = await Promise.all(picked.map((app) => extractIconDataUrl(app.iconExe)))
  return picked.map((app, index) => ({
    name: app.name,
    exec: app.exec,
    ...(icons[index] ? { icon: icons[index] as string } : {})
  }))
}

/** 从 Windows 系统程序（.exe）提取关联图标为 PNG data URL（按 exe 缓存） */
const iconCache = new Map<string, string | undefined>()
async function extractIconDataUrl(exe: string): Promise<string | undefined> {
  if (!exe || !existsSync(exe)) return undefined
  if (iconCache.has(exe)) return iconCache.get(exe)
  const tmp = join(
    tmpdir(),
    `pet-openwith-icon-${Date.now()}-${Math.random().toString(36).slice(2)}.png`
  )
  const exeQ = exe.replace(/'/g, "''")
  const tmpQ = tmp.replace(/'/g, "''")
  const script = `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Icon]::ExtractAssociatedIcon('${exeQ}'); if($i){$b=$i.ToBitmap(); $b.Save('${tmpQ}',[System.Drawing.Imaging.ImageFormat]::Png); exit 0} exit 1`
  let data: string | undefined
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 8000,
      windowsHide: true
    })
    if (existsSync(tmp)) {
      data = `data:image/png;base64,${readFileSync(tmp).toString('base64')}`
    }
  } catch {
    data = undefined
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 忽略临时文件清理失败 */
    }
  }
  iconCache.set(exe, data)
  return data
}

/** 文件占位符哨兵：先替换进 exec 再拆分 argv（保证含空格路径是一个整体参数） */
const FILE_TOK = '__PET_OPENWITH_FILE__'

/** 还原 .desktop / Windows 注册命令的 Exec 模板并拆成 argv 数组（%1/%f/%u 等替换为文件绝对路径） */
export function parseAppCommand(exec: string, abs: string): string[] {
  const ex = exec
    .replace(/%[fFuU]/g, FILE_TOK)
    .replace(/%1/g, FILE_TOK)
    .replace(/%(?:[cikdDnNvm]|[fFuU]+)/g, '')
  const argv = ex.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+/g) ?? []
  const cmd = argv.map((item) =>
    item
      .replace(/^["']|["']$/g, '')
      .split(FILE_TOK)
      .join(abs)
  )
  if (!/%[fFUu1]/.test(exec)) cmd.push(abs)
  return cmd.filter((item) => item !== '')
}

function launchDetached(cmd: string[]): Promise<OpenWithLaunchResult> {
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd[0], cmd.slice(1), {
        detached: true,
        stdio: 'ignore'
      })
      child.once('error', (err) => resolve({ ok: false, error: err.message }))
      child.once('spawn', () => {
        child.unref()
        resolve({ ok: true })
      })
    } catch (err) {
      resolve({ ok: false, error: (err as Error).message })
    }
  })
}

/** 是否支持「选择其他应用…」（Windows 的系统「打开方式」选择器） */
export function chooseOpenSupported(): boolean {
  return isWindows
}

/** 检测程序结果的会话内缓存（60 秒；装新软件后最多 1 分钟可见） */
const appsCache = new Map<string, { at: number; apps: OpenWithAppInfo[] }>()
const APPS_CACHE_TTL = 60_000

/** 按扩展名列出可用的外部程序（Windows 注册表枚举；其它平台返回空） */
export async function listOpenWithApps(rawExt: string): Promise<OpenWithAppInfo[]> {
  if (!isWindows) return []
  const ext = rawExt.replace(/^\./, '').toLowerCase()
  if (!/^[a-z0-9]+$/.test(ext)) return []
  const cached = appsCache.get(ext)
  if (cached && Date.now() - cached.at < APPS_CACHE_TTL) return cached.apps
  let apps: OpenWithAppInfo[] = []
  try {
    apps = await scanWindowsApps(ext)
  } catch {
    apps = []
  }
  appsCache.set(ext, { at: Date.now(), apps })
  return apps
}

/** 用指定程序打开文件：exec = '__CHOOSE__' 弹系统「打开方式」选择器；否则按注册命令模板启动 */
export async function openWithApp(abs: string, exec: string): Promise<OpenWithLaunchResult> {
  if (!isWindows) return { ok: false, error: '当前平台不支持指定程序打开' }
  if (exec === CHOOSE_OPEN_CMD) {
    return launchDetached(['rundll32.exe', 'shell32.dll,OpenAs_RunDLL', abs])
  }
  try {
    const cmd = parseAppCommand(exec, abs)
    if (cmd.length === 0) return { ok: false, error: '程序启动命令为空' }
    return await launchDetached(cmd)
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}
