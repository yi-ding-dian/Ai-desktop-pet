/** “明确说开始”意图识别离线自测：esbuild 打包后 node 跑 */
import { isExplicitStartIntent } from './start-intent'

let pass = 0
const failures: string[] = []
function check(text: string, expected: boolean): void {
  const actual = isExplicitStartIntent(text)
  if (actual === expected) pass++
  else failures.push(`${JSON.stringify(text)} 期望 ${expected} 实际 ${actual}`)
}

for (const text of [
  '开始',
  '开始吧',
  '好的，开始',
  '可以开始',
  'OK 开始',
  '开始执行',
  '开始做吧',
  '直接开始',
  '直接开始修改',
  '开始修改历史视图问题',
  '动手',
  '动手吧',
  '开干',
  '按计划执行',
  '按这个执行吧',
  '执行计划',
  '执行一下',
  '继续执行',
  '就这么做',
  '开始，把 notes.txt 里的 TODO 改成 DONE',
  '开始：修复一下历史视图的长路径问题'
]) {
  check(text, true)
}

for (const text of [
  '',
  '   ',
  '开始时间是什么',
  '开始时需要注意什么',
  '什么时候开始？',
  '什么时候开始',
  '怎么开始',
  '为什么开始报错',
  '能不能开始',
  '要不要开始',
  '先不要开始',
  '先别开始',
  '不要开始',
  '暂停',
  '取消',
  '别开始',
  '开始前先看一下代码',
  '动手前先确认环境',
  '帮我看看这段代码',
  '继续',
  '走吧，开始吧',
  '开始吧？',
  '我想知道开始流程',
  '开始时间是明天上午九点整请记住这个安排'
]) {
  check(text, false)
}

console.log(`\n=== start-intent 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
