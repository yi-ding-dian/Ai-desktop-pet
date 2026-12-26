/**
 * bash 沙箱离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-sandbox
 *
 * 覆盖：执行位置判定/提权判定/中文标签、bwrap 参数构造；
 * Linux 且 bwrap 可用时额外跑真实沙箱（工作区可写、系统只读、/tmp 独立、
 * 断网生效、缓存目录绑定）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  buildBwrapArgs,
  buildWindowsSandboxEnv,
  collectWindowsReadOnlyDirs,
  isSandboxedMode,
  requestsElevation,
  resolveBashSandbox,
  sandboxModeLabel
} from './plan'
import { runCommand } from '../tools/shell'

const ON = { enabled: true, available: true }
const UNAVAILABLE = { enabled: true, available: false }
const OFF = { enabled: false, available: true }

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok - ${name}`))
    .catch((err) => {
      console.error(`FAIL - ${name}`)
      throw err
    })
}

async function main(): Promise<void> {
  await check('Windows 沙箱环境重定向：USERPROFILE/APPDATA/TEMP 指向沙箱目录', () => {
    const env = buildWindowsSandboxEnv('C:\\Users\\me\\win-home')
    assert.equal(env.USERPROFILE, 'C:\\Users\\me\\win-home')
    assert.equal(env.HOME, 'C:\\Users\\me\\win-home')
    assert.equal(env.APPDATA, 'C:\\Users\\me\\win-home\\AppData\\Roaming')
    assert.equal(env.LOCALAPPDATA, 'C:\\Users\\me\\win-home\\AppData\\Local')
    assert.equal(env.TEMP, 'C:\\Users\\me\\win-home\\Temp')
    assert.equal(env.TMP, env.TEMP)
  })

  await check('Windows 只读工具链目录：过滤系统目录/驱动器根/不存在的目录并去重', () => {
    const dirs = collectWindowsReadOnlyDirs({
      execDir: 'C:\\app\\electron',
      pathEnv:
        '"C:\\Tools\\node";C:\\Windows\\System32;C:\\Windows;D:\\;C:\\Program Files\\nodejs;c:\\tools\\node;C:\\Missing;\\\\server\\share',
      exists: (dir) =>
        dir.toLowerCase().startsWith('c:\\') && !dir.toLowerCase().includes('missing'),
      systemRoot: 'C:\\Windows'
    })
    assert.deepEqual(dirs, [
      'C:\\app\\electron',
      'C:\\Tools\\node',
      'C:\\Program Files\\nodejs'
    ])
  })

  await check('执行位置判定：默认沙箱、提权、关闭/不可用降级', () => {
    assert.equal(resolveBashSandbox({}, ON), 'sandbox')
    assert.equal(resolveBashSandbox({ network: true }, ON), 'sandbox-net')
    assert.equal(resolveBashSandbox({ outside: true }, ON), 'host')
    // outside 优先于 network
    assert.equal(resolveBashSandbox({ network: true, outside: true }, ON), 'host')
    assert.equal(resolveBashSandbox({}, OFF), 'host')
    assert.equal(resolveBashSandbox({}, UNAVAILABLE), 'unavailable')
    assert.equal(resolveBashSandbox({ network: true }, UNAVAILABLE), 'unavailable')
    assert.equal(isSandboxedMode('sandbox'), true)
    assert.equal(isSandboxedMode('sandbox-net'), true)
    assert.equal(isSandboxedMode('host'), false)
    assert.equal(isSandboxedMode('unavailable'), false)
  })

  await check('提权判定：仅沙箱生效时 network/outside 需要确认', () => {
    assert.equal(requestsElevation({}, ON), false)
    assert.equal(requestsElevation({ network: true }, ON), true)
    assert.equal(requestsElevation({ outside: true }, ON), true)
    // 沙箱关闭/不可用时本来就在宿主执行，不需要额外确认
    assert.equal(requestsElevation({ outside: true }, OFF), false)
    assert.equal(requestsElevation({ network: true }, UNAVAILABLE), false)
  })

  await check('执行位置中文标签', () => {
    assert.match(sandboxModeLabel('sandbox'), /沙箱内.*断网/)
    assert.match(sandboxModeLabel('sandbox-net'), /沙箱内.*联网/)
    assert.match(sandboxModeLabel('host'), /沙箱外/)
    assert.match(sandboxModeLabel('unavailable'), /不可用/)
  })

  await check('bwrap 参数构造：默认断网/根只读/工作区可写', () => {
    const args = buildBwrapArgs({ command: 'npm test', cwd: '/work', network: false })
    const joined = args.join(' ')
    assert.ok(joined.includes('--ro-bind / /'))
    assert.ok(joined.includes('--tmpfs /tmp'))
    assert.ok(joined.includes('--unshare-net'))
    assert.ok(joined.includes('--unshare-pid'))
    assert.ok(joined.includes('--die-with-parent'))
    assert.ok(joined.includes('--bind /work /work'))
    assert.ok(joined.includes('--chdir /work'))
    // 命令作为最后一个参数，不经过 shell 拼接
    assert.equal(args[args.length - 1], 'npm test')
    assert.deepEqual(args.slice(-4), ['--', '/bin/bash', '-c', 'npm test'])
  })

  await check('bwrap 参数构造：联网模式去掉 --unshare-net，缓存目录在只读根之后绑定', () => {
    const args = buildBwrapArgs({
      command: 'npm install',
      cwd: '/work',
      network: true,
      cacheBinds: [{ host: '/data/cache', guest: '/home/u/.cache' }]
    })
    assert.equal(args.includes('--unshare-net'), false)
    const roIndex = args.indexOf('--ro-bind')
    const cacheIndex = args.indexOf('/data/cache')
    const workIndex = args.lastIndexOf('/work')
    assert.ok(roIndex >= 0 && cacheIndex > roIndex)
    assert.ok(workIndex > cacheIndex)
    assert.deepEqual(args.slice(cacheIndex - 1, cacheIndex + 2), [
      '--bind',
      '/data/cache',
      '/home/u/.cache'
    ])
  })

  await check('bwrap 参数构造：只读缓存挂载用 --ro-bind（浏览器缓存）', () => {
    const args = buildBwrapArgs({
      command: 'npm test',
      cwd: '/work',
      network: false,
      cacheBinds: [
        { host: '/data/cache', guest: '/home/u/.cache' },
        { host: '/home/u/.cache/ms-playwright', guest: '/home/u/.cache/ms-playwright', readOnly: true }
      ]
    })
    const i = args.indexOf('/home/u/.cache/ms-playwright')
    assert.ok(i > 0)
    assert.equal(args[i - 1], '--ro-bind')
    assert.equal(args[i + 1], '/home/u/.cache/ms-playwright')
  })

  const bwrapOk =
    process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0
  if (!bwrapOk) {
    console.log('skip - 真实 bwrap 集成（当前环境无 bwrap）')
    return
  }

  // 工作区不能放 /tmp（沙箱里 /tmp 是独立 tmpfs），放家目录下的临时目录
  const base = fs.mkdtempSync(path.join(os.homedir(), '.pet-sandbox-test-'))
  const work = path.join(base, 'work')
  const guestCache = path.join(base, 'guest-cache')
  const hostCache = path.join(base, 'host-cache')
  fs.mkdirSync(work)
  fs.mkdirSync(guestCache)
  fs.mkdirSync(hostCache)

  const run = (command: string, opts: { network?: boolean; cacheBinds?: Array<{ host: string; guest: string }> } = {}) =>
    runCommand(command, work, 15_000, undefined, {
      command: 'bwrap',
      args: buildBwrapArgs({
        command,
        cwd: work,
        network: opts.network === true,
        cacheBinds: opts.cacheBinds
      })
    })

  try {
    await check('真实沙箱：工作区可写、系统只读、/tmp 独立', async () => {
      const wrote = await run('echo hello > a.txt && cat a.txt')
      assert.equal(wrote.code, 0, wrote.output)
      assert.equal(wrote.output, 'hello')
      assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8').trim(), 'hello')

      const etc = await run('touch /etc/pet-sandbox-test')
      assert.notEqual(etc.code, 0, '写 /etc 应失败')
      assert.equal(fs.existsSync('/etc/pet-sandbox-test'), false)

      const tmpName = `/tmp/pet-sandbox-test-${Date.now()}`
      const tmp = await run(`touch ${tmpName}`)
      assert.equal(tmp.code, 0, tmp.output)
      assert.equal(fs.existsSync(tmpName), false, '沙箱 /tmp 不应写到宿主 /tmp')

      const read = await run('cat /etc/hostname')
      assert.equal(read.code, 0, '系统文件应可读')
    })

    await check('真实沙箱：默认断网（只剩 lo 网卡）', async () => {
      const result = await run('cat /proc/net/dev')
      assert.equal(result.code, 0, result.output)
      const ifaces = result.output
        .split('\n')
        .map((line) => line.split(':')[0]?.trim() ?? '')
        .filter((name) => name.length > 0 && !name.startsWith('Inter-') && !name.startsWith('face'))
      assert.deepEqual(ifaces, ['lo'])
    })

    await check('真实沙箱：缓存目录绑定到宿主沙箱目录', async () => {
      const result = await run(`echo cached > ${guestCache}/f.txt`, {
        cacheBinds: [{ host: hostCache, guest: guestCache }]
      })
      assert.equal(result.code, 0, result.output)
      assert.equal(fs.readFileSync(path.join(hostCache, 'f.txt'), 'utf8').trim(), 'cached')
      assert.equal(fs.existsSync(path.join(guestCache, 'f.txt')), false)
    })
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }

  console.log('sandbox.test 全部通过')
}

void main().catch((err) => {
  console.error(err)
  process.exit(1)
})
