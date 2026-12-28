import { shrinkWorkRectForDrag, WORK_DRAG_SHRINK_RATIO } from './drag-shrink'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}
const wa = { x: 0, y: 0, width: 1920, height: 1080 }

const large = shrinkWorkRectForDrag({ x: 10, y: 20, width: 1800, height: 1000 }, wa)
check(
  '超过工作区 75% 宽/高等比缩到 75% 内',
  large.width === 1440 && large.height === 800 && large.x === 10 && large.y === 20,
  JSON.stringify(large)
)
check('比例保持（1800x1000 → 1440x800）', large.width * 1000 === large.height * 1800)

const tall = shrinkWorkRectForDrag({ x: 100, y: 100, width: 1000, height: 1040 }, wa)
check(
  '只有高度超限时按高度缩放，宽度随之等比缩小',
  tall.width === 779 && tall.height === 810,
  JSON.stringify(tall)
)

const small = shrinkWorkRectForDrag({ x: 50, y: 60, width: 900, height: 780 }, wa)
check(
  '未超过 75% 保持最大化前原尺寸',
  small.width === 900 && small.height === 780 && small.x === 50 && small.y === 60,
  JSON.stringify(small)
)

const extreme = shrinkWorkRectForDrag({ x: 0, y: 0, width: 10000, height: 100 }, wa)
check(
  '极端长条等比缩放且不低于最小尺寸',
  extreme.width <= Math.floor(wa.width * WORK_DRAG_SHRINK_RATIO) &&
    extreme.height >= 520 &&
    extreme.width >= 560,
  JSON.stringify(extreme)
)

const wideWa = { x: 0, y: 0, width: 2560, height: 1400 }
const almost = shrinkWorkRectForDrag({ x: 0, y: 0, width: 2400, height: 1200 }, wideWa)
check(
  '大屏按 75% 上限等比缩放（2400×1200 → 1920×960）',
  almost.width === 1920 && almost.height === 960,
  JSON.stringify(almost)
)

console.log(`\n=== work drag-shrink 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
