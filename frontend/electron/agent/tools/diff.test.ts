/**
 * 文件修改 diff 摘要离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:agent-diff
 *
 * 覆盖：edit_file 带上下文 / 无上下文退化；write_file 新文件全 +；覆盖已有文件的 LCS 上下文；
 * 超大内容的行数截断（omitted）；其它工具返回 null。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildStepDiff, buildStepFileChange, MAX_STEP_DIFF_LINES } from './diff'

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-diff-')))

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

function kindsOf(diff: NonNullable<ReturnType<typeof buildStepDiff>>): string[] {
  return diff.lines.map((line) => line.kind)
}

function main(): void {
  fs.writeFileSync(
    path.join(root, 'a.ts'),
    ['line1', 'line2', 'old line', 'line4', 'line5', 'line6'].join('\n') + '\n'
  )
  fs.writeFileSync(path.join(root, 'b.ts'), ['a', 'b', 'c', 'd'].join('\n') + '\n')

  check('edit_file：带前后上下文 + -旧/+新', () => {
    const diff = buildStepDiff(
      'edit_file',
      { path: 'a.ts', old_string: 'old line', new_string: 'new line' },
      root
    )
    assert.ok(diff)
    assert.equal(diff.added, 1)
    assert.equal(diff.deleted, 1)
    assert.equal(diff.path, 'a.ts')
    assert.deepEqual(kindsOf(diff), ['ctx', 'ctx', 'del', 'add', 'ctx', 'ctx'])
    assert.equal(diff.lines[0].text, 'line1')
    assert.equal(diff.lines[1].text, 'line2')
    assert.equal(diff.lines[2].text, 'old line')
    assert.equal(diff.lines[3].text, 'new line')
    assert.equal(diff.lines[4].text, 'line4')
    assert.equal(diff.lines[5].text, 'line5')
    // 行号：上下文 1、2 → 旧/新；(old line, new line) 都在第 3 行；后续上下文 4、5
    assert.deepEqual(
      diff.lines.map((line) => [line.oldLine, line.newLine]),
      [
        [1, 1],
        [2, 2],
        [3, undefined],
        [undefined, 3],
        [4, 4],
        [5, 5]
      ]
    )
  })

  check('edit_file：增删行数不等时，后续上下文的新行号按差值偏移', () => {
    // a.ts 共 6 行；把第 3 行 'old line' 替换成 3 行
    const diff = buildStepDiff(
      'edit_file',
      { path: 'a.ts', old_string: 'old line', new_string: 'n1\nn2\nn3' },
      root
    )
    assert.ok(diff)
    assert.deepEqual(
      diff.lines.map((line) => [line.kind, line.oldLine, line.newLine]),
      [
        ['ctx', 1, 1],
        ['ctx', 2, 2],
        ['del', 3, undefined],
        ['add', undefined, 3],
        ['add', undefined, 4],
        ['add', undefined, 5],
        ['ctx', 4, 6],
        ['ctx', 5, 7]
      ]
    )
  })

  check('edit_file：文件里找不到 old_string 时退化为只显示 -/+', () => {
    const diff = buildStepDiff(
      'edit_file',
      { path: 'a.ts', old_string: 'not there', new_string: 'replacement' },
      root
    )
    assert.ok(diff)
    assert.deepEqual(kindsOf(diff), ['del', 'add'])
  })

  check('write_file：新文件全部为 + 行', () => {
    const diff = buildStepDiff('write_file', { path: 'new.ts', content: 'x\ny\nz\n' }, root)
    assert.ok(diff)
    assert.equal(diff.added, 3)
    assert.equal(diff.deleted, 0)
    assert.deepEqual(kindsOf(diff), ['add', 'add', 'add'])
    // 新文件全部是新行号 1..3，没有旧行号
    assert.deepEqual(
      diff.lines.map((line) => [line.oldLine, line.newLine]),
      [
        [undefined, 1],
        [undefined, 2],
        [undefined, 3]
      ]
    )
  })

  check('write_file：覆盖已有文件做 LCS diff（带上下文）', () => {
    const diff = buildStepDiff(
      'write_file',
      { path: 'b.ts', content: 'a\nB\nc\nd\ne\n' },
      root
    )
    assert.ok(diff)
    assert.equal(diff.deleted, 1)
    assert.equal(diff.added, 2)
    const delTexts = diff.lines.filter((line) => line.kind === 'del').map((line) => line.text)
    const addTexts = diff.lines.filter((line) => line.kind === 'add').map((line) => line.text)
    assert.deepEqual(delTexts, ['b'])
    assert.deepEqual(addTexts, ['B', 'e'])
    // 改动之间的上下文：c、d 应出现为 ctx
    const ctxTexts = diff.lines.filter((line) => line.kind === 'ctx').map((line) => line.text)
    assert.ok(ctxTexts.includes('c'))
    assert.ok(ctxTexts.includes('d'))
    // 行号：a(1/1) 删 b(旧2) 增 B(新2) c(3/3) d(4/4) 增 e(新5)
    assert.deepEqual(
      diff.lines.map((line) => [line.kind, line.oldLine, line.newLine]),
      [
        ['ctx', 1, 1],
        ['del', 2, undefined],
        ['add', undefined, 2],
        ['ctx', 3, 3],
        ['ctx', 4, 4],
        ['add', undefined, 5]
      ]
    )
  })

  check('write_file：行数超过上限时截断并记录 omitted', () => {
    const total = MAX_STEP_DIFF_LINES + 30
    const content = Array.from({ length: total }, (_, i) => `line ${i}`).join('\n')
    const diff = buildStepDiff('write_file', { path: 'big.txt', content }, root)
    assert.ok(diff)
    assert.equal(diff.added, total)
    assert.equal(diff.lines.length, MAX_STEP_DIFF_LINES)
    assert.equal(diff.omitted, total - MAX_STEP_DIFF_LINES)
  })

  check('其它工具/无路径：不生成 diff', () => {
    assert.equal(buildStepDiff('bash', { command: 'ls' }, root), null)
    assert.equal(buildStepDiff('write_file', {}, root), null)
  })

  check('fileChange：edit_file → modified（相对路径用正斜杠）', () => {
    assert.deepEqual(
      buildStepFileChange('edit_file', { path: 'a.ts', old_string: 'x', new_string: 'y' }, root),
      { path: 'a.ts', change: 'modified' }
    )
    assert.deepEqual(
      buildStepFileChange('edit_file', { path: './a.ts', old_string: 'x', new_string: 'y' }, root),
      { path: 'a.ts', change: 'modified' }
    )
  })

  check('fileChange：write_file 新文件 created / 已有文件 modified / 内容一致不记', () => {
    assert.deepEqual(
      buildStepFileChange('write_file', { path: 'brand-new.ts', content: 'x' }, root),
      { path: 'brand-new.ts', change: 'created' }
    )
    assert.deepEqual(
      buildStepFileChange('write_file', { path: 'a.ts', content: 'changed' }, root),
      { path: 'a.ts', change: 'modified' }
    )
    assert.equal(
      buildStepFileChange(
        'write_file',
        { path: 'a.ts', content: fs.readFileSync(path.join(root, 'a.ts'), 'utf8') },
        root
      ),
      null
    )
  })

  check('fileChange：delete_path → deleted；工作区外路径不记', () => {
    assert.deepEqual(
      buildStepFileChange('delete_path', { path: 'b.ts' }, root),
      { path: 'b.ts', change: 'deleted' }
    )
    assert.equal(
      buildStepFileChange('delete_path', { path: path.join(path.dirname(root), 'outside.txt') }, root),
      null
    )
    assert.equal(buildStepFileChange('bash', { command: 'ls' }, root), null)
  })

  fs.rmSync(root, { recursive: true, force: true })
  console.log('diff.test 全部通过')
}

main()
