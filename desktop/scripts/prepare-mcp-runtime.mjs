/**
 * 准备内置 MCP 运行时（2026-12-26）：把 @playwright/mcp + playwright-core 复制到
 * resources/mcp/node_modules/（electron-builder extraResources 随安装包带上）。
 *
 * 只带运行时必需文件：排除 playwright-core/types、*.d.ts 等类型/文档（省约 2MB）；
 * 不复制完整 playwright 包（@playwright/mcp 的 cli.js 只用 playwright-core）。
 */
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const destRoot = path.join(root, 'resources', 'mcp', 'node_modules')

const items = [
  [path.join(root, 'node_modules', '@playwright', 'mcp'), path.join(destRoot, '@playwright', 'mcp')],
  [path.join(root, 'node_modules', 'playwright-core'), path.join(destRoot, 'playwright-core')]
]

for (const [from, to] of items) {
  if (!existsSync(from)) {
    console.error(`[mcp-runtime] 缺少依赖：${from}（先执行 npm install）`)
    process.exit(1)
  }
}

rmSync(destRoot, { recursive: true, force: true })
mkdirSync(destRoot, { recursive: true })

const filter = (src) => {
  const base = path.basename(src)
  if (base === 'types') return false
  if (base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) return false
  return true
}

for (const [from, to] of items) {
  cpSync(from, to, { recursive: true, filter })
}

console.log('[mcp-runtime] 已复制 @playwright/mcp + playwright-core → resources/mcp/node_modules')
