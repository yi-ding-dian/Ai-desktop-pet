/**
 * 工作区目录只读浏览离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-files
 *
 * 覆盖：根目录/子目录列表（目录在前 + 自然排序 + 大小/时间）、越界路径拒绝（.. / 绝对路径）、
 * 文件当目录 / 不存在 / 工作区外符号链接逃逸拒绝。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseAppCommand } from '../../platform/open-with'
import {
  MAX_PREVIEW_BYTES,
  readWorkspaceFile,
  writeWorkspaceFile
} from './workspace-file-content'
import {
  getWorkspaceDirSize,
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

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

async function main(): Promise<void> {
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

  check('行数筛选：git 工作区跳过忽略/构建产物（ls-files --exclude-standard 口径）', () => {
    const gbase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-ws-lines-git-')))
    try {
      execFileSync('git', ['init', '-q'], { cwd: gbase })
      fs.writeFileSync(path.join(gbase, '.gitignore'), 'dist/\n*.log\n')
      fs.mkdirSync(path.join(gbase, 'src'))
      fs.mkdirSync(path.join(gbase, 'dist'))
      fs.writeFileSync(path.join(gbase, 'src', 'app.ts'), 'a\nb\nc\nd\ne\n')
      fs.writeFileSync(path.join(gbase, 'dist', 'bundle.js'), 'x\n'.repeat(20))
      fs.writeFileSync(path.join(gbase, 'debug.log'), 'y\n'.repeat(20))
      fs.writeFileSync(path.join(gbase, 'untracked.ts'), 'z\n'.repeat(20))
      execFileSync('git', ['add', '.gitignore', 'src/app.ts'], { cwd: gbase })
      const res = searchWorkspaceLines(gbase, 'gte', 5)
      assert.deepEqual(
        res.items.map((item) => item.rel),
        ['src/app.ts', 'untracked.ts']
      )
    } finally {
      fs.rmSync(gbase, { recursive: true, force: true })
    }
  })

  check('读文件：UTF-8 文本带行尾风格；CRLF 归一为 LF；可编辑', () => {
    fs.writeFileSync(path.join(root, 'crlf.txt'), 'a\r\nb\r\n')
    const res = readWorkspaceFile(root, 'crlf.txt')
    assert.equal(res.ok, true)
    if (!res.ok || res.kind !== 'text') throw new Error('应为文本')
    assert.equal(res.text, 'a\nb\n')
    assert.equal(res.eol, 'crlf')
    assert.equal(res.encoding, 'utf-8')
    assert.equal(res.editable, true)
    assert.equal(res.size, 6)
  })

  check('读文件：二进制 / 目录 / 越界 / 超大给出可读错误', () => {
    const bin = readWorkspaceFile(root, 'binary.dat')
    assert.equal(bin.ok, false)
    if (!bin.ok) assert.equal(bin.kind, 'binary')
    const dir = readWorkspaceFile(root, 'sub')
    assert.equal(dir.ok, false)
    if (!dir.ok) assert.match(dir.error, /不是文件/)
    const escape = readWorkspaceFile(root, '../outside.txt')
    assert.equal(escape.ok, false)
    if (!escape.ok) assert.match(escape.error, /超出工作区范围/)
    fs.writeFileSync(path.join(root, 'large.txt'), 'x'.repeat(MAX_PREVIEW_BYTES + 1))
    const large = readWorkspaceFile(root, 'large.txt')
    assert.equal(large.ok, false)
    if (!large.ok) assert.equal(large.kind, 'tooLarge')
    fs.rmSync(path.join(root, 'large.txt'))
  })

  check('读文件：图片返回 data URL', () => {
    fs.writeFileSync(path.join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const res = readWorkspaceFile(root, 'pic.png')
    assert.equal(res.ok, true)
    if (!res.ok || res.kind !== 'image') throw new Error('应为图片')
    assert.ok(res.dataUrl.startsWith('data:image/png;base64,'))
    assert.equal(res.size, 4)
  })

  check('写文件：保存成功并更新大小/时间；越界 / 二进制 / 目录拒绝', () => {
    const target = path.join(root, 'crlf.txt')
    const saved = writeWorkspaceFile(root, 'crlf.txt', 'a\r\nb\r\nc\r\n')
    assert.equal(saved.ok, true)
    if (!saved.ok) throw new Error('应保存成功')
    assert.equal(fs.readFileSync(target, 'utf8'), 'a\r\nb\r\nc\r\n')
    assert.equal(saved.size, fs.statSync(target).size)
    const out = writeWorkspaceFile(root, '../outside.txt', 'x')
    assert.equal(out.ok, false)
    const bin = writeWorkspaceFile(root, 'binary.dat', 'x')
    assert.equal(bin.ok, false)
    if (!bin.ok) assert.match(bin.error, /二进制/)
    const dir = writeWorkspaceFile(root, 'sub', 'x')
    assert.equal(dir.ok, false)
  })

  check('打开方式：注册命令模板拆 argv（带引号程序路径 + %1 占位；无占位符则补末位参数）', () => {
    assert.deepEqual(
      parseAppCommand('"C:\\Program Files\\Code\\Code.exe" "%1"', 'D:\\a b\\x.html'),
      ['C:\\Program Files\\Code\\Code.exe', 'D:\\a b\\x.html']
    )
    assert.deepEqual(parseAppCommand('%SystemRoot%\\system32\\NOTEPAD.EXE %1'.replace('%SystemRoot%', 'C:\\Windows'), 'D:\\a b\\x.txt'), [
      'C:\\Windows\\system32\\NOTEPAD.EXE',
      'D:\\a b\\x.txt'
    ])
    assert.deepEqual(parseAppCommand('notepad.exe', 'D:\\x.txt'), ['notepad.exe', 'D:\\x.txt'])
  })

  await checkAsync('文件夹大小：递归累加普通文件（含隐藏/依赖目录），不跟随符号链接', async () => {
    const sized = path.join(root, 'sized')
    fs.mkdirSync(path.join(sized, 'deep'), { recursive: true })
    fs.mkdirSync(path.join(sized, '.hidden-dir'), { recursive: true })
    fs.writeFileSync(path.join(sized, 'a.txt'), 'abc') // 3
    fs.writeFileSync(path.join(sized, 'deep', 'b.txt'), '12345') // 5
    fs.writeFileSync(path.join(sized, '.hidden-dir', 'c.txt'), 'xy') // 2
    fs.writeFileSync(path.join(base, 'outside-2.txt'), 'z'.repeat(100)) // 工作区外，不应计入
    let linked = false
    try {
      fs.symlinkSync(base, path.join(sized, 'link-out'), 'junction')
      linked = true
    } catch {
      /* 无权限创建链接的环境跳过 */
    }
    const res = await getWorkspaceDirSize(root, 'sized', true)
    assert.equal(res.size, 10)
    assert.equal(res.files, 3)
    assert.equal(res.partial, false)
    if (linked) {
      const listing = listWorkspaceDir(root, 'sized')
      assert.ok(listing.entries.some((entry) => entry.name === 'link-out' && entry.isSymlink))
    }
  })

  await checkAsync('文件夹大小：缓存命中不重扫；force=true 重新统计新文件', async () => {
    const sized = path.join(root, 'sized')
    fs.writeFileSync(path.join(sized, 'd.txt'), 'wxyz') // 4
    const cached = await getWorkspaceDirSize(root, 'sized')
    assert.equal(cached.size, 10)
    const forced = await getWorkspaceDirSize(root, 'sized', true)
    assert.equal(forced.size, 14)
    assert.equal(forced.files, 4)
  })

  await checkAsync('文件夹大小：越界 / 文件 / 不存在给出可读错误', async () => {
    await assert.rejects(() => getWorkspaceDirSize(root, '..'), /超出工作区范围/)
    await assert.rejects(() => getWorkspaceDirSize(root, 'b.txt'), /不是文件夹/)
    await assert.rejects(() => getWorkspaceDirSize(root, 'no-such-dir'), /目录不存在或无法访问/)
  })

  fs.rmSync(base, { recursive: true, force: true })
  console.log('workspace-files.test 全部通过')
}

void main()
