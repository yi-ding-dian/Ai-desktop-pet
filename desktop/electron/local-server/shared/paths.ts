/**
 * 用户数据目录解析（对齐 Python 端 shared/paths.py）。
 *
 * 优先级：PET_DATA_DIR 环境变量 → 主进程显式配置（configureDataDir，来自 Electron
 * app.getPath('userData')）→ 平台默认（Linux ~/.config/ai-desktop-pet、
 * Windows %APPDATA%/ai-desktop-pet）。
 */
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_DATA_DIR_NAME = 'ai-desktop-pet'

let configuredDataDir = ''

/** 主进程启动时注入 userData 路径（与传给 Python 的 PET_DATA_DIR 同源）。 */
export function configureDataDir(dir: string): void {
  configuredDataDir = (dir || '').trim()
}

function fallbackDir(): string {
  if (process.platform === 'win32') {
    const appData = (process.env.APPDATA ?? '').trim()
    if (appData) return join(appData, DEFAULT_DATA_DIR_NAME)
  }
  return join(homedir(), '.config', DEFAULT_DATA_DIR_NAME)
}

export function getDataDir(): string {
  const env = (process.env.PET_DATA_DIR ?? '').trim()
  if (env) return env
  if (configuredDataDir) return configuredDataDir
  return fallbackDir()
}

export function ensureDataDir(): string {
  const dir = getDataDir()
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getConfigPath(): string {
  return join(getDataDir(), 'config.toml')
}
