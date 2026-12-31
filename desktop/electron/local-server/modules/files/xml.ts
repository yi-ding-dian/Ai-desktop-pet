/**
 * fast-xml-parser 的轻量封装（preserveOrder + 去命名空间前缀），供 docx / xlsx 元数据解析用。
 */
import { XMLParser } from 'fast-xml-parser'

export type XmlNode = Record<string, unknown>

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true
})

export function parseXml(xml: string): XmlNode[] {
  return parser.parse(xml) as XmlNode[]
}

/** 元素节点的标签名（跳过属性键与文本节点）；文本/根节点返回 null。 */
export function tagOf(node: XmlNode | null | undefined): string | null {
  if (!node) return null
  for (const key of Object.keys(node)) {
    if (key === ':@' || key === '#text') continue
    return key
  }
  return null
}

/** 元素节点的子节点数组（含文本节点）；非元素返回空数组。 */
export function childrenOf(node: XmlNode | null | undefined): XmlNode[] {
  const tag = tagOf(node)
  if (!node || !tag) return []
  const value = node[tag]
  if (!Array.isArray(value)) return []
  return (value as unknown[]).filter((item): item is XmlNode => typeof item === 'object' && item !== null)
}

/** 直接子元素中指定标签的节点。 */
export function childNodes(node: XmlNode | null | undefined, tag: string): XmlNode[] {
  return childrenOf(node).filter((child) => tagOf(child) === tag)
}

export function firstChild(node: XmlNode | null | undefined, tag: string): XmlNode | undefined {
  return childrenOf(node).find((child) => tagOf(child) === tag)
}

export function attr(node: XmlNode | null | undefined, name: string): string | undefined {
  if (!node) return undefined
  const attrs = node[':@'] as Record<string, unknown> | undefined
  if (!attrs) return undefined
  const value = attrs[`@_${name}`]
  return value === undefined || value === null ? undefined : String(value)
}

/** 取文本节点内容（直接子 #text）。 */
export function directText(node: XmlNode | null | undefined): string {
  if (!node) return ''
  const value = node['#text']
  return typeof value === 'string' ? value : ''
}

/** 深度优先遍历所有元素节点（不含文本节点）。 */
export function walkElements(nodes: XmlNode[], visit: (node: XmlNode, tag: string) => void): void {
  for (const node of nodes) {
    const tag = tagOf(node)
    if (!tag) continue
    visit(node, tag)
    walkElements(childrenOf(node), visit)
  }
}
