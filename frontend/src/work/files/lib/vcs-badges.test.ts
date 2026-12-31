/**
 * 版本库浏览角标计算离线自测（npm run test:vcs 一并运行）：
 * 干净 √、未跟踪 ?、文件状态码、目录聚合排序、未跟踪目录自身 ?。
 */
import assert from 'node:assert/strict'
import type { VcsEntry } from '../../../../electron/ipc/channels'
import { buildVcsBadgeIndex, vcsCodesForItem, vcsCountForItem } from './vcs-badges'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`ok - ${name}`)
}

check('文件：干净/未跟踪/修改/新增/删除/缺失', () => {
  const entries: VcsEntry[] = [
    { path: 'src/m.c', code: 'M', isDir: false },
    { path: 'src/new.c', code: 'A', isDir: false },
    { path: 'old.c', code: 'D', isDir: false },
    { path: 'gone.c', code: '!', isDir: false },
    { path: 'tmp.c', code: '?', isDir: false }
  ]
  const index = buildVcsBadgeIndex(entries)
  assert.deepEqual(vcsCodesForItem(index, 'src/m.c', false), ['M'])
  assert.deepEqual(vcsCodesForItem(index, 'src/new.c', false), ['A'])
  assert.deepEqual(vcsCodesForItem(index, 'old.c', false), ['D'])
  assert.deepEqual(vcsCodesForItem(index, 'gone.c', false), ['!'])
  assert.deepEqual(vcsCodesForItem(index, 'tmp.c', false), ['?'])
  assert.deepEqual(vcsCodesForItem(index, 'clean.c', false), [])
})

check('目录：聚合子树多码按 svn-git 顺序、不含未跟踪', () => {
  const entries: VcsEntry[] = [
    { path: 'pkg/a.ts', code: 'D', isDir: false },
    { path: 'pkg/sub/b.ts', code: 'M', isDir: false },
    { path: 'pkg/sub/c.ts', code: 'A', isDir: false },
    { path: 'pkg/untracked.ts', code: '?', isDir: false },
    { path: 'pkg/sub/conflict.ts', code: 'C', isDir: false }
  ]
  const index = buildVcsBadgeIndex(entries)
  assert.deepEqual(vcsCodesForItem(index, 'pkg', true), ['M', 'A', 'D', 'C'])
  assert.deepEqual(vcsCodesForItem(index, 'pkg/sub', true), ['M', 'A', 'C'])
  // 只有未跟踪子项的目录：聚合为空 → 干净 ✓（对齐 svn-git：? 不计入目录聚合）
  assert.deepEqual(vcsCodesForItem(index, 'only-untracked', true), [])
  const idx2 = buildVcsBadgeIndex([{ path: 'only-untracked/x.ts', code: '?', isDir: false }])
  assert.deepEqual(vcsCodesForItem(idx2, 'only-untracked', true), [])
})

check('忽略 / 外部：文件显示 I/X，目录自身 I 优先且不参与聚合', () => {
  const entries: VcsEntry[] = [
    { path: 'node_modules', code: 'I', isDir: true },
    { path: 'logs/a.log', code: 'I', isDir: false },
    { path: 'ext', code: 'X', isDir: true },
    { path: 'src/a.ts', code: 'M', isDir: false }
  ]
  const index = buildVcsBadgeIndex(entries)
  assert.deepEqual(vcsCodesForItem(index, 'node_modules', true), ['I'])
  assert.deepEqual(vcsCodesForItem(index, 'logs/a.log', false), ['I'])
  assert.deepEqual(vcsCodesForItem(index, 'ext', true), ['X'])
  assert.deepEqual(vcsCodesForItem(index, 'logs', true), [])
  assert.deepEqual(vcsCodesForItem(index, 'src', true), ['M'])
  // 忽略码不计入目录聚合
  const idx2 = buildVcsBadgeIndex([
    { path: 'pkg/a.ts', code: 'M', isDir: false },
    { path: 'pkg/ignored.log', code: 'I', isDir: false }
  ])
  assert.deepEqual(vcsCodesForItem(idx2, 'pkg', true), ['M'])
})

check('目录：整目录未版本化自身 ? 优先显示 ?', () => {
  const entries: VcsEntry[] = [
    { path: 'untracked-dir', code: '?', isDir: true },
    { path: 'untracked-dir/inner.ts', code: '?', isDir: false }
  ]
  const index = buildVcsBadgeIndex(entries)
  assert.deepEqual(vcsCodesForItem(index, 'untracked-dir', true), ['?'])
  assert.deepEqual(vcsCodesForItem(index, 'untracked-dir/inner.ts', false), ['?'])
})

check('目录：无任何状态条目 → 干净 ✓', () => {
  const index = buildVcsBadgeIndex([])
  assert.deepEqual(vcsCodesForItem(index, 'src', true), [])
  assert.deepEqual(vcsCodesForItem(index, 'src/a.ts', false), [])
})

check('目录变更项数（count）：子树改动条目数，不含 ?/I/X，文件为 0', () => {
  const entries: VcsEntry[] = [
    { path: 'frontend/a.ts', code: 'M', isDir: false },
    { path: 'frontend/sub/b.ts', code: 'A', isDir: false },
    { path: 'frontend/sub/c.ts', code: 'D', isDir: false },
    { path: 'frontend/untracked.ts', code: '?', isDir: false },
    { path: 'frontend/ignored.log', code: 'I', isDir: false },
    { path: 'backend/x.ts', code: 'M', isDir: false }
  ]
  const index = buildVcsBadgeIndex(entries)
  assert.equal(vcsCountForItem(index, 'frontend', true), 3)
  assert.equal(vcsCountForItem(index, 'frontend/sub', true), 2)
  assert.equal(vcsCountForItem(index, 'backend', true), 1)
  assert.equal(vcsCountForItem(index, 'clean-dir', true), 0)
  assert.equal(vcsCountForItem(index, 'frontend/a.ts', false), 0)
  // 未跟踪/忽略目录自身：无改动计数
  const idx2 = buildVcsBadgeIndex([{ path: 'ignored-dir', code: 'I', isDir: true }])
  assert.equal(vcsCountForItem(idx2, 'ignored-dir', true), 0)
})

console.log(`vcs-badges.test 全部通过（${passed} 项）`)
