/** 工作区输入校验结果（agent:validate-workspace） */
export interface AgentWorkspaceCheck {
  ok: boolean
  /** 校验通过后的 realpath */
  path?: string
  error?: string
}

/** 工作区目录列表的一项（agent:list-dir；只读浏览用，2026-12-27） */
export interface WorkspaceDirEntry {
  name: string
  isDir: boolean
  /** 字节数（目录为 0；符号链接失效时为 0） */
  size: number
  /** 修改时间（毫秒时间戳；链接失效时为 0） */
  mtime: number
  isSymlink?: boolean
  /** 符号链接目标不存在 */
  linkBroken?: boolean
}

/** 工作区目录列表结果（相对 workspace realpath） */
export interface WorkspaceDirListing {
  /** 解析后的工作区 realpath（后续请求以它为准） */
  workspace: string
  /** 相对工作区的目录路径（正斜杠；根目录为 ''） */
  rel: string
  entries: WorkspaceDirEntry[]
  /** 条目数超过上限被截断（只返回前 N 项） */
  truncated?: boolean
}

/** agent:list-dir 的结果包装（失败给出可直接展示的原因） */
export type WorkspaceDirResult =
  | { ok: true; listing: WorkspaceDirListing }
  | { ok: false; error: string }

/**
 * agent:dir-size 的结果（文件夹总大小；2026-12-27，对齐 svn-git directory-size）：
 * partial=true 表示超出文件数 / 耗时上限提前停止，size 只是已统计部分。
 */
export type WorkspaceDirSizeResult =
  | { ok: true; size: number; files: number; partial?: boolean }
  | { ok: false; error: string }

/** 工作区文件名搜索命中项（agent:search-files；2026-12-27；只搜文件不搜目录） */
export interface WorkspaceSearchItem extends WorkspaceDirEntry {
  /** 相对工作区路径（正斜杠） */
  rel: string
}

/** agent:search-files 的结果包装 */
export type WorkspaceSearchResult =
  | { ok: true; items: WorkspaceSearchItem[]; truncated?: boolean }
  | { ok: false; error: string }

/** 文件内容搜索命中（agent:search-content；2026-12-27） */
export interface WorkspaceContentHit {
  /** 相对工作区路径（正斜杠） */
  path: string
  /** 命中所在行号（1 起） */
  line: number
  /** 命中行内容（截断后；命中点在行尾时从命中点前开窗） */
  text: string
}

/** agent:search-content 的结果包装 */
export type WorkspaceContentResult =
  | { ok: true; hits: WorkspaceContentHit[]; truncated?: boolean }
  | { ok: false; error: string }

/** 行数筛选运算符：gte = ≥（无符号默认）、gt = >、lt = < */
export type LineOperator = 'gte' | 'gt' | 'lt'

/** 行数筛选命中的文件（agent:search-lines） */
export interface WorkspaceLineMatch {
  rel: string
  name: string
  /** 文件行数 */
  lines: number
  size: number
  mtime: number
}

/** agent:search-lines 的结果包装 */
export type WorkspaceLineScanResult =
  | { ok: true; items: WorkspaceLineMatch[]; scanned: number; truncated?: boolean }
  | { ok: false; error: string }

/** agent:read-file 的结果（文件标签预览：文本带编码/行尾信息，图片给 data URL；2026-12-27） */
export type WorkspaceFileRead =
  | {
      ok: true
      kind: 'text'
      /** 正文（已把 CRLF 归一为 LF；保存时按 eol 还原） */
      text: string
      size: number
      mtime: number
      encoding: 'utf-8' | 'gbk'
      eol: 'lf' | 'crlf'
      /** 是否允许编辑（仅 UTF-8 文本可编辑；GBK 只读预览） */
      editable: boolean
    }
  | { ok: true; kind: 'image'; dataUrl: string; size: number; mtime: number }
  | { ok: false; error: string; kind?: 'binary' | 'tooLarge' | 'unsupported' }

/** agent:write-file 的结果（保存文本文件后的大小/时间） */
export type WorkspaceFileWriteResult =
  | { ok: true; size: number; mtime: number }
  | { ok: false; error: string }

/** agent:open-with-apps 检测到的外部程序（icon 为 PNG data URL，可缺省；2026-12-27） */
export interface OpenWithApp {
  name: string
  exec: string
  icon?: string
}

/** agent:open-with-apps 的结果 */
export interface OpenWithAppsResult {
  ok: boolean
  apps: OpenWithApp[]
  /** 是否提供「选择其他应用…」（Windows 系统「打开方式」选择器） */
  chooseOpen: boolean
  error?: string
}

/** agent:open-with 的结果 */
export interface OpenWithLaunchResult {
  ok: boolean
  error?: string
}

/**
 * 工作区文件写操作（2026-12-28）：文件标签页拖入复制 / 右键复制粘贴 / 删除 / 重命名 / 新建。
 */
export type WorkspaceConflictMode = 'overwrite' | 'rename' | 'skip'
export interface WorkspaceCopyItemResult {
  name: string
  ok: boolean
  skipped?: boolean
  targetRel?: string
  error?: string
}
export interface WorkspaceCopyResult {
  ok: boolean
  error?: string
  items?: WorkspaceCopyItemResult[]
}
export interface WorkspaceCopyConflictResult {
  ok: boolean
  error?: string
  conflicts?: string[]
}
export interface WorkspaceEntryResult {
  ok: boolean
  rel?: string
  error?: string
}
export interface WorkspaceTrashFailedItem {
  rel: string
  error: string
}
export interface WorkspaceTrashResult {
  ok: boolean
  error?: string
  trashUnavailable?: boolean
  failed?: WorkspaceTrashFailedItem[]
}
export type WorkspaceCreateKind = 'file' | 'dir'

/**
 * 版本库改动（2026-12-31）：文件标签「版本库改动」模式——只读查询工作区的 SVN / Git 状态。
 * 自动识别工作区所属版本库（只识别工作区，工作区外的浏览不做识别）。
 */
export type VcsType = 'git' | 'svn'

export interface VcsEntry {
  /** 相对工作区路径（正斜杠） */
  path: string
  /** 统一状态码：M 修改 / A 新增 / D 删除 / C 冲突 / R 替换 / ! 缺失 / ~ 类型变更 / ? 未跟踪 / I 忽略 / X 外部 */
  code: string
  isDir: boolean
  /** git 重命名的原路径（相对工作区） */
  origPath?: string
  /** 文件最后修改时间（ms；目录角标点击定位「最近」排序用；磁盘上不存在时为 0；2026-12-31） */
  mtime?: number
}

/** agent:vcs-info 结果：type=null 表示工作区不是 Git / SVN 工作副本 */
export type VcsInfoResult = { ok: true; type: VcsType | null } | { ok: false; error: string }

/** agent:vcs-status 结果（shallow=超大工作副本降级为只扫当前目录） */
export type VcsStatusResult =
  | { ok: true; type: VcsType; entries: VcsEntry[]; shallow?: boolean }
  | { ok: false; error: string }

/** agent:vcs-diff 结果（单文件版本库 diff 文本） */
export type VcsDiffResult = { ok: true; output: string } | { ok: false; error: string }
