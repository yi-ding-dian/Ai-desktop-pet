/**
 * bash 命令风险启发式（2026-10-24；2026-12-25 改为“先剥安全重定向、拆子命令、去引号再判”）。
 *
 * 用途：确认卡标红（任何模式）+ 自动模式决定“哪些命令仍要确认”。
 * 判定流程：
 *  1. 剥离安全重定向（`2>/dev/null`、`2>&1` 等句柄重定向）——避免把输出丢弃当成写系统目录；
 *  2. 按引号外的 `;`、`&&`、`||`、`|`、换行拆成子命令，逐段判定；
 *  3. 危险模式只在“去掉引号内字符串”的文本上匹配（`python3 -c "print('rm -rf /')"` 不误报）；
 *     受保护目录的路径允许出现在引号里，但写/删动作必须出现在引号外；
 *  4. `rm` 的根目录/家目录参数（如 `rm -rf "/"`）单独按命令名 + 参数识别。
 * **这不是沙箱**：字符串拼接、变量、脚本、base64 编码仍可能绕过；
 * 自动模式只做尽力而为的拦截，界面上要明确提示。
 */

export interface CommandRisk {
  /** 命中致命/系统级操作 */
  dangerous: boolean
  /** 命中的风险标签（展示用） */
  labels: string[]
  /** 递归扫描类命令：只提示“可能很慢”，不算危险 */
  slow: boolean
  /** 版本库提交/合并/推送类命令（svn commit/merge、git commit/push 等；2026-12-30） */
  publishes: boolean
}

const SLOW_SCAN_PATTERN = /-Recurse\b|dir\s+\/s\b|du\s+-[a-z]*s\b|find\s+\/\s/i

/** 致命/系统级命令 */
const DANGEROUS_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\brm\s+(-[a-z]*[rf][a-z]*\s+)*\/(\s|$)/i, label: '删除根目录' },
  { re: /\brm\s+(-[a-z]*[rf][a-z]*\s+)*~(\s|$)/i, label: '删除用户目录' },
  { re: /\bformat\s+[a-z]:/i, label: '格式化磁盘' },
  { re: /\b(diskpart|bcdedit|bootrec)\b/i, label: '磁盘/引导操作' },
  { re: /\b(mkfs|dd\s+[^|]*\bof=)/i, label: '写入磁盘/设备' },
  // 2026-12-28：URL/路径里的 shutdown（如 curl .../api/shutdown）不是关机命令：前面不能是 / 路径、字母数字、点、等号、冒号等
  { re: /(?<![/\w.=:-])\b(shutdown|reboot|poweroff|halt|Restart-Computer|Stop-Computer)\b/i, label: '关机/重启' },
  { re: /\b(del|rd|rmdir)\s+[a-z]:[\\/]?(\s|$)/i, label: '删除盘符根' },
  { re: /\bgit\s+reset\s+--hard\b/i, label: '丢弃全部本地修改' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, label: '删除未跟踪文件' },
  { re: /\bdel\s+\/[sf]\b/i, label: '强制删除' },
  { re: /\bRemove-Item\b.*-Recurse/i, label: '递归删除（PowerShell）' },
  { re: /\breg(\.exe)?\s+(add|delete|import|restore)\b/i, label: '修改注册表' },
  { re: /\bsc(\.exe)?\s+(create|delete|config)\b/i, label: '修改系统服务' },
  { re: /\b(New-Service|Set-Service|Remove-Service)\b/i, label: '修改系统服务' },
  { re: /\bsystemctl\s+(enable|disable|mask|unmask)\b/i, label: '修改系统服务' },
  { re: /\b(pnputil\b.*add-driver|Dism\b.*Add-Driver)\b/i, label: '安装/卸载驱动' },
  { re: /\bschtasks\b.*\/(create|change|delete)\b/i, label: '修改计划任务' },
  { re: /\b(powershell|pwsh)\b.*\s-(e|enc|encodedcommand)\b/i, label: '编码命令（无法审查内容）' }
]

/** 受保护路径的特征串（与 safety/path-safety.ts 的口径一致，命中后再看有没有写/删动作） */
const PROTECTED_HINT = new RegExp(
  [
    'system32',
    '\\\\windows\\b',
    'program files',
    'programdata',
    '\\/etc\\/',
    '\\/usr\\/',
    '\\/bin\\/',
    '\\/sbin\\/',
    '\\/boot\\/',
    '\\/dev\\/'
  ].join('|'),
  'i'
)

/** 带路径参数/删除语义的写命令：路径可能被引号包住，受保护路径可在原文里匹配 */
const PATH_MUTATION_VERB = /\b(rm|del|rd|rmdir|mv|move|copy|cp|tee|truncate|chmod|chown|Remove-Item|Set-Content|Out-File|New-Item|copy-item|move-item)\b/i
/** 写/删类动词：只有同时命中受保护路径时才判危险，避免把 `ls C:\Windows` 误伤 */
const WRITE_VERB = /\b(rm|del|rd|rmdir|mv|move|copy|cp|tee|truncate|chmod|chown|Remove-Item|Set-Content|Out-File|New-Item|copy-item|move-item)\b|>{1,2}/i

/** 安全重定向目标（写它们不算写系统目录；/dev/null 等，2026-12-25 修误报） */
const SAFE_REDIRECT_TARGET = /\/dev\/(?:null|zero|stdout|stderr)\b/gi
/** 句柄重定向（2>&1 / >&2 / 1>&2 等）——不是写文件 */
const FD_REDIRECT = /\d*>&(?:\d+|-)/g

