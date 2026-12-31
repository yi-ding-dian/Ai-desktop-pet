/**
 * 任务模式公共类型出口（2026-12-28 按域下沉到 types/ 目录）：
 * 只做 re-export，外部（IPC channels / preload / 渲染侧）继续从 './types' 引用；
 * 不 import 任何运行时（同 ipc/channels 的约定）。
 */
export * from './types/core'
export * from './types/workspace'
export * from './types/memory'
export * from './types/trace'
