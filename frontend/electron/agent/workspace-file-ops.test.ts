/** 工作区文件写操作离线自测：真实临时目录跑复制/重名策略/重命名/新建/回收站/越界校验 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  copyIntoWorkspace,
  createWorkspaceEntry,
  listWorkspaceCopyConflicts,
  renameWorkspaceEntry,
  trashWorkspaceEntries
} from './workspace-file-ops'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

async function main(): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), 'pet-fsops-'))
  const ws = join(base, 'ws')
  const ext = join(base, 'ext')
  mkdirSync(join(ws, 'sub'), { recursive: true })
  mkdirSync(join(ws, 'dirA'), { recursive: true })
  mkdirSync(ext, { recursive: true })
  writeFileSync(join(ws, 'a.txt'), 'ws-a')
  writeFileSync(join(ext, 'a.txt'), 'ext-a')
  writeFileSync(join(ext, 'b.md'), 'ext-b')
  mkdirSync(join(ext, 'pack', 'inner'), { recursive: true })
  writeFileSync(join(ext, 'pack', 'inner', 'x.txt'), 'x')

  // 冲突预检
  const c1 = listWorkspaceCopyConflicts(ws, '', [join(ext, 'a.txt'), join(ext, 'b.md')])
  check('重名冲突预检', c1.ok && c1.conflicts?.length === 1 && c1.conflicts[0] === 'a.txt', JSON.stringify(c1))
  // 源与目标相同不算冲突（复制时跳过）
  const c2 = listWorkspaceCopyConflicts(ws, '', [join(ws, 'a.txt')])
  check('源目标相同不报冲突', c2.ok && (c2.conflicts?.length ?? 0) === 0, JSON.stringify(c2))

  // skip 策略
  const r1 = await copyIntoWorkspace(ws, '', [join(ext, 'a.txt'), join(ext, 'b.md')], 'skip')
  check(
    'skip：重名跳过、不重名复制',
    r1.ok && r1.items?.[0]?.skipped === true && r1.items?.[1]?.ok === true,
    JSON.stringify(r1)
  )
  check('skip：原文件内容不变', readFileSync(join(ws, 'a.txt'), 'utf8') === 'ws-a')
  check('skip：新文件已复制', readFileSync(join(ws, 'b.md'), 'utf8') === 'ext-b')

  // rename 策略（保留扩展名编号）
  const r2 = await copyIntoWorkspace(ws, '', [join(ext, 'a.txt')], 'rename')
  check(
    'rename：生成 a (1).txt',
    r2.ok && r2.items?.[0]?.ok === true && existsSync(join(ws, 'a (1).txt')),
    JSON.stringify(r2)
  )
  check('rename：目标相对路径正确', r2.items?.[0]?.targetRel === 'a (1).txt', String(r2.items?.[0]?.targetRel))

  // overwrite 策略 + 目录整树复制
  const r3 = await copyIntoWorkspace(ws, '', [join(ext, 'a.txt'), join(ext, 'pack')], 'overwrite')
  check(
    'overwrite：覆盖且目录整树复制',
    r3.ok &&
      readFileSync(join(ws, 'a.txt'), 'utf8') === 'ext-a' &&
      readFileSync(join(ws, 'pack', 'inner', 'x.txt'), 'utf8') === 'x',
    JSON.stringify(r3)
  )

  // 源与目标相同跳过、复制进自身内部被拒绝
  const r4 = await copyIntoWorkspace(ws, '', [join(ws, 'a.txt')], 'overwrite')
  check('源目标相同跳过', r4.items?.[0]?.skipped === true, JSON.stringify(r4))
  const r5 = await copyIntoWorkspace(ws, 'dirA', [join(ws, 'dirA')], 'overwrite')
  check('不能复制到自身内部', r5.items?.[0]?.ok === false && /自己/.test(r5.items?.[0]?.error ?? ''), JSON.stringify(r5))

  // 越界
  const r6 = await copyIntoWorkspace(ws, '../', [join(ext, 'b.md')], 'overwrite')
  check('目标越界拒绝', !r6.ok && Boolean(r6.error), JSON.stringify(r6))

  // 重命名
  const r7 = renameWorkspaceEntry(ws, 'b.md', 'c.md')
  check('重命名成功', r7.ok && r7.rel === 'c.md' && existsSync(join(ws, 'c.md')) && !existsSync(join(ws, 'b.md')), JSON.stringify(r7))
  const r8 = renameWorkspaceEntry(ws, 'c.md', 'a.txt')
  check('重命名目标已存在拒绝', !r8.ok && Boolean(r8.error), JSON.stringify(r8))
  const r9 = renameWorkspaceEntry(ws, 'c.md', '../evil.md')
  check('重命名名字带分隔符拒绝', !r9.ok, JSON.stringify(r9))
  const r10 = renameWorkspaceEntry(ws, '', 'x')
  check('不能重命名工作区根', !r10.ok, JSON.stringify(r10))

  // 新建
  const r11 = createWorkspaceEntry(ws, '', 'newdir', 'dir')
  check('新建文件夹', r11.ok && r11.rel === 'newdir' && existsSync(join(ws, 'newdir')), JSON.stringify(r11))
  const r12 = createWorkspaceEntry(ws, 'sub', 'note.txt', 'file')
  check('新建空文件', r12.ok && r12.rel === 'sub/note.txt' && readFileSync(join(ws, 'sub', 'note.txt'), 'utf8') === '', JSON.stringify(r12))
  const r13 = createWorkspaceEntry(ws, '', 'a.txt', 'file')
  check('新建同名拒绝', !r13.ok && Boolean(r13.error), JSON.stringify(r13))

  // 回收站：trash 抛错 → trashUnavailable 不删磁盘
  const r14 = await trashWorkspaceEntries(ws, ['sub/note.txt'], false, async () => {
    throw new Error('no trash')
  })
  check(
    '回收站不可用返回 trashUnavailable 且不删文件',
    !r14.ok && r14.trashUnavailable === true && (r14.failed?.length ?? 0) === 1 && existsSync(join(ws, 'sub', 'note.txt')),
    JSON.stringify(r14)
  )
  // 正常回收站（模拟：调用 trash 函数）
  const trashed: string[] = []
  const r15 = await trashWorkspaceEntries(ws, ['sub/note.txt'], false, async (abs) => {
    trashed.push(abs)
    rmSync(abs, { force: true })
  })
  check('回收站删除调用 trash 并移除条目', r15.ok && trashed.length === 1 && !existsSync(join(ws, 'sub', 'note.txt')), JSON.stringify(r15))
  // force 彻底删除（不调用 trash）
  const r16 = await trashWorkspaceEntries(ws, ['newdir'], true, async () => {
    throw new Error('should not call trash')
  })
  check('force 彻底删除', r16.ok && !existsSync(join(ws, 'newdir')), JSON.stringify(r16))
  const r17 = await trashWorkspaceEntries(ws, [''], true, async () => {})
  check('不能删除工作区根', !r17.ok, JSON.stringify(r17))
  const r18 = await trashWorkspaceEntries(ws, ['../ws'], true, async () => {})
  check('删除越界路径拒绝', !r18.ok, JSON.stringify(r18))

  rmSync(base, { recursive: true, force: true })
  console.log(`\n=== workspace-file-ops 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
  if (failures.length > 0) {
    failures.forEach((f) => console.error(`  ✗ ${f}`))
    process.exit(1)
  }
}

void main()
