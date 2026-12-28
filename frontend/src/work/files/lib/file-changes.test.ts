/**
 * 文件改动汇总离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:work-files
 *
 * 覆盖：collectFileChanges 状态流转（新增→修改保持新增、修改→删除变删除、失败步骤不计）、
 * +/- 行数累计、筛选与计数、变更树分组、FileItem 构建、面包屑/上级目录/格式化。
 */
import assert from 'node:assert/strict'
import type { AgentStep } from '../../../../electron/ipc/channels'
import {
  buildChangeTree,
  collectFileChanges,
  fileChangeCounts,
  fileChangeLabel,
  fileChangeLetter,
  formatFileSize,
  formatMtime,
  joinRel,
  listChangedFiles,
  matchesChangeFilter,
  normalizeChangePath,
  toAbsPath
} from './file-changes'
import { buildCrumbs, itemsFromChanges, itemsFromEntries, parentRel } from './file-item'

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

function step(partial: Partial<AgentStep> & { id: string }): AgentStep {
  return {
    kind: 'tool',
    title: partial.id,
    status: 'done',
    startedAt: 1,
    ...partial
  } as AgentStep
}

function main(): void {
  const steps: AgentStep[] = [
    step({
      id: 's1',
      fileChange: { path: 'src/a.ts', change: 'created' },
      diff: { path: 'src/a.ts', lines: [], added: 3, deleted: 0 }
    }),
    step({
      id: 's2',
      fileChange: { path: 'src\\a.ts', change: 'modified' },
      diff: { path: 'src/a.ts', lines: [], added: 1, deleted: 2 }
    }),
    step({
      id: 's3',
      fileChange: { path: 'old.md', change: 'deleted' },
      title: '删除 old.md'
    }),
    step({
      id: 's4',
      fileChange: { path: 'src/b.ts', change: 'modified' },
      status: 'failed',
      diff: { path: 'src/b.ts', lines: [], added: 9, deleted: 9 }
    }),
    step({ id: 's5', kind: 'text', title: '回复', status: 'done' })
  ]

  check('collectFileChanges：新增后修改仍算新增，行数累计，失败步骤不计', () => {
    const map = collectFileChanges(steps)
    assert.deepEqual([...map.keys()].sort(), ['old.md', 'src/a.ts'])
    const a = map.get('src/a.ts')
    assert.ok(a)
    assert.equal(a.change, 'created')
    assert.equal(a.added, 4)
    assert.equal(a.deleted, 2)
    assert.deepEqual(
      a.steps.map((s) => s.stepId),
      ['s1', 's2']
    )
    assert.equal(a.steps[1].change, 'modified')
    const old = map.get('old.md')
    assert.ok(old)
    assert.equal(old.change, 'deleted')
    assert.equal(old.steps[0].change, 'deleted')
  })

  check('collectFileChanges：修改后删除 → deleted；删除后重建 → created', () => {
    const map = collectFileChanges([
      step({ id: 'a', fileChange: { path: 'x.txt', change: 'modified' } }),
      step({ id: 'b', fileChange: { path: 'x.txt', change: 'deleted' } }),
      step({ id: 'c', fileChange: { path: 'y.txt', change: 'deleted' } }),
      step({ id: 'd', fileChange: { path: 'y.txt', change: 'created' } })
    ])
    assert.equal(map.get('x.txt')?.change, 'deleted')
    assert.equal(map.get('y.txt')?.change, 'created')
  })

  check('collectFileChanges：旧任务步骤没有 fileChange 时按 diff.path 记为修改', () => {
    const map = collectFileChanges([
      step({
        id: 'old',
        title: '修改 legacy.ts',
        diff: { path: 'legacy.ts', lines: [], added: 2, deleted: 1 }
      })
    ])
    const entry = map.get('legacy.ts')
    assert.ok(entry)
    assert.equal(entry.change, 'modified')
    assert.equal(entry.added, 2)
    assert.equal(entry.deleted, 1)
  })

  check('计数 / 筛选 / 角标字母', () => {
    const map = collectFileChanges(steps)
    assert.deepEqual(fileChangeCounts(map), { total: 2, created: 1, modified: 0, deleted: 1 })
    const createdOnly = listChangedFiles(map, new Set(['created'] as const))
    assert.deepEqual(
      createdOnly.map((entry) => entry.path),
      ['src/a.ts']
    )
    assert.equal(listChangedFiles(map).length, 2)
    const a = map.get('src/a.ts')
    assert.ok(a)
    assert.equal(matchesChangeFilter(a, new Set()), true)
    assert.equal(matchesChangeFilter(a, new Set(['deleted'])), false)
    assert.equal(fileChangeLetter('created'), 'A')
    assert.equal(fileChangeLetter('modified'), 'M')
    assert.equal(fileChangeLetter('deleted'), 'D')
    assert.equal(fileChangeLabel('modified'), '修改')
  })

  check('buildChangeTree：按目录分组并排序', () => {
    const map = collectFileChanges([
      step({ id: '1', fileChange: { path: 'src/work/a.ts', change: 'modified' } }),
      step({ id: '2', fileChange: { path: 'README.md', change: 'modified' } }),
      step({ id: '3', fileChange: { path: 'src/b.ts', change: 'created' } })
    ])
    const tree = buildChangeTree(listChangedFiles(map))
    assert.deepEqual(
      tree.map((node) => `${node.dir ? 'd' : 'f'}:${node.name}`),
      ['d:src', 'f:README.md']
    )
    const src = tree[0]
    assert.ok(src.children)
    assert.deepEqual(
      src.children.map((node) => node.name),
      ['work', 'b.ts']
    )
    assert.equal(src.children[0].path, 'src/work')
  })

  check('normalizeChangePath / joinRel / toAbsPath', () => {
    assert.equal(normalizeChangePath('.\\src\\\\a.ts'), 'src/a.ts')
    assert.equal(normalizeChangePath('./a.ts'), 'a.ts')
    assert.equal(joinRel('', 'a.txt'), 'a.txt')
    assert.equal(joinRel('src', 'a.txt'), 'src/a.txt')
    assert.equal(toAbsPath('D:\\proj', 'src/a.ts'), 'D:\\proj\\src\\a.ts')
    assert.equal(toAbsPath('/home/me/proj/', 'src/a.ts'), '/home/me/proj/src/a.ts')
    assert.equal(toAbsPath('D:\\proj', ''), 'D:\\proj')
  })

  check('itemsFromEntries 附带改动状态；itemsFromChanges 标出已删除', () => {
    const map = collectFileChanges(steps)
    const items = itemsFromEntries(
      [
        { name: 'a.ts', isDir: false, size: 12, mtime: 100 },
        { name: 'new.ts', isDir: false, size: 5, mtime: 100 }
      ],
      'src',
      map
    )
    assert.equal(items[0].rel, 'src/a.ts')
    assert.equal(items[0].change?.change, 'created')
    assert.equal(items[1].change, undefined)

    const flat = itemsFromChanges(listChangedFiles(map, new Set(['deleted'] as const)))
    assert.equal(flat[0].rel, 'old.md')
    assert.equal(flat[0].deleted, true)
    assert.equal(flat[0].name, 'old.md')
    assert.equal(flat[0].dir, '')
  })

  check('面包屑 / 上级目录', () => {
    const crumbs = buildCrumbs('D:\\proj', 'src/work')
    assert.deepEqual(crumbs, [
      { label: 'D:\\proj', rel: '' },
      { label: 'src', rel: 'src' },
      { label: 'work', rel: 'src/work' }
    ])
    assert.equal(parentRel('src/work'), 'src')
    assert.equal(parentRel('src'), '')
    assert.equal(parentRel(''), null)
  })

  check('大小 / 时间格式化', () => {
    assert.equal(formatFileSize(0), '0 B')
    assert.equal(formatFileSize(1023), '1023 B')
    assert.equal(formatFileSize(1024), '1.00 KB')
    assert.equal(formatFileSize(10 * 1024), '10.0 KB')
    assert.equal(formatFileSize(150 * 1024), '150 KB')
    const now = new Date(2026, 11, 27, 12, 0, 0)
    assert.equal(formatMtime(new Date(2026, 0, 5, 8, 7).getTime(), now), '1/5 08:07')
    assert.equal(formatMtime(new Date(2025, 0, 5, 8, 7).getTime(), now), '2025/1/5 08:07')
    assert.equal(formatMtime(0, now), '—')
  })

  console.log('file-changes.test 全部通过')
}

main()
