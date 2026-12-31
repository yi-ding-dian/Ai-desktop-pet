/**
 * 系统提示词契约回归测试（2026-12-28）：npm run test:prompt
 *
 * 校验提示词结构/优先级/平台条件注入/模式说明/按需严格评审块/浏览器验证策略，
 * 防止后续修改提示词时把踩过的坑（绕路、误判、旧指引）改回来。
 */
import { appendCurrentTimeNote, buildAgentSystemPrompt, isGrillRequest } from './prompt'
import { loadSkillByName } from '../memory/skills'
import { MCP_SYSTEM_HINT } from '../../mcp/tools'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) pass++
  else failures.push(detail ? `${name}: ${detail}` : name)
}

const now = new Date(2026, 11, 28, 15, 0)
const linuxPlan = buildAgentSystemPrompt('plan', '', '', { platform: 'linux' })
const winAuto = buildAgentSystemPrompt('auto', '', '', { platform: 'win32' })
const darwinStd = buildAgentSystemPrompt('standard', '', '', { platform: 'darwin' })

// 1. 结构分段 + 显式优先级
for (const header of [
  '# 规则优先级',
  '# 工作方式',
  '# 输出',
  '# 长期记忆',
  '# 路径与安全',
  '# 命令环境（Linux）'
]) {
  check(`结构分段：${header}`, linuxPlan.includes(header))
}
check(
  '显式优先级：安全与权限 > 用户当前要求 > 模式 > 风格',
  linuxPlan.includes('安全与权限策略 > 用户当前消息的明确要求 > 当前执行模式说明 > 本文的风格偏好')
)
check('系统提示词不含当前时间（避免重启/重建 Agent 破坏前缀缓存）', !linuxPlan.includes('当前本地时间'))
const timeNote = appendCurrentTimeNote('帮我搜一下今天的新闻', now)
check('用户消息末尾附注当前本地时间', timeNote.startsWith('帮我搜一下今天的新闻') && timeNote.includes('当前本地时间：2026-12-28 15:00') && timeNote.includes('UTC+08:00'))
check('用户消息附注保留联网搜索日期提示', timeNote.includes('联网搜索时把年份和日期写进关键词') && timeNote.includes('2026年12月28日 新闻'))
check('主提示词瘦身预算', linuxPlan.length <= 6000, `${linuxPlan.length} 字符`)
check(
  '不重复工具默认值（read_file 200 行/1500 tokens 留在工具描述）',
  !linuxPlan.includes('1500 tokens') && !linuxPlan.includes('默认最多 200 行'),
  '提示词仍重复工具默认值'
)

// 2. 平台条件注入
check('Windows 注入 cmd/PowerShell 说明', winAuto.includes('没有 wmic') && winAuto.includes('# 命令环境（Windows）'))
check('Windows 不混入 Linux 沙箱说明', !winAuto.includes('Linux 上默认运行在沙箱内') && !winAuto.includes('沙箱内'))
check('Linux 注入沙箱/network/outside 说明', linuxPlan.includes('沙箱内') && linuxPlan.includes('network=true') && linuxPlan.includes('outside=true'))
check('Linux 不混入 Windows wmic 说明', !linuxPlan.includes('wmic'))
check('其他平台只有通用命令环境段', darwinStd.includes('# 命令环境') && !darwinStd.includes('wmic') && !darwinStd.includes('Linux 上默认运行在沙箱内'))

