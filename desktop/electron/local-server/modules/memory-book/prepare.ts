/**
 * 记忆本工具前置解析（对齐 Python 端 application/memory_book_prepare.py）：
 * open_item / run_program / delete_path 的名字→精确值解析与出处校验。
 * 本模块不删除任何真实文件，只校验并返回目标。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { MemoryBookStore } from './store'
import { normalizeLink } from './store'
import { normalizeProgramPath } from './programs'
import { deletableBlockReason, normalizePath } from './paths'
import {
  nameMentioned,
  notFoundMessage,
  pathDeleteIntent,
  pathMentioned,
  stringArg,
  urlMentioned
} from './resolver'
import { itemKindLabel } from './store'

export async function prepareOpen(
  store: MemoryBookStore,
  args: Record<string, unknown>,
  userText: string
): Promise<Record<string, unknown>> {
  const name = stringArg(args, 'name')
  const url = stringArg(args, 'url')
  if (!name && !url) {
    return {
      ok: false,
      code: 'open_item_missing',
      message: '要打开记忆本里的哪一条？或者把要打开的链接发我。'
    }
  }
  if (name) {
    const item = await store.findByName(name)
    if (!item) {
      return { ok: false, code: 'item_not_found', message: await notFoundMessage(store, name) }
    }
    if (item.kind === 'text') {
      return {
        ok: false,
        code: 'item_not_openable',
        message: `『${item.name}』是一段文字，不是链接或文件；你可以直接问我它的内容。`
      }
    }
    if (item.kind === 'program') {
      return {
        ok: false,
        code: 'item_is_program',
        message: `『${item.name}』是一个程序，不是链接或文件。说“运行 ${item.name}”我就会启动它。`
      }
    }
    if (item.kind === 'path' && !store.pathOk(item)) {
      return {
        ok: false,
        code: 'path_missing',
        message:
          `『${item.name}』的路径现在找不到：${item.value}\n` +
          '可能被移动/删除，或磁盘没连接。可以在设置 → 记忆本里更新，或者告诉我新路径。'
      }
    }
    return { ok: true, args: { kind: item.kind, value: item.value, name: item.name } }
  }
  let normalized: string
  try {
    normalized = normalizeLink(url)
  } catch (err) {
    return { ok: false, code: 'bad_url', message: (err as Error).message }
  }
  if (!urlMentioned(normalized, userText)) {
    return {
      ok: false,
      code: 'url_not_in_message',
      message:
        '只能打开你本轮消息里出现过的链接，或者先把链接记到记忆本。' +
        '这样别人写在文件/网页里的链接不能诱导我打开。'
    }
  }
  return { ok: true, args: { kind: 'link', value: normalized } }
}

export async function prepareRunProgram(
  store: MemoryBookStore,
  args: Record<string, unknown>,
  userText: string
): Promise<Record<string, unknown>> {
  const name = stringArg(args, 'name')
  const rawPath = stringArg(args, 'path')
  if (!name && !rawPath) {
    return {
      ok: false,
      code: 'run_program_missing',
      message: '要运行哪个程序？告诉我名字或可执行文件的绝对路径。'
    }
  }
  if (name && rawPath) {
    return {
      ok: false,
      code: 'run_program_ambiguous_args',
      message: '一次只能运行一个程序：给我名字，或者给绝对路径。'
    }
  }
  if (name) {
    const item = await store.findByName(name)
    if (item) {
      if (item.kind !== 'program') {
        const hint =
          item.kind === 'link' || item.kind === 'path' ? `想打开它请说“打开 ${item.name}”。` : ''
        return {
          ok: false,
          code: 'item_not_program',
          message: `『${item.name}』是一条${itemKindLabel(item)}，不是程序。${hint}`
        }
      }
      if (!store.pathOk(item)) {
        return {
          ok: false,
          code: 'program_missing',
          message:
            `『${item.name}』现在运行不了：${item.value}\n` +
            '可能被移动/删除，或没有执行权限。可以在设置 → 记忆本里更新。'
        }
      }
      return { ok: true, args: { kind: 'program', name: item.name, path: item.value } }
    }
    if (!nameMentioned(name, userText)) {
      return {
        ok: false,
        code: 'name_not_in_message',
        message:
          '只能运行你本轮消息里点名说出的应用，或者先在设置 → 记忆本里登记。' +
          '这样别人写在文件/网页里的应用名不能诱导我启动。'
      }
    }
    return { ok: true, args: { kind: 'app', name } }
  }
  let target: string
  try {
    target = normalizeProgramPath(rawPath)
  } catch (err) {
    return { ok: false, code: 'bad_program', message: (err as Error).message }
  }
  if (!pathMentioned(rawPath, userText)) {
    return {
      ok: false,
      code: 'path_not_in_message',
      message:
        '只能运行你本轮消息里明确给出的路径，或者先在设置 → 记忆本里登记。' +
        '这样别人写在文件/网页里的路径不能诱导我运行。'
    }
  }
  return {
    ok: true,
    args: { kind: 'path', name: path.basename(target), path: target }
  }
}

export async function prepareDeletePath(
  store: MemoryBookStore,
  args: Record<string, unknown>,
  userText: string
): Promise<Record<string, unknown>> {
  const name = stringArg(args, 'name')
  const rawPath = stringArg(args, 'path')
  if (!name && !rawPath) {
    return {
      ok: false,
      code: 'delete_path_missing',
      message: '要删哪个文件或文件夹？给我名字或绝对路径。'
    }
  }
  let itemName = ''
  let targetText = rawPath
  if (name) {
    const item = await store.findByName(name)
    if (!item) {
      return { ok: false, code: 'item_not_found', message: await notFoundMessage(store, name) }
    }
    if (item.kind === 'program') {
      return {
        ok: false,
        code: 'item_is_program',
        message: `『${item.name}』是程序条目，只能从记忆本删除记录，不会删除磁盘上的程序文件。`
      }
    }
    if (item.kind !== 'path') {
      return {
        ok: false,
        code: 'item_not_path',
        message:
          `『${item.name}』是一条${itemKindLabel(item)}，不是本机文件/文件夹。` +
          '如果只想删记忆本记录，请用删除记录。'
      }
    }
    if (!nameMentioned(item.name, userText)) {
      return {
        ok: false,
        code: 'item_not_mentioned',
        message:
          `请明确告诉我要删的是『${item.name}』，我才会弹确认气泡；` +
          '只说“那个文件夹”时我会先问清楚。'
      }
    }
    const intent = pathDeleteIntent(userText)
    if (intent === 'record') {
      return {
        ok: false,
        code: 'delete_record_not_file',
        message:
          `你是在删记忆本记录，不是删文件。已经用「从记忆本删掉」处理就好——` +
          `我不会动 ${item.value} 这个文件/文件夹。`
      }
    }
    if (intent === 'ambiguous') {
      return {
        ok: false,
        code: 'delete_path_ambiguous',
        message:
          `『${item.name}』是本机路径（${item.value}）。你是想只删记忆本记录，` +
          '还是连这个文件/文件夹一起删？如果连文件一起删，请明确说' +
          '“把『…』这个文件夹删了”，我会弹确认气泡再动手。'
      }
    }
    targetText = item.value
    itemName = item.name
  } else if (!pathMentioned(rawPath, userText)) {
    return {
      ok: false,
      code: 'path_not_in_message',
      message: '只能删除你本轮消息里明确给出的路径。'
    }
  }
  let target: string
  try {
    target = normalizePath(targetText)
  } catch (err) {
    return { ok: false, code: 'bad_path', message: (err as Error).message }
  }
  const reason = deletableBlockReason(target)
  if (reason !== null) {
    return {
      ok: false,
      code: 'path_protected',
      message: `这个路径不能删：${reason}\n${target}`
    }
  }
  let isDir = false
  try {
    isDir = fs.statSync(target).isDirectory()
  } catch {
    isDir = false
  }
  return {
    ok: true,
    args: { kind: isDir ? 'dir' : 'file', path: target, name: itemName }
  }
}
