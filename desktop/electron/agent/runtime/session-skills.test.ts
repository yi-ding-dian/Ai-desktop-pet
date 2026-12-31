/** 任务级技能加载离线测试 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionSkills } from './session-skills'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

const base = mkdtempSync(join(tmpdir(), 'pet-runtime-skills-'))
const userData = join(base, 'userData')
const workspace = join(base, 'ws')
mkdirSync(join(userData, 'skills', 'demo-skill'), { recursive: true })
mkdirSync(workspace, { recursive: true })
writeFileSync(
  join(userData, 'skills', 'demo-skill', 'SKILL.md'),
  '---\nname: demo-skill\ndescription: 演示技能\n---\n演示正文 ABC'
)
const events: Array<{ name: string; trigger: string }> = []
const skills = new SessionSkills({
  userDataDir: () => userData,
  onLoaded: (info) => events.push({ name: info.name, trigger: info.trigger })
})

const first = skills.loadForSession('s1', workspace, 2, 'demo-skill', 'tool')
check('load_skill 返回技能正文', first.ok && first.text.includes('演示正文 ABC'), first.text)
check('首次加载触发 onLoaded', events.length === 1 && events[0].name === 'demo-skill' && events[0].trigger === 'tool')
const second = skills.loadForSession('s1', workspace, 2, 'demo-skill', 'tool')
check('同任务重复加载不重复返回正文', second.ok && second.text.includes('已加载过') && !second.text.includes('演示正文 ABC'))
check('重复加载不再触发 onLoaded', events.length === 1)
const slash = skills.collectAutoForSession('s2', workspace, 1, '/demo-skill 帮我看一下')
check('显式 /技能名 自动注入正文', slash.includes('演示正文 ABC') && events.some((e) => e.name === 'demo-skill' && e.trigger === 'slash'), slash)
const again = skills.collectAutoForSession('s2', workspace, 1, '/demo-skill 再来一次')
check('同任务已自动加载过不重复注入', again === '')
const grill = skills.collectAutoForSession('s3', workspace, 1, '审一下这个方案')
check('严格评审规则注入 grill-review', grill.includes('【技能：grill-review】'), grill.slice(0, 80))
const slashAgain = skills.collectAutoForSession('s3', workspace, 1, '/demo-skill')
check('同条消息可同时注入规则技能与斜杠技能', slashAgain.includes('【技能：demo-skill】'))
const missing = skills.loadForSession('s4', workspace, 1, 'not-exist', 'tool')
check('不存在技能返回错误', !missing.ok && missing.text.includes('没有这个技能'))
// 只对 s2 清理，不影响 s1
skills.clear('s2')
const reload = skills.collectAutoForSession('s2', workspace, 1, '/demo-skill')
check('clear 后可重新加载', reload.includes('演示正文 ABC'))

rmSync(base, { recursive: true, force: true })
console.log(`\n=== session-skills 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
