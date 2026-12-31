/**
 * 宠物跟随窗口开关（2026-12-24）：运行时值的来源、持久化与变更入口。
 *
 * 为什么主进程自己存一份：与 pet-scale 同因——工作/教学域随时要读，而后端配置就绪前
 * 宠物窗已创建；设置窗保存时经 IPC 通知主进程，主进程写入 `userData/pet-follow.json`，
 * 下次启动直接读取。后端 `pet.follow_window` 仍是配置的"真相源"，两者由设置面同时写。
 *
 * 语义：false = 打开工作模式 / 教学模式时宠物留在原地不动（不贴窗口/讲台、不跟随、
 * 不随后回位）；运行时切换由 work / teaching 域的 syncPetFollow 立即应用。
 */
import { app } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 当前开关（建窗前由 initPetFollowWindow 读取；默认 true = 跟随窗口） */
let current = true

/** 持久化文件路径（userData；app ready 后可用） */
function storePath(): string {
  return join(app.getPath('userData'), 'pet-follow.json')
}

/** 读取持久化开关（app ready 后调用）；文件缺失/损坏时回退 true（不抛错） */
export function initPetFollowWindow(): boolean {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as { followWindow?: unknown }
    if (typeof raw?.followWindow === 'boolean') current = raw.followWindow
  } catch {
    /* 首次运行/文件损坏：保持默认 true */
  }
  console.log(`[pet-follow] 启动开关：跟随窗口=${current ? '开' : '关'}`)
  return current
}

/** 当前开关 */
export function getPetFollowWindow(): boolean {
  return current
}

/** 写入并更新当前开关（调用方负责通知工作/教学域应用） */
export function savePetFollowWindow(enabled: boolean): void {
  current = enabled
  try {
    writeFileSync(storePath(), JSON.stringify({ followWindow: enabled }), 'utf8')
  } catch (err) {
    console.warn('[pet-follow] 持久化失败（本次会话仍生效）：', err)
  }
}
