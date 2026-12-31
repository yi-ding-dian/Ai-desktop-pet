/**
 * 磁盘门诊目标收集（对齐 Python 端 targets_posix / targets_windows / targets / drives / build / render）。
 */
import { promises as fsp, statfsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { formatBytes, type CleanupTarget, type DiskReport, type DriveUsage } from './models'
import {
  addDirTarget,
  addFileListTarget,
  addFileTarget,
  addMultiDirTarget,
  profileDirs
} from './scan'

export const DEFAULT_BUDGET_SECONDS = 5.0

function isWindows(): boolean {
  return process.platform === 'win32'
}

export function driveUsageFor(root: string, label: string): DriveUsage[] {
  try {
    const stats = statfsSync(root)
    const total = Number(stats.blocks) * Number(stats.bsize)
    const free = Number(stats.bavail) * Number(stats.bsize)
    if (total <= 0) return []
    return [{ label, total, used: Math.max(0, total - free), free }]
  } catch {
    return []
  }
}

export function posixDrives(): DriveUsage[] {
  return driveUsageFor('/', '/')
}

export function windowsDrives(): DriveUsage[] {
  if (!isWindows()) return posixDrives()
  const drives: DriveUsage[] = []
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    drives.push(...driveUsageFor(`${letter}:\\`, `${letter}:`))
  }
  if (drives.length === 0) return driveUsageFor('C:\\', 'C:')
  return drives
}