// 3. 浏览器验证策略（2026-12-28 修正；详细检查单移到内置 ui-verify 技能）
const uiSkill = loadSkillByName('ui-verify', null, '')?.body ?? ''
const grillSkill = loadSkillByName('grill-review', null, '')?.body ?? ''
check('主提示词指向 ui-verify 技能', linuxPlan.includes("load_skill('ui-verify')"))
check('ui-verify 技能：优先复用项目现有 e2e/验证脚本', uiSkill.includes('优先复用它的启动方式与断言写法'))
check('ui-verify 技能：写最小临时脚本一次跑完断言', uiSkill.includes('写一个尽量小的临时验证脚本，一次跑完关键断言'))
check(
  'ui-verify 技能：MCP 只快速查看、不手点全流程',
  uiSkill.includes('浏览器 MCP 工具只用于快速查看页面/确认元素') &&
    uiSkill.includes('不要用 MCP 一步步手工点完整个流程')
)
check('ui-verify 技能：不猜 MCP 截图保存路径', uiSkill.includes('不要猜文件保存路径去 read_file'))
check('ui-verify 技能：验证服务用 kill 停止', uiSkill.includes('用完用 kill 进程停止') && uiSkill.includes('不要用 shutdown/reboot 类命令'))
check('主提示词不含详细浏览器验证段/旧指引', !linuxPlan.includes('写一个尽量小的临时验证脚本') && !linuxPlan.includes('不要写临时 Playwright/e2e 脚本') && !linuxPlan.includes('直接调用它们操作/查看页面'))
check('主提示词含技能索引注入位置说明', buildAgentSystemPrompt('plan', '', '', { platform: 'linux', skillsIndex: '- ui-verify（内置）：界面验证' }).includes('# 可用技能（skills）') && buildAgentSystemPrompt('plan', '', '', { platform: 'linux', skillsIndex: '- ui-verify（内置）：界面验证' }).includes('- ui-verify（内置）：界面验证'))
check(
  'MCP 提示与新验证策略一致',
  MCP_SYSTEM_HINT.includes('最小临时脚本') && !MCP_SYSTEM_HINT.includes('不要写临时 Playwright/e2e 脚本')
)

// 4. 计划模式：轻量澄清常驻、严格评审按需
check('计划模式含歧义自检与轻量提问', linuxPlan.includes('最多 1–2 个关键问题') && linuxPlan.includes('假设与待确认'))
check('计划模式禁止尝试写类工具', linuxPlan.includes('不要尝试调用写文件/改文件/删除/执行命令/保存记忆类工具'))
check('计划模式含「开始」自动切自动说明', linuxPlan.includes('系统会自动切到自动模式'))
check('严格评审不常驻系统提示', !linuxPlan.includes('【严格评审模式') && !linuxPlan.includes('进入严格访谈') && !grillSkill.includes('【严格评审'))
check(
  '严格评审技能内容完整',
  grillSkill.includes('隐含假设') &&
    grillSkill.includes('验收标准') &&
    grillSkill.includes('假设 / 风险 / 反例')
)

// 5. 严格评审触发词
for (const text of [
  '帮我审一下方案',
  '这个计划挑挑毛病',
  '严格评审一下',
  'grill 我',
  '质疑一下这个设计',
  '帮我评审',
  '评审这个方案'
]) {
  check(`grill 触发：${text}`, isGrillRequest(text))
}
for (const text of ['不用评审', '评审系统怎么用', '代码评审是什么', '这个质疑合理吗', '开始', '帮我看看这段代码']) {
  check(`grill 不触发：${text}`, !isGrillRequest(text))
}

// 6. 模式说明关键约束
check('plan 只读', linuxPlan.includes('不能写文件、改文件、删除或执行命令'))
check('auto 意图判断', winAuto.includes('动手前先判断用户意图'))
for (const header of ['当前执行模式：计划', '当前执行模式：自动', '当前执行模式：全自动', '当前执行模式：标准']) {
  const mode = header.includes('计划') ? 'plan' : header.includes('全自动') ? 'full' : header.includes('自动') ? 'auto' : 'standard'
  check(`模式说明存在：${header}`, buildAgentSystemPrompt(mode as 'plan').includes(header))
}

// 7. 典型任务场景提示词契约（行为回归场景清单的确定性部分）
const scenarios: Array<{ name: string; ok: boolean; detail?: string }> = [
  {
    name: '场景-咨询计划模式：包含轻量澄清且禁止写工具',
    ok: linuxPlan.includes('输出计划、待办或执行步骤') && linuxPlan.includes('不要尝试调用写文件')
  },
  {
    name: '场景-UI 验证：主提示词指向技能，技能不鼓励 MCP 手点全流程',
    ok: linuxPlan.includes("load_skill('ui-verify')") && !linuxPlan.includes('直接调用它们操作/查看页面') && uiSkill.includes('不要用 MCP 一步步手工点完整个流程')
  },
  {
    name: '场景-严格评审：仅通过 isGrillRequest 按需注入 grill-review 技能',
    ok: isGrillRequest('审一下这个方案') && !linuxPlan.includes('【严格评审模式') && grillSkill.includes('假设 / 风险 / 反例')
  }
]
for (const s of scenarios) check(s.name, s.ok, s.detail)

console.log(`\n=== prompt 回归测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((f) => console.error(`  ✗ ${f}`))
  process.exit(1)
}
