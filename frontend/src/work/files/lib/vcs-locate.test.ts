/**
 * 目录角标点击定位候选离线自测（npm run test:vcs 一并运行）：
 * 目录自身+子树匹配、状态码过滤、mtime 降序、轮转下标。
 */
import assert from 'node:assert/strict'
import type { VcsEntry } from '../../../../electron/ipc/channels'
import { nextLocateIndex, vcsLocateCandidates } from './vcs-locate'

let passed = 0
function check(name: string, fn: () => void): void {
  fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const entries: VcsEntry[] = [
  { path: 'frontend', code: 'M', isDir: true, mtime: 100 },
  { path: 'frontend/old.ts', code: 'M', isDir: false, mtime: 500 },
  { path: 'frontend/new.ts', code: 'M', isDir: false, mtime: 900 },
  { path: 'frontend/sub/deep.ts', code: 'M', isDir: false, mtime: 700 },
  { path: 'frontend/added.ts', code: 'A', isDir: false, mtime: 1000 },
  { path: 'frontend/untracked.ts', code: '?', isDir: false, mtime: 1200 },
  { path: 'frontend/ignored.log', code: 'I', isDir: false, mtime: 1300 },
  { path: 'other/m.ts', code: 'M', isDir: false, mtime: 2000 }
]

check('目录角标定位候选：自身+子树、按 mtime 降序', () => {
  const list = vcsLocateCandidates(entries, 'frontend', 'M')
  assert.deepEqual(
    list.map((e) => e.path),
    ['frontend/new.ts', 'frontend/sub/deep.ts', 'frontend/old.ts', 'frontend']
  )
})

check('不同状态码分开匹配；子目录范围只含自己子树；未跟踪/忽略不混入 M', () => {
  assert.deepEqual(
    vcsLocateCandidates(entries, 'frontend', 'A').map((e) => e.path),
    ['frontend/added.ts']
  )
  assert.deepEqual(
    vcsLocateCandidates(entries, 'frontend/sub', 'M').map((e) => e.path),
    ['frontend/sub/deep.ts']
  )
  assert.deepEqual(
    vcsLocateCandidates(entries, 'frontend', '?').map((e) => e.path),
    ['frontend/untracked.ts']
  )
  assert.deepEqual(vcsLocateCandidates(entries, 'nope', 'M'), [])
  assert.deepEqual(vcsLocateCandidates(entries, '', 'M'), [])
})

check('连续点击轮转：同一 key 依次下一个，回绕', () => {
  const map = new Map<string, number>()
  const total = 3
  assert.equal(nextLocateIndex(map, 'frontend::M', total), 0)
  assert.equal(nextLocateIndex(map, 'frontend::M', total), 1)
  assert.equal(nextLocateIndex(map, 'frontend::M', total), 2)
  assert.equal(nextLocateIndex(map, 'frontend::M', total), 0)
  assert.equal(nextLocateIndex(map, 'frontend::A', total), 0)
  assert.equal(nextLocateIndex(map, 'empty', 0), -1)
})

console.log(`vcs-locate.test 全部通过（${passed} 项）`)