async function posixTargets(env: NodeJS.ProcessEnv, deadlineMs: number): Promise<CleanupTarget[]> {
  const home = env.HOME || os.homedir()
  const cache = env.XDG_CACHE_HOME || path.join(home, '.cache')
  const targets: CleanupTarget[] = []
  await addDirTarget(targets, '用户缓存目录', cache, {
    cleanable: true,
    note: '应用缓存；正在使用的文件会被跳过。',
    deadlineMs,
    key: 'user_cache'
  })
  await addDirTarget(targets, '系统临时目录', '/tmp', {
    cleanable: true,
    note: '重启后通常会自动清理；正在使用的文件不要删。',
    deadlineMs
  })
  await addDirTarget(targets, '回收站', path.join(home, '.local', 'share', 'Trash'), {
    cleanable: false,
    note: '清空回收站才会释放；请用文件管理器清空。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addDirTarget(targets, '下载文件夹', path.join(home, 'Downloads'), {
    cleanable: false,
    note: '个人文件，按需自行整理。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addMultiDirTarget(
    targets,
    '浏览器缓存',
    [
      path.join(cache, 'google-chrome'),
      path.join(cache, 'microsoft-edge'),
      path.join(cache, 'mozilla', 'firefox')
    ],
    {
      cleanable: true,
      note: '浏览器缓存；更稳妥的是在浏览器设置里清理。',
      deadlineMs,
      key: 'browser_cache'
    }
  )
  return targets
}

async function windowsTargets(env: NodeJS.ProcessEnv, deadlineMs: number): Promise<CleanupTarget[]> {
  const local = env.LOCALAPPDATA || ''
  const roaming = env.APPDATA || ''
  const profile = env.USERPROFILE || ''
  const windir = env.SystemRoot || env.WINDIR || 'C:\\Windows'
  const temp = env.TEMP || env.TMP || os.tmpdir()
  const systemDrive = (env.SystemDrive || 'C:').replace(/[\\/]+$/, '') + '\\'
  void roaming
  const targets: CleanupTarget[] = []

  const tempName = path.win32.basename(temp.replace(/[\\/]+$/, '')).toLowerCase()
  await addDirTarget(targets, '用户临时文件', temp, {
    cleanable: true,
    note: '正在使用的文件会被跳过；可在系统「存储感知」/磁盘清理里勾选删除。',
    deadlineMs,
    key: tempName === 'temp' || tempName === 'tmp' ? 'user_temp' : ''
  })
  await addDirTarget(targets, '系统临时文件', path.win32.join(windir, 'Temp'), {
    cleanable: true,
    note: '部分文件被系统占用；建议用磁盘清理，不要强行删除。',
    deadlineMs
  })
  await addDirTarget(
    targets,
    'Windows 更新下载缓存',
    path.win32.join(windir, 'SoftwareDistribution', 'Download'),
    {
      cleanable: true,
      note: 'Windows 更新的下载缓存；用系统「磁盘清理」清理最稳妥。',
      deadlineMs
    }
  )
  const explorer = path.win32.join(local, 'Microsoft', 'Windows', 'Explorer')
  let thumbFiles: string[] = []
  try {
    thumbFiles = (await fsp.readdir(explorer))
      .filter((name) => /^(thumbcache_|iconcache_)/i.test(name))
      .map((name) => path.win32.join(explorer, name))
  } catch {
    thumbFiles = []
  }
  await addFileListTarget(targets, '缩略图/图标缓存', thumbFiles, explorer, {
    cleanable: true,
    note: '资源管理器会自动重建；只处理 thumbcache/iconcache 文件。',
    key: 'thumbnails'
  })
  if (local) {
    const suffixes = ['Cache', 'Code Cache', 'GPUCache', path.win32.join('Service Worker', 'CacheStorage')]
    const chrome = await profileDirs(
      path.win32.join(local, 'Google', 'Chrome', 'User Data'),
      suffixes
    )
    await addMultiDirTarget(targets, 'Chrome 缓存', chrome, {
      cleanable: true,
      note: '浏览器缓存；更稳妥的是在 Chrome「清除浏览数据」里清理。',
      deadlineMs,
      key: 'chrome_cache'
    })
    const edge = await profileDirs(
      path.win32.join(local, 'Microsoft', 'Edge', 'User Data'),
      suffixes
    )
    await addMultiDirTarget(targets, 'Edge 缓存', edge, {
      cleanable: true,
      note: '浏览器缓存；更稳妥的是在 Edge「清除浏览数据」里清理。',
      deadlineMs,
      key: 'edge_cache'
    })
    const firefoxRoot = path.win32.join(local, 'Mozilla', 'Firefox', 'Profiles')
    const firefox: string[] = []
    try {
      for (const entry of await fsp.readdir(firefoxRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const candidate = path.win32.join(firefoxRoot, entry.name, 'cache2')
        try {
          if ((await fsp.stat(candidate)).isDirectory()) firefox.push(candidate)
        } catch {
          continue
        }
      }
    } catch {
      /* ignore */
    }
    await addMultiDirTarget(targets, 'Firefox 缓存', firefox, {
      cleanable: true,
      note: '浏览器缓存；可在 Firefox「清除最近的历史记录」里清理。',
      deadlineMs,
      key: 'firefox_cache'
    })
  }
  await addDirTarget(targets, '回收站', path.win32.join(systemDrive, '$Recycle.Bin'), {
    cleanable: false,
    note: '清空回收站才会释放；请用桌面回收站或系统「存储感知」。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addDirTarget(targets, '下载文件夹', profile ? path.win32.join(profile, 'Downloads') : '', {
    cleanable: false,
    note: '这里是你的个人文件，按需自行整理，小兔不会自动清理。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addFileTarget(targets, '休眠文件', path.win32.join(systemDrive, 'hiberfil.sys'), {
    cleanable: false,
    note: '不用休眠时可在管理员终端执行 powercfg /h off；不要直接删文件。'
  })
  await addFileTarget(targets, '分页文件', path.win32.join(systemDrive, 'pagefile.sys'), {
    cleanable: false,
    note: '系统虚拟内存文件，由 Windows 管理；不要删除。'
  })
  await addDirTarget(targets, 'WinSxS（组件存储）', path.win32.join(windir, 'WinSxS'), {
    cleanable: false,
    note: '严禁手动删除；需要清理请用 DISM /Online /Cleanup-Image /StartComponentCleanup。',
    deadlineMs,
    capSeconds: 0.8
  })
  await addDirTarget(targets, 'Windows Installer 缓存', path.win32.join(windir, 'Installer'), {
    cleanable: false,
    note: '卸载/修复程序需要，不要删除。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addDirTarget(targets, '旧系统备份 Windows.old', path.win32.join(systemDrive, 'Windows.old'), {
    cleanable: false,
    note: '请用系统「磁盘清理」删除，不要手动删。',
    deadlineMs,
    capSeconds: 0.5
  })
  await addDirTarget(
    targets,
    '安装包缓存 Package Cache',
    local ? path.win32.join(local, 'Package Cache') : '',
    {
      cleanable: false,
      note: '修复/卸载程序可能要用；不建议手动清空。',
      deadlineMs,
      capSeconds: 0.5
    }
  )
  return targets
}

export async function collectTargets(
  platformName: string,
  env: NodeJS.ProcessEnv,
  deadlineMs: number
): Promise<CleanupTarget[]> {
  if (platformName === 'win32') return windowsTargets(env, deadlineMs)
  return posixTargets(env, deadlineMs)
}

export async function resolveCleanTargets(
  platformName?: string,
  env?: NodeJS.ProcessEnv,
  budgetSeconds = 2.0
): Promise<CleanupTarget[]> {
  const platform = platformName ?? process.platform
  const envMap = env ?? process.env
  const deadlineMs = Date.now() + Math.max(0.5, budgetSeconds) * 1000
  const targets = await collectTargets(platform, envMap, deadlineMs)
  return targets.filter((item) => item.key !== '' && item.paths.length > 0)
}

export async function buildDiskReport(
  platformName?: string,
  env?: NodeJS.ProcessEnv,
  budgetSeconds = DEFAULT_BUDGET_SECONDS
): Promise<DiskReport> {
  const platform = platformName ?? process.platform
  const started = Date.now()
  const deadlineMs = started + Math.max(0.5, budgetSeconds) * 1000
  const drives = platform === 'win32' ? windowsDrives() : posixDrives()
  const targets = await collectTargets(platform, env ?? process.env, deadlineMs)
  return {
    drives,
    targets,
    scan_seconds: Math.round(((Date.now() - started) / 1000) * 100) / 100
  }
}

// ---------------------------------------------------------------- 渲染

export function displayPath(rawPath: string, env: NodeJS.ProcessEnv): string {
  if (!rawPath) return ''
  const keys = ['TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'HOME']
  const rendered = rawPath.split('、').map((part) => {
    let text = part
    for (const key of keys) {
      const value = env[key]
      if (!value) continue
      if (text.toLowerCase().startsWith(value.toLowerCase())) {
        text = `%${key}%${text.slice(value.length)}`
        break
      }
    }
    return text
  })
  let text = rendered.join('、')
  if (text.length > 160) text = `${text.slice(0, 157)}...`
  return text
}

function percent(used: number, total: number): number {
  if (total <= 0) return 0
  return Math.round((used * 100) / total)
}

export function renderReport(report: DiskReport, env?: NodeJS.ProcessEnv): string {
  const envMap = env ?? process.env
  const lines: string[] = []
  if (report.drives.length > 0) {
    lines.push('磁盘容量（本地磁盘）：')
    for (const drive of report.drives) {
      lines.push(
        `- ${drive.label} 总 ${formatBytes(drive.total)}，` +
          `已用 ${formatBytes(drive.used)}，` +
          `可用 ${formatBytes(drive.free)}` +
          `（已用 ${percent(drive.used, drive.total)}%）`
      )
    }
  } else {
    lines.push('磁盘容量：没有读取到本地磁盘信息。')
  }
  const cleanable = report.targets.filter((item) => item.cleanable && item.size > 0)
  const needsConfirm = report.targets.filter((item) => !item.cleanable && item.size > 0)
  if (cleanable.length > 0) {
    lines.push('')
    lines.push('可清理的临时/缓存（只读统计，未删除）：')
    for (const item of cleanable.slice().sort((a, b) => b.size - a.size)) {
      const prefix = item.truncated ? '≥' : ''
      lines.push(`- ${item.label}：${prefix}${formatBytes(item.size)}（${item.files} 个文件）`)
      const display = displayPath(item.path, envMap)
      if (display) lines.push(`  位置：${display}`)
      if (item.note) lines.push(`  ${item.note}`)
    }
  }
  const cleanKeys = cleanable.filter((item) => item.key !== '')
  if (cleanKeys.length > 0) {
    lines.push('')
    lines.push('小兔可代清理（会先弹确认气泡；clean_disk 的 targets 用下列 key）：')
    for (const item of cleanKeys.slice().sort((a, b) => b.size - a.size)) {
      const prefix = item.truncated ? '≥' : ''
      lines.push(`- ${item.key}：${item.label}（${prefix}${formatBytes(item.size)}）`)
    }
  }
  if (needsConfirm.length > 0) {
    lines.push('')
    lines.push('需要你确认 / 不建议直接删：')
    for (const item of needsConfirm.slice().sort((a, b) => b.size - a.size)) {
      const prefix = item.truncated ? '≥' : ''
      lines.push(`- ${item.label}：${prefix}${formatBytes(item.size)}（${item.files} 个文件）`)
      const display = displayPath(item.path, envMap)
      if (display) lines.push(`  位置：${display}`)
      if (item.note) lines.push(`  ${item.note}`)
    }
  }
  if (report.targets.some((item) => item.truncated)) {
    lines.push('')
    lines.push('注：标有“≥”的目录扫描超时/超出预算，实际占用可能更大。')
  }
  lines.push('')
  lines.push('本次只做了读取统计，没有删除任何文件。')
  return lines.join('\n')
}
