/**
 * 工作区目录只读浏览离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-files
 *
 * 覆盖：根目录/子目录列表（目录在前 + 自然排序 + 大小/时间）、越界路径拒绝（.. / 绝对路径）、
 * 文件当目录 / 不存在 / 工作区外符号链接逃逸拒绝。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  listWorkspaceDir,
  searchWorkspaceContent,
  searchWorkspaceFiles,
  searchWorkspaceLines
} from './workspace-files'

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-ws-files-')))
const root = path.join(base, 'ws')
fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true })
fs.writeFileSync(path.join(root, 'b.txt'), 'hello')
fs.writeFileSync(path.join(root, 'a2.txt'), 'x')
fs.writeFileSync(path.join(root, 'a10.txt'), 'yy')
fs.writeFileSync(path.join(root, 'sub', 'inner.ts'), 'const a = 1\n')
fs.writeFileSync(path.join(base, 'outside.txt'), 'outside')

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

function main(): void {
  check('根目录：目录在前，文件按自然排序，带大小与时间', () => {
    const listing = listWorkspaceDir(root, '')
    assert.equal(listing.workspace, root)
    assert.equal(listing.rel, '')
    assert.equal(listing.truncated, undefined)
    assert.deepEqual(
      listing.entries.map((entry) => entry.name),
      ['sub', 'a2.txt', 'a10.txt', 'b.txt']
    )
    const dir = listing.entries[0]
    assert.equal(dir.isDir, true)
    assert.equal(dir.size, 0)
    assert.ok(dir.mtime > 0)
    const file = listing.entries[3]
    assert.equal(file.isDir, false)
    assert.equal(file.size, 5)
  })

  check('子目录：rel 归一化（反斜杠 / ./ 前缀）', () => {
    const listing = listWorkspaceDir(root, '.\\sub\\')
    assert.equal(listing.rel, 'sub')
    assert.deepEqual(
      listing.entries.map((entry) => entry.name),
      ['deep', 'inner.ts']
    )
  })

  check('越界路径被拒绝：.. / 绝对路径 / NUL', () => {
    assert.throws(() => listWorkspaceDir(root, '..'), /超出工作区范围/)
    assert.throws(() => listWorkspaceDir(root, 'sub/../../x'), /超出工作区范围/)
    assert.throws(() => listWorkspaceDir(root, path.join(base, 'outside')), /超出工作区范围/)
    assert.throws(() => listWorkspaceDir(root, 'sub\0x'), /非法字符/)
  })

  check('文件当目录 / 不存在目录 / 工作区不是目录：给出可读错误', () => {
    assert.throws(() => listWorkspaceDir(root, 'b.txt'), /不是文件夹/)
    assert.throws(() => listWorkspaceDir(root, 'no-such-dir'), /目录不存在或无法访问/)
    assert.throws(() => listWorkspaceDir(path.join(root, 'b.txt'), ''), /工作区必须是文件夹/)
  })

  check('符号链接指向工作区外：不能借目录列表逃逸', () => {
    const linkPath = path.join(root, 'escape')
    try {
      fs.symlinkSync(base, linkPath, 'junction')
    } catch {
      return // 无权限创建链接的环境跳过
    }
    assert.throws(() => listWorkspaceDir(root, 'escape'), /超出工作区范围/)
    const listing = listWorkspaceDir(root, '')
    const link = listing.entries.find((entry) => entry.name === 'escape')
    assert.ok(link)
    assert.equal(link.isSymlink, true)
  })

  check('搜索文件：只搜文件、忽略大小写、带相对路径与大小', () => {
    fs.writeFileSync(path.join(root, 'sub', 'deep', 'findme.md'), 'deep')
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(root, 'node_modules', 'findme-dep.js'), 'x')
    fs.mkdirSync(path.join(root, '.hidden'), { recursive: true })
    fs.writeFileSync(path.join(root, '.hidden', 'findme-secret.txt'), 'x')

    const res = searchWorkspaceFiles(root, 'FINDME')
    assert.deepEqual(
      res.items.map((item) => item.rel),
      ['sub/deep/findme.md']
    )
    assert.equal(res.truncated, false)
    assert.equal(res.items[0].size, 4)
    assert.ok(res.items[0].mtime > 0)

    const inner = searchWorkspaceFiles(root, 'inner')
    assert.deepEqual(
      inner.items.map((item) => item.rel),
      ['sub/inner.ts']
    )
  })

  check('搜索文件：命中数上限截断；空搜索词报错', () => {
    const res = searchWorkspaceFiles(root, '.txt', 2)
    assert.equal(res.items.length, 2)
    assert.equal(res.truncated, true)
    assert.throws(() => searchWorkspaceFiles(root, '   '), /搜索词不能为空/)
  })

  check('内容搜索：忽略大小写、返回行号与行内容；跳过二进制/隐藏/依赖目录；每文件最多 5 条', () => {
    fs.writeFileSync(
      path.join(root, 'sub', 'deep', 'target.txt'),
      ['first line', 'Hello Needle world', 'middle', 'needle again'].join('\n') + '\n'
    )
    fs.writeFileSync(
      path.join(root, 'sub', 'many.txt'),
      Array.from({ length: 8 }, (_, i) => `needle ${i}`).join('\n') + '\n'
    )
    fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00]))
    fs.writeFileSync(path.join(root, 'node_modules', 'needle-dep.js'), 'needle in deps')
    fs.writeFileSync(path.join(root, '.hidden', 'needle-secret.txt'), 'needle hidden')

    const res = searchWorkspaceContent(root, 'NEEDLE')
    const targetHits = res.hits.filter((hit) => hit.path === 'sub/deep/target.txt')
    assert.deepEqual(
      targetHits.map((hit) => [hit.line, hit.text]),
      [
        [2, 'Hello Needle world'],
        [4, 'needle again']
      ]
    )
    const manyHits = res.hits.filter((hit) => hit.path === 'sub/many.txt')
    assert.equal(manyHits.length, 5)
    assert.ok(res.hits.every((hit) => !hit.path.includes('node_modules') && !hit.path.includes('.hidden') && hit.path !== 'binary.dat'))
    assert.throws(() => searchWorkspaceContent(root, '   '), /搜索词不能为空/)
  })

  check('行数筛选：≥ / > / < 三种条件与 scanned 计数；非法条件报错', () => {
    fs.writeFileSync(path.join(root, 'small.txt'), 'a\nb\n')
    fs.writeFileSync(path.join(root, 'big5.txt'), ['1', '2', '3', '4', '5'].join('\n') + '\n')

    const gte = searchWorkspaceLines(root, 'gte', 5)
    assert.deepEqual(
      gte.items.map((item) => [item.rel, item.lines]),
      [
        ['big5.txt', 5],
        ['sub/many.txt', 8]
      ]
    )
    assert.ok(gte.scanned > 0)
    assert.equal(gte.truncated, false)

    const gt = searchWorkspaceLines(root, 'gt', 1)
    assert.deepEqual(
      gt.items.map((item) => item.rel).sort(),
      ['big5.txt', 'small.txt', 'sub/deep/target.txt', 'sub/many.txt']
    )

    const lt = searchWorkspaceLines(root, 'lt', 2)
    assert.ok(lt.items.some((item) => item.rel === 'b.txt' && item.lines === 1))
    assert.ok(lt.items.every((item) => item.lines < 2))

    assert.throws(() => searchWorkspaceLines(root, 'eq', 5), /行数条件无效/)
    assert.throws(() => searchWorkspaceLines(root, 'gte', 0), /行数条件无效/)
  })

  fs.rmSync(base, { recursive: true, force: true })
  console.log('workspace-files.test 全部通过')
}

main()
