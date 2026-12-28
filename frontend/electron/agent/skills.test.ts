/** 技能系统离线自测：npm run test:skills */
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  BUILTIN_SKILLS,
  MAX_SKILL_BYTES,
  buildSkillsIndexBlock,
  extractSlashSkillNames,
  listAvailableSkills,
  loadSkillByName,
  parseSkillFile
} from './skills'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

const base = mkdtempSync(join(tmpdir(), 'pet-skills-'))
const workspace = join(base, 'ws')
const userData = join(base, 'userdata')
mkdirSync(join(workspace, '.pet', 'skills', 'project-rule'), { recursive: true })
mkdirSync(join(userData, 'skills', 'my-skill'), { recursive: true })
mkdirSync(join(userData, 'skills', 'override-demo'), { recursive: true })
mkdirSync(join(workspace, '.pet', 'skills', 'override-demo'), { recursive: true })

writeFileSync(
  join(userData, 'skills', 'my-skill', 'SKILL.md'),
  '---\nname: my-skill\ndescription: 我的用户技能\n---\n\n用户技能正文'
)
writeFileSync(
  join(workspace, '.pet', 'skills', 'project-rule', 'SKILL.md'),
  '---\nname: project-rule\ndescription: "项目排查规则"\n---\n项目正文'
)
writeFileSync(
  join(userData, 'skills', 'override-demo', 'SKILL.md'),
  '---\nname: override-demo\ndescription: 用户版\n---\nuser-body'
)
writeFileSync(
  join(workspace, '.pet', 'skills', 'override-demo', 'SKILL.md'),
  '---\nname: override-demo\ndescription: 项目版\n---\nproject-body'
)

// 解析与基础校验
check('frontmatter 解析', parseSkillFile('---\nname: a-b\ndescription: 描述\n---\n正文')?.body === '正文')
check('缺少 description 拒绝', parseSkillFile('---\nname: a\n---\n正文') === null)
check('非法技能名拒绝', parseSkillFile('---\nname: "../x"\ndescription: d\n---\n正文') === null)

// 列表合并 / 优先级
const list = listAvailableSkills(workspace, userData)
const names = list.map((s) => `${s.source}:${s.name}`)
check('内置技能都在索引', BUILTIN_SKILLS.every((b) => names.includes(`builtin:${b.name}`)), JSON.stringify(names))
check('用户级技能可见', names.includes('user:my-skill'))
check('项目级技能可见', names.includes('project:project-rule'))
const override = list.find((s) => s.name === 'override-demo')
check('项目级覆盖用户级同名技能', override?.source === 'project' && override.description === '项目版', JSON.stringify(override))
check('索引块一行一个且带来源', buildSkillsIndexBlock(list).includes('- my-skill（用户）：我的用户技能'))

// 加载正文
const loaded = loadSkillByName('my-skill', workspace, userData)
check('按名加载用户技能正文', loaded?.body === '用户技能正文' && loaded.source === 'user', JSON.stringify(loaded))
const loadedOverride = loadSkillByName('override-demo', workspace, userData)
check('加载同名技能取最高优先级', loadedOverride?.body === 'project-body', JSON.stringify(loadedOverride))
check('内置 ui-verify 可加载', loadSkillByName('ui-verify', workspace, userData)?.source === 'builtin')
check('内置 grill-review 可加载', loadSkillByName('grill-review', workspace, userData)?.source === 'builtin')
check('不存在/非法名字返回 null', loadSkillByName('../etc', workspace, userData) === null && loadSkillByName('nope', workspace, userData) === null)

// 安全：符号链接与超大文件跳过
const evilTarget = join(base, 'outside.md')
writeFileSync(evilTarget, '---\nname: evil\ndescription: x\n---\nEVIL')
mkdirSync(join(userData, 'skills', 'evil-link'))
symlinkSync(evilTarget, join(userData, 'skills', 'evil-link', 'SKILL.md'))
check('符号链接技能跳过', loadSkillByName('evil', workspace, userData) === null)
mkdirSync(join(userData, 'skills', 'too-big'))
writeFileSync(
  join(userData, 'skills', 'too-big', 'SKILL.md'),
  `---\nname: too-big\ndescription: x\n---\n${'x'.repeat(MAX_SKILL_BYTES + 10)}`
)
check('超过大小上限跳过', loadSkillByName('too-big', workspace, userData) === null)

// 显式 / 技能名提取
check('提取 /debugging', extractSlashSkillNames('帮我 /debugging 看下报错')[0] === 'debugging')
check('提取多个斜杠技能', extractSlashSkillNames('/ui-verify 和 /debugging').join(',') === 'ui-verify,debugging')
check('普通路径不算技能', extractSlashSkillNames('/usr/bin/node script.js').length === 0)
check('空文本提取为空', extractSlashSkillNames('').length === 0)

rmSync(base, { recursive: true, force: true })
console.log(`\n=== skills 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
