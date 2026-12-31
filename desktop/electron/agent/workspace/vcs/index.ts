/** 版本库只读查询入口（2026-12-31）：文件标签「版本库改动」模式用。 */
export { getVcsInfo, getVcsStatus, getVcsDiff } from './status'
export { detectRepo, type RepoInfo, type VcsType } from './detect'
export { killAllChildren } from './exec'
