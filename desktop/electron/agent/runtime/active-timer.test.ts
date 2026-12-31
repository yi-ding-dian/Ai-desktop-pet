/** 累计执行时长状态机离线测试 */
import { nextActiveTiming } from './active-timer'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

let t = nextActiveTiming({ activeMs: 0, activeSince: 0 }, 'preparing', 1000)
check('进入 preparing 开始计时', t.activeMs === 0 && t.activeSince === 1000, JSON.stringify(t))
t = nextActiveTiming(t, 'running', 2000)
check('running 沿用同一计时起点', t.activeMs === 0 && t.activeSince === 1000, JSON.stringify(t))
t = nextActiveTiming(t, 'waiting', 3000)
check('等待用户时累计并停止', t.activeMs === 2000 && t.activeSince === 0, JSON.stringify(t))
t = nextActiveTiming(t, 'waiting', 9000)
check('等待期间不增长', t.activeMs === 2000 && t.activeSince === 0, JSON.stringify(t))
t = nextActiveTiming(t, 'running', 11000)
check('恢复执行重新开始计时', t.activeMs === 2000 && t.activeSince === 11000, JSON.stringify(t))
t = nextActiveTiming(t, 'done', 13500)
check('完成时累计最终一段', t.activeMs === 4500 && t.activeSince === 0, JSON.stringify(t))
t = nextActiveTiming(t, 'queued', 20000)
check('queued 不计时', t.activeMs === 4500 && t.activeSince === 0, JSON.stringify(t))

console.log(`\n=== active-timer 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
