/**
 * 版本库改动只读查询离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:vcs
 *
 * 覆盖：svn status --xml 解析（过滤未版本化/忽略/外部、缺目录、冲突/替换）、
 * git porcelain 解析（scope 前缀、重命名、未合并冲突、工作区删除→缺失、未跟踪过滤）、
 * unified diff 解析，以及真实 git 仓库与临时 svn 工作副本的 getVcsInfo/getVcsStatus/getVcsDiff。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseUnifiedDiff } from '../../../../src/work/files/lib/vcs-diff'
import {
  getVcsDiff,
  getVcsInfo,
  getVcsStatus,
  parseGitStatusPorcelain,
  parseSvnStatusXml
} from './status'

let passed = 0
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`ok - ${name}`)
    })
    .catch((err) => {
      console.error(`FAIL - ${name}`)
      console.error(err)
      process.exitCode = 1
      throw err
    })
}

async function main(): Promise<void> {
  await check('parseSvnStatusXml：保留未版本化(?)/忽略(I)/外部(X)，映射状态码，缺目录判定', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="src/main.c"><wc-status item="modified" props="none" revision="10"></wc-status></entry>
<entry path="src/new.c"><wc-status item="added" props="none"></wc-status></entry>
<entry path="old.c"><wc-status item="deleted" props="none"></wc-status></entry>
<entry path="missing.c"><wc-status item="missing" props="none"></wc-status></entry>
<entry path="conflict.c"><wc-status item="conflicted" props="none"></wc-status></entry>
<entry path="rep.c"><wc-status item="replaced" props="none"></wc-status></entry>
<entry path="untracked.c"><wc-status item="unversioned" props="none"></wc-status></entry>
<entry path="ignored.log"><wc-status item="ignored" props="none"></wc-status></entry>
<entry path="ext"><wc-status item="external" props="none"></wc-status></entry>
<entry path="dir-missing"><wc-status item="missing" props="none"></wc-status></entry>
<entry path="dir-missing/a.c"><wc-status item="missing" props="none"></wc-status></entry>
</target>
</status>`
    const entries = parseSvnStatusXml(xml, '/tmp/ws')
    const codes = new Map(entries.map((e) => [e.path, e.code]))
    assert.equal(codes.get('src/main.c'), 'M')
    assert.equal(codes.get('src/new.c'), 'A')
    assert.equal(codes.get('old.c'), 'D')
    assert.equal(codes.get('missing.c'), '!')
    assert.equal(codes.get('conflict.c'), 'C')
    assert.equal(codes.get('rep.c'), 'R')
    assert.equal(codes.get('untracked.c'), '?')
    assert.equal(codes.get('ignored.log'), 'I')
    assert.equal(codes.get('ext'), 'X')
    const dirEntry = entries.find((e) => e.path === 'dir-missing')
    assert.equal(dirEntry?.isDir, true)
  })

  await check('parseGitStatusPorcelain：scope 换算、重命名、冲突、工作区删除→缺失、未跟踪?/忽略I', () => {
    // git porcelain 输出路径相对仓库根：工作区是仓库子目录时条目带 scope 前缀
    const out = [
      ' M frontend/src/a.ts',
      'A  frontend/src/b.ts',
      '?? frontend/src/untracked.ts',
      'R  frontend/old/name.ts -> frontend/src/renamed.ts',
      'AA frontend/src/conflict.ts',
      ' D frontend/src/gone.ts',
      '!! frontend/node_modules/',
      ' M ../outside/x.ts',
      'M  other/y.ts',
      ''
    ].join('\n')
    const entries = parseGitStatusPorcelain(out, 'frontend')
    const map = new Map(entries.map((e) => [e.path, e]))
    assert.equal(map.get('src/a.ts')?.code, 'M')
    assert.equal(map.get('src/b.ts')?.code, 'A')
    assert.equal(map.get('src/untracked.ts')?.code, '?')
    assert.equal(map.get('src/renamed.ts')?.code, 'R')
    assert.equal(map.get('src/renamed.ts')?.origPath, 'old/name.ts')
    assert.equal(map.get('src/conflict.ts')?.code, 'C')
    assert.equal(map.get('src/gone.ts')?.code, '!')
    assert.equal(map.get('node_modules')?.code, 'I')
    assert.equal(map.get('other/y.ts'), undefined)
    // 仓库根为工作区（scope 为空）：路径原样保留
    const rootEntries = parseGitStatusPorcelain(' M src/a.ts\n', '')
    assert.equal(rootEntries[0]?.path, 'src/a.ts')
  })

  await check('parseUnifiedDiff：hunk 行号与增删计数；无 hunk 返回 null', () => {
    const diffText = [
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,3 @@',
      ' line1',
      '-old',
      '+new',
      ' line3',
      ''
    ].join('\n')
    const parsed = parseUnifiedDiff(diffText, 'a.txt')
    assert.ok(parsed)
    assert.equal(parsed?.added, 1)
    assert.equal(parsed?.deleted, 1)
    assert.equal(parsed?.path, 'a.txt')
    const delLine = parsed?.lines.find((l) => l.kind === 'del')
    assert.equal(delLine?.oldLine, 2)
    const addLine = parsed?.lines.find((l) => l.kind === 'add')
    assert.equal(addLine?.newLine, 2)
    assert.equal(parseUnifiedDiff('Binary files a.png and b.png differ\n'), null)
  })

  await check('git 仓库：getVcsInfo/getVcsStatus 识别类型与范围', async () => {
    const repoRoot = process.cwd() // npm run 在 frontend 目录执行（git 仓库子目录）
    const info = getVcsInfo(repoRoot)
    assert.deepEqual(info, { ok: true, type: 'git' })
    const status = await getVcsStatus(repoRoot)
    assert.equal(status.ok, true)
    if (status.ok) {
      assert.equal(status.type, 'git')
      assert.ok(Array.isArray(status.entries))
    }
    // 非版本库目录：type = null，状态查询返回可读错误
    const nonRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-vcs-none-')))
    assert.deepEqual(getVcsInfo(nonRepo), { ok: true, type: null })
    const noneStatus = await getVcsStatus(nonRepo)
    assert.equal(noneStatus.ok, false)
    fs.rmSync(nonRepo, { recursive: true, force: true })
  })

  await check('svn 工作副本：status（不含未版本化）+ diff', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-vcs-svn-')))
    const repo = path.join(base, 'repo')
    const wc = path.join(base, 'wc')
    try {
      execFileSync('svnadmin', ['create', repo])
      const url = `file://${repo}`
      execFileSync('svn', ['checkout', url, wc, '--non-interactive'], { stdio: 'ignore' })
      fs.writeFileSync(path.join(wc, 'a.txt'), 'line1\nold\nline3\n')
      fs.writeFileSync(path.join(wc, 'b.txt'), 'bye\n')
      execFileSync('svn', ['add', 'a.txt', 'b.txt'], { cwd: wc, stdio: 'ignore' })
      execFileSync('svn', ['commit', '-m', 'init', '--username', 'test'], { cwd: wc, stdio: 'ignore' })
      fs.writeFileSync(path.join(wc, 'a.txt'), 'line1\nnew\nline3\n')
      fs.writeFileSync(path.join(wc, 'c.txt'), 'added\n')
      execFileSync('svn', ['add', 'c.txt'], { cwd: wc, stdio: 'ignore' })
      fs.writeFileSync(path.join(wc, 'untracked.txt'), 'u\n')

      const info = getVcsInfo(wc)
      assert.deepEqual(info, { ok: true, type: 'svn' })
      const status = await getVcsStatus(wc)
      assert.equal(status.ok, true)
      if (status.ok) {
        assert.equal(status.type, 'svn')
        const codes = new Map(status.entries.map((e) => [e.path, e.code]))
        assert.equal(codes.get('a.txt'), 'M')
        assert.equal(codes.get('c.txt'), 'A')
        assert.equal(codes.get('untracked.txt'), '?')
        assert.ok(status.entries.some((e) => e.path === 'untracked.txt'))
        // mtime 供目录角标点击定位「最近」排序用
        assert.ok((status.entries.find((e) => e.path === 'a.txt')?.mtime ?? 0) > 0)
      }
      const diff = await getVcsDiff(wc, 'a.txt')
      assert.equal(diff.ok, true)
      if (diff.ok) {
        assert.ok(diff.output.includes('-old'))
        assert.ok(diff.output.includes('+new'))
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  })

  console.log(`vcs.test 全部通过（${passed} 项）`)
}

void main()