/** 引号内的文本替换为空格（单/双引号，含引号本身）：危险模式只匹配命令、不匹配字符串字面量 */
function stripQuoted(text: string): string {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        out += '  '
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        out += ' '
        continue
      }
      out += ' '
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

/** 引号外按 `;` / `&&` / `||` / `|` / 换行拆子命令（引号内不动） */
function splitSubcommands(text: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let i = 0
  const push = (): void => {
    const trimmed = current.trim()
    if (trimmed) parts.push(trimmed)
    current = ''
  }
  while (i < text.length) {
    const ch = text[i]
    if (quote) {
      current += ch
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += ch + text[i + 1]
      i += 2
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      push()
      i += 1
      continue
    }
    if (ch === '&' && text[i + 1] === '&') {
      push()
      i += 2
      continue
    }
    if (ch === '|' && text[i + 1] === '|') {
      push()
      i += 2
      continue
    }
    if (ch === '|') {
      push()
      i += 1
      continue
    }
    current += ch
    i += 1
  }
  push()
  return parts.length > 0 ? parts : [text]
}

/** 子命令的真实命令名（跳过环境变量赋值与 sudo/env 等前缀，取 basename 小写） */
function commandNameOf(unquotedSub: string): string {
  const tokens = unquotedSub.trim().split(/\s+/).filter(Boolean)
  for (const token of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue
    if (
      token === 'sudo' ||
      token === 'env' ||
      token === 'nohup' ||
      token === 'command' ||
      token === 'time' ||
      token === 'exec'
    ) {
      continue
    }
    return (token.split(/[\\/]/).pop() ?? token).toLowerCase()
  }
  return ''
}

/** rm 的根目录/家目录参数（允许带引号，如 rm -rf "/"） */
const RM_ROOT_ARG = /(?:^|\s)["']?(?:\/|\/\*|~|~\/)["']?(?=\s|$)/

/** 版本库对外提交/合并类子命令（2026-12-30）：不算危险，但提交前仍需用户确认 */
const PUBLISH_SUBCOMMANDS: Record<string, string[]> = {
  git: ['commit', 'push', 'merge', 'rebase', 'cherry-pick'],
  svn: ['commit', 'ci', 'merge', 'import']
}

/** 带参数值的选项：找子命令时连同下一个 token 一起跳过 */
const VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--username',
  '--password',
  '-m',
  '--message',
  '-F',
  '--file',
  '--config-dir',
  '--config-option'
])

/** 子命令名（跳过前缀/选项及其参数值；找不到返回空串） */
function subcommandOf(unquotedSub: string): string {
  const tokens = unquotedSub.trim().split(/\s+/).filter(Boolean)
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(token) ||
      ['sudo', 'env', 'nohup', 'command', 'time', 'exec'].includes(token)
    ) {
      index += 1
      continue
    }
    break
  }
  index += 1 // 跳过命令名本身
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.startsWith('-')) {
      index += VALUE_OPTIONS.has(token) ? 2 : 1
      continue
    }
    return token.toLowerCase()
  }
  return ''
}

export function classifyBashCommand(command: string): CommandRisk {
  const text = command ?? ''
  // ① 去掉安全重定向（/dev/null 等 + 2>&1 句柄重定向）
  const cleaned = text.replace(SAFE_REDIRECT_TARGET, ' ').replace(FD_REDIRECT, ' ')
  const labels: string[] = []
  let publishes = false
  // ② 拆子命令逐段判定
  for (const sub of splitSubcommands(cleaned)) {
    const unquoted = stripQuoted(sub)
    for (const item of DANGEROUS_PATTERNS) {
      if (item.re.test(unquoted)) labels.push(item.label)
    }
    // rm 的根/家目录参数（可能被引号包住，单独按命令名 + 参数识别）
    if (commandNameOf(unquoted) === 'rm' && RM_ROOT_ARG.test(sub)) {
      labels.push('删除根目录')
    }
    // 版本库提交/合并类（svn commit / git push…）：不算危险，单独标记（2026-12-30）
    const name = commandNameOf(unquoted)
    const publishSubs = PUBLISH_SUBCOMMANDS[name]
    if (publishSubs) {
      const subcmd = subcommandOf(unquoted)
      if (publishSubs.includes(subcmd)) publishes = true
    }
    // 受保护路径 + 写/删动作（动词必须出现在引号外）：
    // - rm/cp/chmod/tee 等带路径参数的命令：路径可能被引号包住（rm "/etc/x"）→ 原文里检查；
    // - 纯重定向 `>`：目标一定在引号外 → 只在去引号文本里检查，避免
    //   `printf '#!/bin/sh' > tmp.sh` 把脚本内容里的 /bin/ 误判成写系统目录（2026-12-26 误报）。
    if (WRITE_VERB.test(unquoted)) {
      const hit = PATH_MUTATION_VERB.test(unquoted)
        ? PROTECTED_HINT.test(sub)
        : PROTECTED_HINT.test(unquoted)
      if (hit) labels.push('写入/删除系统目录')
    }
  }
  return {
    dangerous: labels.length > 0,
    labels: Array.from(new Set(labels)),
    slow: SLOW_SCAN_PATTERN.test(text),
    publishes
  }
}
