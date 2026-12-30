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
  ackBatchGroups,
  buildChangeTree,
  collectFileChangeRounds,
  collectFileChanges,
  fileChangeCounts,
  fileChangeLabel,
  fileChangeLetter,
  formatFileSize,
  formatMtime,
  isOutsideWorkspace,
  joinRel,
  lastPendingChangedRound,
  listChangedFiles,
  matchesChangeFilter,
  mergeRoundChanges,
  normalizeChangePath,
  pendingChanges,
  roundText,
  summarizeRoundInput,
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
    // 绝对路径（工作区外改动）原样返回，不再拼到工作区后面（2026-12-30）
    assert.equal(toAbsPath('/home/me/proj', '/home/me/.subversion/config'), '/home/me/.subversion/config')
    assert.equal(toAbsPath('D:\\proj', 'C:/temp/a.txt'), 'C:\\temp\\a.txt')
  })

  check('isOutsideWorkspace：绝对路径不在工作区前缀下算工作区外', () => {
    assert.equal(isOutsideWorkspace('src/a.ts', '/home/me/proj'), false)
    assert.equal(isOutsideWorkspace('/home/me/proj/src/a.ts', '/home/me/proj'), false)
    assert.equal(isOutsideWorkspace('/home/me/.subversion/config', '/home/me/proj'), true)
    assert.equal(isOutsideWorkspace('/tmp/a.txt', '/home/me/proj'), true)
    assert.equal(isOutsideWorkspace('C:/Temp/a.txt', 'D:\\proj'), true)
    assert.equal(isOutsideWorkspace('d:/proj/src/a.ts', 'D:\\proj'), false)
    assert.equal(isOutsideWorkspace('src/a.ts', ''), false)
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

  check('collectFileChangeRounds：首轮=task、round 步骤切轮、轮内改动与步骤归属', () => {
    const roundSteps: AgentStep[] = [
      step({
        id: 's1',
        startedAt: 10,
        fileChange: { path: 'src/a.ts', change: 'modified' },
        diff: { path: 'src/a.ts', lines: [], added: 2, deleted: 1 }
      }),
      {
        id: 'round-1',
        kind: 'round',
        title: '第二轮：再改一下 b.ts',
        status: 'done',
        startedAt: 50,
        endedAt: 50
      },
      step({
        id: 's2',
        startedAt: 60,
        fileChange: { path: 'src/b.ts', change: 'created' },
        diff: { path: 'src/b.ts', lines: [], added: 5, deleted: 0 }
      }),
      step({
        id: 's3',
        startedAt: 61,
        fileChange: { path: 'src/b.ts', change: 'modified' },
        diff: { path: 'src/b.ts', lines: [], added: 1, deleted: 0 }
      }),
      {
        id: 'round-2',
        kind: 'round',
        title: '第三轮：只问问题',
        status: 'done',
        startedAt: 90,
        endedAt: 90
      },
      step({ id: 's4', kind: 'text', title: '回答', startedAt: 95 })
    ]
    const rounds = collectFileChangeRounds({
      task: '第一轮：改 a.ts',
      steps: roundSteps,
      startedAt: 1
    })
    assert.equal(rounds.length, 3)
    assert.equal(rounds[0].round, 1)
    assert.equal(rounds[0].input, '第一轮：改 a.ts')
    assert.equal(rounds[0].startedAt, 1)
    assert.deepEqual(rounds[0].counts, { total: 1, created: 0, modified: 1, deleted: 0 })
    assert.equal(rounds[0].added, 2)
    assert.equal(rounds[0].deleted, 1)
    assert.equal(rounds[0].changes.get('src/a.ts')?.steps[0].round, 1)
    assert.equal(rounds[1].round, 2)
    assert.equal(rounds[1].input, '第二轮：再改一下 b.ts')
    assert.equal(rounds[1].startedAt, 50)
    assert.deepEqual(rounds[1].counts, { total: 1, created: 1, modified: 0, deleted: 0 })
    const bSteps = rounds[1].changes.get('src/b.ts')?.steps ?? []
    assert.equal(bSteps.length, 2)
    assert.equal(bSteps[0].round, 2)
    assert.equal(bSteps[1].round, 2)
    assert.equal(rounds[2].round, 3)
    assert.equal(rounds[2].counts.total, 0)
  })

  check('collectFileChangeRounds：旧任务没有 round 步骤只算第 1 轮；空状态返回空', () => {
    const rounds = collectFileChangeRounds({ task: '旧任务', steps, startedAt: 7 })
    assert.equal(rounds.length, 1)
    assert.equal(rounds[0].round, 1)
    assert.equal(rounds[0].input, '旧任务')
    assert.equal(rounds[0].counts.total, 2)
    assert.deepEqual(collectFileChangeRounds(null), [])
  })

  check('压缩分段：段≥2（segmentIndex>1）没有首轮任务，第 1 个追问=第 1 轮', () => {
    const rounds = collectFileChangeRounds({
      task: '原任务',
      segmentIndex: 2,
      startedAt: 1,
      steps: [
        { id: 'notice-1', kind: 'notice', title: '上文已压缩', status: 'done', startedAt: 5 },
        { id: 'round-1', kind: 'round', title: '第一条追问', status: 'done', startedAt: 20 },
        step({
          id: 's1',
          startedAt: 30,
          fileChange: { path: 'a.ts', change: 'modified' },
          diff: { path: 'a.ts', lines: [], added: 2, deleted: 0 }
        })
      ]
    })
    assert.deepEqual(
      rounds.map((item) => [item.round, item.input]),
      [[1, '第一条追问']]
    )
    assert.equal(rounds[0].counts.total, 1)
    // 段 1 仍按首轮任务=第 1 轮
    const first = collectFileChangeRounds({ task: '单轮', startedAt: 1 })
    assert.equal(first[0].round, 1)
    assert.equal(roundText(first[0]), '第 1 轮 · 单轮')
  })

  check('summarizeRoundInput / roundText：折叠空白、16 字截断按码点不截半', () => {
    assert.equal(summarizeRoundInput('  你好\n  世界  '), '你好 世界')
    const long = '一二三四五六七八九十一二三四五六七'
    assert.equal(summarizeRoundInput(long), '一二三四五六七八九十一二三四五六…')
    const emoji = '😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀'
    const summary = summarizeRoundInput(emoji)
    assert.equal(Array.from(summary).length, 17)
    assert.equal(Array.from(summary).pop(), '…')
    assert.equal(roundText({ round: 2, input: '把 .pro 拖进来' }), '第 2 轮 · 把 .pro 拖进来')
    assert.equal(roundText({ round: 1, input: '   ' }), '第 1 轮')
  })

  check('pendingChanges / lastPendingChangedRound / mergeRoundChanges：已处理轮次隐藏可回溯', () => {
    const roundSteps: AgentStep[] = [
      step({
        id: 's1',
        fileChange: { path: 'src/a.ts', change: 'modified' },
        diff: { path: 'src/a.ts', lines: [], added: 2, deleted: 1 }
      }),
      {
        id: 'round-1',
        kind: 'round',
        title: '第二轮',
        status: 'done',
        startedAt: 50,
        endedAt: 50
      },
      step({
        id: 's2',
        fileChange: { path: 'src/b.ts', change: 'created' },
        diff: { path: 'src/b.ts', lines: [], added: 5, deleted: 0 }
      })
    ]
    const rounds = collectFileChangeRounds({ task: '第一轮', steps: roundSteps, startedAt: 1 })
    // 未处理：两轮都算
    const all = pendingChanges(rounds, 0)
    assert.deepEqual([...all.keys()].sort(), ['src/a.ts', 'src/b.ts'])
    assert.equal(lastPendingChangedRound(rounds, 0)?.round, 2)
    // 第 1 轮已处理：只剩第 2 轮改动，最后有改动轮次仍是第 2 轮
    const afterFirst = pendingChanges(rounds, 1)
    assert.deepEqual([...afterFirst.keys()], ['src/b.ts'])
    assert.equal(fileChangeCounts(afterFirst).total, 1)
    assert.equal(lastPendingChangedRound(rounds, 1)?.round, 2)
    // 第 2 轮也处理：未处理为空，可回溯全部轮次合并
    assert.equal(pendingChanges(rounds, 2).size, 0)
    assert.equal(lastPendingChangedRound(rounds, 2), null)
    const merged = mergeRoundChanges(rounds)
    assert.deepEqual([...merged.keys()].sort(), ['src/a.ts', 'src/b.ts'])
    assert.equal(merged.get('src/b.ts')?.steps[0].round, 2)
  })

  check('ackBatchGroups：按点击批次分组（第 1 轮 / 第 2–4 轮 / 第 5–6 轮）', () => {
    // 6 轮，每轮改一个文件
    const steps: AgentStep[] = []
    for (let round = 1; round <= 6; round += 1) {
      if (round > 1) {
        steps.push({
          id: `round-${round - 1}`,
          kind: 'round',
          title: `第${round}轮输入`,
          status: 'done',
          startedAt: round * 10,
          endedAt: round * 10
        })
      }
      steps.push(
        step({
          id: `s${round}`,
          startedAt: round * 10 + 1,
          fileChange: { path: `f${round}.ts`, change: 'modified' },
          diff: { path: `f${round}.ts`, lines: [], added: round, deleted: 0 }
        })
      )
    }
    const rounds = collectFileChangeRounds({ task: '第1轮输入', steps, startedAt: 5 })
    assert.equal(rounds.length, 6)
    const batches = [
      { toRound: 1, at: 100 },
      { toRound: 4, at: 200 },
      { toRound: 6, at: 300 }
    ]
    const groups = ackBatchGroups(rounds, batches, 6)
    assert.equal(groups.length, 3)
    assert.deepEqual(
      groups.map((g) => [g.index, g.fromRound, g.toRound, g.at, g.rounds.length, g.counts.total]),
      [
        [1, 1, 1, 100, 1, 1],
        [2, 2, 4, 200, 3, 3],
        [3, 5, 6, 300, 2, 2]
      ]
    )
    assert.deepEqual([...groups[1].changes.keys()].sort(), ['f2.ts', 'f3.ts', 'f4.ts'])
    // 旧数据：只有 ackedRound 没有批次 → 一个批次兜底
    const legacy = ackBatchGroups(rounds, undefined, 4)
    assert.equal(legacy.length, 1)
    assert.equal(legacy[0].fromRound, 1)
    assert.equal(legacy[0].toRound, 4)
    assert.equal(legacy[0].at, 0)
    assert.equal(legacy[0].counts.total, 4)
    // 批次记录落后于 ackedRound → 补一段
    const partial = ackBatchGroups(rounds, [{ toRound: 1, at: 100 }], 3)
    assert.equal(partial.length, 2)
    assert.equal(partial[1].fromRound, 2)
    assert.equal(partial[1].toRound, 3)
    assert.equal(partial[1].at, 0)
    // 没有已处理 → 空
    assert.deepEqual(ackBatchGroups(rounds, [], 0), [])
  })

  console.log('file-changes.test 全部通过')
}

main()
