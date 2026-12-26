/**
 * MCP 域入口（主进程）：解析配置路径与内置 Playwright 运行时路径并初始化管理器。
 * 应用启动时 initMcp()；退出时 mcpManager.shutdown()。
 */
import { app } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { mcpManager } from './manager'

export { mcpManager }

export function initMcp(): void {
  const configPath = join(app.getPath('userData'), 'mcp.json')
  // 打包后：extraResources 把 resources/mcp → process.resourcesPath/mcp；
  // 开发时：npm run dev 先执行 prepare:mcp-runtime 生成 resources/mcp（appPath/resources/mcp），
  // 再退到 frontend/node_modules/@playwright/mcp/cli.js（appPath/process.cwd 兜底）
  const candidates = [
    join(process.resourcesPath, 'mcp', 'node_modules', '@playwright', 'mcp', 'cli.js'),
    join(app.getAppPath(), 'resources', 'mcp', 'node_modules', '@playwright', 'mcp', 'cli.js'),
    join(app.getAppPath(), 'node_modules', '@playwright', 'mcp', 'cli.js'),
    join(process.cwd(), 'node_modules', '@playwright', 'mcp', 'cli.js')
  ]
  const playwrightCliPath = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  // Playwright MCP 的截图/页面快照默认写到 cwd/.playwright-mcp：放 userData 下，别污染项目/应用目录
  const builtinCwd = join(app.getPath('userData'), 'mcp', 'playwright')
  try {
    mkdirSync(builtinCwd, { recursive: true })
  } catch {
    /* 建目录失败时退回继承 cwd */
  }
  mcpManager.init({
    configPath,
    playwrightCliPath,
    nodeCommand: process.execPath,
    nodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
    builtinCwd
  })
  console.log(`[mcp] 初始化：配置 ${configPath}；内置运行时 ${playwrightCliPath}`)
}
