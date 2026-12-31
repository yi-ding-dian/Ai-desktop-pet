/**
 * 极简 ZIP 读取（docx / xlsx 共用）：解析中央目录 + 按条目解压。
 *
 * 只支持 stored(0) / deflate(8)、不支持 ZIP64（文档安全上限内足够）；
 * 显式暴露条目加密标志（flags bit0）与解压后大小，供上层做 ZIP 炸弹 / 加密拦截。
 */
import { inflateRawSync } from 'node:zlib'

export class ZipFormatError extends Error {}
export class ZipEncryptedError extends Error {}

export interface ZipEntry {
  name: string
  flags: number
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

function findEocd(data: Buffer): number {
  const minSize = 22
  if (data.length < minSize) throw new ZipFormatError('too small')
  const start = Math.max(0, data.length - (minSize + 0xffff))
  for (let i = data.length - minSize; i >= start; i -= 1) {
    if (data.readUInt32LE(i) === EOCD_SIG) return i
  }
  throw new ZipFormatError('EOCD not found')
}

export function isZipBuffer(data: Buffer): boolean {
  try {
    findEocd(data)
    return true
  } catch {
    return false
  }
}

export class ZipArchive {
  readonly entries: ZipEntry[] = []
  private readonly byName = new Map<string, ZipEntry>()
  private readonly data: Buffer

  constructor(data: Buffer) {
    this.data = data
    const eocd = findEocd(data)
    const totalEntries = data.readUInt16LE(eocd + 10)
    const centralSize = data.readUInt32LE(eocd + 12)
    const centralOffset = data.readUInt32LE(eocd + 16)
    if (totalEntries === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
      throw new ZipFormatError('zip64 unsupported')
    }
    if (centralOffset + centralSize > data.length) throw new ZipFormatError('corrupt central directory')
    let pos = centralOffset
    for (let i = 0; i < totalEntries; i += 1) {
      if (pos + 46 > data.length || data.readUInt32LE(pos) !== CENTRAL_SIG) {
        throw new ZipFormatError('bad central header')
      }
      const flags = data.readUInt16LE(pos + 8)
      const method = data.readUInt16LE(pos + 10)
      const compressedSize = data.readUInt32LE(pos + 20)
      const uncompressedSize = data.readUInt32LE(pos + 24)
      const nameLen = data.readUInt16LE(pos + 28)
      const extraLen = data.readUInt16LE(pos + 30)
      const commentLen = data.readUInt16LE(pos + 32)
      const localHeaderOffset = data.readUInt32LE(pos + 42)
      if (pos + 46 + nameLen > data.length) throw new ZipFormatError('bad entry name')
      const name = data
        .subarray(pos + 46, pos + 46 + nameLen)
        .toString(flags & 0x800 ? 'utf-8' : 'latin1')
      const entry: ZipEntry = {
        name,
        flags,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset
      }
      this.entries.push(entry)
      this.byName.set(name, entry)
      pos += 46 + nameLen + extraLen + commentLen
    }
  }

  has(name: string): boolean {
    return this.byName.has(name)
  }

  get(name: string): ZipEntry | undefined {
    return this.byName.get(name)
  }

  read(name: string): Buffer {
    const entry = this.byName.get(name)
    if (!entry) throw new ZipFormatError(`missing entry: ${name}`)
    if (entry.flags & 0x1) throw new ZipEncryptedError('encrypted entry')
    const offset = entry.localHeaderOffset
    if (offset + 30 > this.data.length || this.data.readUInt32LE(offset) !== LOCAL_SIG) {
      throw new ZipFormatError('bad local header')
    }
    const nameLen = this.data.readUInt16LE(offset + 26)
    const extraLen = this.data.readUInt16LE(offset + 28)
    const start = offset + 30 + nameLen + extraLen
    const compressed = this.data.subarray(start, start + entry.compressedSize)
    if (entry.method === 0) return Buffer.from(compressed)
    if (entry.method === 8) {
      try {
        return inflateRawSync(compressed)
      } catch (err) {
        throw new ZipFormatError((err as Error).message)
      }
    }
    throw new ZipFormatError(`unsupported compression method ${entry.method}`)
  }
}
