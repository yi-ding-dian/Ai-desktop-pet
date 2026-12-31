/**
 * local-server 文件抽取离线自测（npm run test:internal 一并运行）：
 * 文本编码/限额/图片/OLE 拦截、docx（段落/表格/合并/TSV 降级）、xlsx（隐藏表/合并/正式表格/公式）、
 * pdf（页码/页范围/加密拒绝路径/无文字层）、extractFiles 契约。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, unzipSync, zipSync } from 'fflate'
import XLSX from 'xlsx'
import { extractDocxIfPresent, MD_MAX_COLS, MD_MAX_ROWS } from './docx'
import { ExcelExtractError, extractExcelIfPresent } from './excel'
import { extractPdfIfPresent, PdfExtractError } from './pdf'
import { extractFiles } from './index'
import { DEFAULT_FILE_LIMITS, readAttachments, type FileLimits } from './reader'

let passed = 0
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn()
  passed += 1
  console.log(`ok - ${name}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-local-files-'))
let caseIndex = 0
function freshDir(): string {
  caseIndex += 1
  const dir = path.join(tmpRoot, `case-${caseIndex}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function limits(overrides: Partial<FileLimits> = {}): FileLimits {
  return {
    max_chars: 20_000,
    max_bytes: 1024 * 1024,
    max_per_turn: 3,
    max_image_bytes: 8 * 1024 * 1024,
    allow_images: true,
    ...overrides
  }
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=',
  'base64'
)

// ---------------------------------------------------------------- 样本构造

function makeDocxZip(bodyXml: string): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body>${bodyXml}</w:body></w:document>`
  return Buffer.from(
    zipSync({
      'word/document.xml': strToU8(xml),
      '[Content_Types].xml': strToU8('<Types/>')
    })
  )
}

function docxP(text: string, style?: string): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

function docxTc(text: string, opts: { span?: number; vmerge?: 'restart' | 'continue' } = {}): string {
  const pr: string[] = []
  if (opts.span && opts.span > 1) pr.push(`<w:gridSpan w:val="${opts.span}"/>`)
  if (opts.vmerge === 'restart') pr.push('<w:vMerge w:val="restart"/>')
  else if (opts.vmerge === 'continue') pr.push('<w:vMerge/>')
  const prXml = pr.length ? `<w:tcPr>${pr.join('')}</w:tcPr>` : ''
  const pXml = text ? `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>` : '<w:p/>'
  return `<w:tc>${prXml}${pXml}</w:tc>`
}

function docxTbl(rows: string[]): string {
  return `<w:tbl>${rows.join('')}</w:tbl>`
}

function docxTr(cells: string[]): string {
  return `<w:tr>${cells.join('')}</w:tr>`
}

function addZipFiles(buf: Buffer, files: Record<string, string>): Buffer {
  const entries = unzipSync(new Uint8Array(buf))
  for (const [name, content] of Object.entries(files)) entries[name] = strToU8(content)
  return Buffer.from(zipSync(entries))
}

function writeXlsx(workbook: XLSX.WorkBook, extraFiles?: Record<string, string>): Buffer {
  const buf = Buffer.from(
    XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Uint8Array
  )
  return extraFiles ? addZipFiles(buf, extraFiles) : buf
}

function makePdf(pages: Array<string | null>): Buffer {
  const objs: string[] = []
  const fontId = 3 + pages.length * 2
  objs.push('<</Type/Catalog/Pages 2 0 R>>')
  const kids = pages.map((_page, i) => `${3 + i * 2} 0 R`).join(' ')
  objs.push(`<</Type/Pages/Kids[${kids}]/Count ${pages.length}>>`)
  pages.forEach((text, i) => {
    const pageId = 3 + i * 2
    const contentId = pageId + 1
    const resources = text === null ? '' : `/Resources<</Font<</F1 ${fontId} 0 R>>>>/Contents ${contentId} 0 R`
    objs.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]${resources}>>`)
    if (text !== null) {
      const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
      objs.push(`<</Length ${stream.length}>>\nstream\n${stream}\nendstream`)
    } else {
      objs.push('<<>>')
    }
  })
  objs.push('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>')
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((body, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefPos = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  offsets.forEach((offset) => {
    out += `${String(offset).padStart(10, '0')} 00000 n \n`
  })
  out += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

async function expectRejected(promise: Promise<unknown>, code: string): Promise<Error> {
  try {
    await promise
  } catch (err) {
    const error = err as Error & { code?: string }
    assert.equal(error.code, code, `期望 code=${code}，实际 ${error.code}（${error.message}）`)
    return error
  }
  throw new Error(`期望被拒绝（code=${code}），但调用成功了`)
}

// ---------------------------------------------------------------- 测试

async function main(): Promise<void> {
  await check('文本读取：换行归一、GB18030 回退、去重、显示名', async () => {
    const dir = freshDir()
    const hello = path.join(dir, 'hello.py')
    fs.writeFileSync(hello, 'print(1)\r\nprint(2)\r\n', 'utf-8')
    const result = await readAttachments([{ path: hello }], limits())
    assert.equal(result.length, 1)
    assert.equal(result[0].name, 'hello.py')
    assert.equal(result[0].text, 'print(1)\nprint(2)\n')
    assert.equal(result[0].chars, result[0].text.length)
    assert.equal(result[0].imageUrl, null)

    const gbk = path.join(dir, 'gbk.txt')
    fs.writeFileSync(gbk, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xe0, 0xc2, 0xeb, 0xb2, 0xe2, 0xca, 0xd4]))
    const gbkResult = await readAttachments([{ path: gbk }], limits())
    assert.equal(gbkResult[0].text, '中文编码测试')

    const dedup = await readAttachments([{ path: hello }, { path: hello }], limits())
    assert.equal(dedup.length, 1)

    const nested = path.join(dir, 'nested')
    fs.mkdirSync(nested)
    const real = path.join(nested, 'real.txt')
    fs.writeFileSync(real, 'hi', 'utf-8')
    const named = await readAttachments(
      [{ path: real, name: 'D:/secret/real.txt' }],
      limits()
    )
    assert.equal(named[0].name, 'real.txt')
  })

  await check('文本拒绝路径：相对路径/不存在/目录/二进制/空文件/超长/合计超限/数量', async () => {
    const dir = freshDir()
    await expectRejected(readAttachments([{ path: 'relative.txt' }], limits()), 'INVALID_PATH')
    await expectRejected(readAttachments([{ path: path.join(dir, 'nope.txt') }], limits()), 'NOT_FOUND')
    await expectRejected(readAttachments([{ path: dir }], limits()), 'NOT_A_FILE')

    const zipLike = path.join(dir, 'archive.zip')
    fs.writeFileSync(zipLike, Buffer.from('PK\x03\x04\x00\x00\x00\x00', 'latin1'))
    await expectRejected(readAttachments([{ path: zipLike }], limits()), 'FILE_BINARY')

    const empty = path.join(dir, 'empty.txt')
    fs.writeFileSync(empty, '')
    await expectRejected(readAttachments([{ path: empty }], limits()), 'FILE_EMPTY')

    const long = path.join(dir, 'long.txt')
    fs.writeFileSync(long, '字'.repeat(11), 'utf-8')
    const longErr = await expectRejected(readAttachments([{ path: long }], limits({ max_chars: 10 })), 'FILE_TOO_LONG')
    assert.match(longErr.message, /11/)

    const first = path.join(dir, 'a.txt')
    const second = path.join(dir, 'b.txt')
    fs.writeFileSync(first, 'a'.repeat(6))
    fs.writeFileSync(second, 'b'.repeat(6))
    await expectRejected(
      readAttachments([{ path: first }, { path: second }], limits({ max_chars: 10 })),
      'FILES_TOO_LONG'
    )
    await expectRejected(
      readAttachments([{ path: first }, { path: second }], limits({ max_per_turn: 1 })),
      'TOO_MANY_FILES'
    )
  })

  await check('图片：PNG/JPEG/GIF/WebP 识别、禁用与大小限制、不占文字字数', async () => {
    const dir = freshDir()
    const png = path.join(dir, 'pixel.png')
    fs.writeFileSync(png, TINY_PNG)
    const result = await readAttachments([{ path: png }], limits())
    assert.equal(result[0].imageUrl?.startsWith('data:image/png;base64,'), true)
    assert.equal(result[0].mime, 'image/png')
    assert.equal(result[0].chars, 0)
    assert.equal(result[0].text, '')

    const sigs: Array<[string, Buffer, string]> = [
      ['photo.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]), 'image/jpeg'],
      ['anim.gif', Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(16)]), 'image/gif'],
      [
        'pic.webp',
        Buffer.concat([
          Buffer.from('RIFF', 'latin1'),
          Buffer.from([16, 0, 0, 0]),
          Buffer.from('WEBP', 'latin1'),
          Buffer.alloc(8)
        ]),
        'image/webp'
      ]
    ]
    for (const [name, data, mime] of sigs) {
      const file = path.join(dir, name)
      fs.writeFileSync(file, data)
      const out = await readAttachments([{ path: file }], limits())
      assert.equal(out[0].mime, mime)
    }

    await expectRejected(readAttachments([{ path: png }], limits({ allow_images: false })), 'IMAGE_DISABLED')
    await expectRejected(readAttachments([{ path: png }], limits({ max_image_bytes: 10 })), 'IMAGE_TOO_LARGE')

    const text = path.join(dir, 'note.txt')
    fs.writeFileSync(text, 'hello')
    const mixed = await readAttachments(
      [{ path: png }, { path: text }],
      limits({ max_chars: 5, max_per_turn: 2 })
    )
    assert.deepEqual(mixed.map((item) => item.imageUrl !== null), [true, false])
    assert.equal(mixed[1].chars, 5)
  })

  await check('OLE 老式/加密容器：清晰提示', async () => {
    const dir = freshDir()
    const ole = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(32)
    ])
    const doc = path.join(dir, 'old.doc')
    fs.writeFileSync(doc, ole)
    const errDoc = await expectRejected(readAttachments([{ path: doc }], limits()), 'DOC_LEGACY')
    assert.match(errDoc.message, /另存为 \.docx/)

    const xls = path.join(dir, 'old.xls')
    fs.writeFileSync(xls, ole)
    const errXls = await expectRejected(readAttachments([{ path: xls }], limits()), 'XLS_LEGACY')
    assert.match(errXls.message, /另存为 \.xlsx/)

    const lockedXlsx = path.join(dir, 'locked.xlsx')
    fs.writeFileSync(lockedXlsx, ole)
    const errXlsx = await expectRejected(readAttachments([{ path: lockedXlsx }], limits()), 'XLSX_ENCRYPTED')
    assert.match(errXlsx.message, /加密/)

    const lockedDocx = path.join(dir, 'locked.docx')
    fs.writeFileSync(lockedDocx, ole)
    await expectRejected(readAttachments([{ path: lockedDocx }], limits()), 'DOCX_ENCRYPTED')
  })

  await check('DOCX：段落顺序 + 小表 Markdown + 标题前缀 + 合并单元格', async () => {
    const dir = freshDir()
    const body =
      docxP('开头段落') +
      docxP('标题一', 'Heading1') +
      docxTbl([
        docxTr([docxTc('姓名'), docxTc('年龄')]),
        docxTr([docxTc('张三'), docxTc('28')])
      ]) +
      docxP('结尾段落')
    const p = path.join(dir, 'report.docx')
    fs.writeFileSync(p, makeDocxZip(body))
    const result = await readAttachments([{ path: p }], limits())
    const text = result[0].text
    assert.ok(text.indexOf('开头段落') < text.indexOf('表 1（2 行 × 2 列）'))
    assert.ok(text.indexOf('表 1（2 行 × 2 列）') < text.indexOf('结尾段落'))
    assert.match(text, /\| 列1 \| 列2 \|/)
    assert.match(text, /\| 姓名 \| 年龄 \|/)
    assert.match(text, /\| 张三 \| 28 \|/)
    assert.match(text, /^# 标题一$/m)
    assert.doesNotMatch(text, /（含合并单元格）/)

    const mergedBody = docxTbl([
      docxTr([docxTc('合并标题', { span: 2 })]),
      docxTr([docxTc('左'), docxTc('右')])
    ])
    const mergedPath = path.join(dir, 'merged.docx')
    fs.writeFileSync(mergedPath, makeDocxZip(mergedBody))
    const mergedText = (await readAttachments([{ path: mergedPath }], limits()))[0].text
    assert.match(mergedText, /（含合并单元格）/)
    assert.equal(mergedText.split('合并标题').length - 1, 1)
    assert.match(mergedText, /\| 左 \| 右 \|/)

    const vmergeBody = docxTbl([
      docxTr([docxTc('华东', { vmerge: 'restart' }), docxTc('A')]),
      docxTr([docxTc('', { vmerge: 'continue' }), docxTc('B')])
    ])
    const vmergePath = path.join(dir, 'vmerge.docx')
    fs.writeFileSync(vmergePath, makeDocxZip(vmergeBody))
    const vmergeText = (await readAttachments([{ path: vmergePath }], limits()))[0].text
    assert.match(vmergeText, /（含合并单元格）/)
    assert.equal(vmergeText.split('华东').length - 1, 1)
    assert.match(vmergeText, /\| A \|/)
    assert.match(vmergeText, /\| B \|/)
  })

  await check('DOCX：超宽/超长表格降级 TSV，单元格不丢失', async () => {
    const dir = freshDir()
    const cols = MD_MAX_COLS + 1
    const wideRows: string[] = []
    for (let r = 0; r < 2; r += 1) {
      const cells: string[] = []
      for (let c = 0; c < cols; c += 1) cells.push(docxTc(`r${r}c${c}`))
      wideRows.push(docxTr(cells))
    }
    const widePath = path.join(dir, 'wide.docx')
    fs.writeFileSync(widePath, makeDocxZip(docxTbl(wideRows)))
    const wideText = (await readAttachments([{ path: widePath }], limits()))[0].text
    assert.match(wideText, new RegExp(`表 1（2 行 × ${cols} 列）`))
    assert.doesNotMatch(wideText, /（含合并单元格）/)
    assert.ok(wideText.includes('\t'))
    assert.doesNotMatch(wideText, /\| 列1 \|/)
    for (let r = 0; r < 2; r += 1) {
      for (let c = 0; c < cols; c += 1) assert.ok(wideText.includes(`r${r}c${c}`))
    }

    const rows = MD_MAX_ROWS + 1
    const longRows: string[] = []
    for (let r = 0; r < rows; r += 1) longRows.push(docxTr([docxTc(`k${r}`), docxTc(`v${r}`)]))
    const longPath = path.join(dir, 'long.docx')
    fs.writeFileSync(longPath, makeDocxZip(docxTbl(longRows)))
    const longText = (await readAttachments([{ path: longPath }], limits()))[0].text
    assert.match(longText, new RegExp(`表 1（${rows} 行 × 2 列）`))
    assert.ok(longText.includes('\t'))
  })

  await check('DOCX：无效/无正文/空文档/超限拒绝', async () => {
    const dir = freshDir()
    const fake = path.join(dir, 'fake.docx')
    fs.writeFileSync(fake, Buffer.from(zipSync({ 'hello.txt': strToU8('not a word document') })))
    await expectRejected(readAttachments([{ path: fake }], limits()), 'DOCX_INVALID')

    const empty = path.join(dir, 'empty.docx')
    fs.writeFileSync(empty, makeDocxZip('<w:sectPr/>'))
    await expectRejected(readAttachments([{ path: empty }], limits()), 'DOCX_NO_TEXT')

    const longText = path.join(dir, 'long-text.docx')
    fs.writeFileSync(longText, makeDocxZip(docxP('字'.repeat(100))))
    const err = await expectRejected(
      readAttachments([{ path: longText }], limits({ max_chars: 50 })),
      'FILE_TOO_LONG'
    )
    assert.match(err.message, /50/)

    const notZip = path.join(dir, 'not-zip.docx')
    fs.writeFileSync(notZip, 'plain text but named docx')
    await expectRejected(readAttachments([{ path: notZip }], limits()), 'DOCX_INVALID')
  })

  await check('XLSX：日期/百分比/TSV 与多工作表 + 隐藏表跳过', async () => {
    const dir = freshDir()
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([
      ['地区', '金额', '日期', '进度'],
      ['华东', 1200, null, 0.8]
    ])
    ws['C2'] = { t: 'n', v: 46023, z: 'yyyy-mm-dd' }
    ws['D2'].z = '0%'
    ws['!ref'] = 'A1:D2'
    XLSX.utils.book_append_sheet(wb, ws, '销售')
    const path1 = path.join(dir, 'sales.xlsx')
    fs.writeFileSync(path1, writeXlsx(wb))
    const text = (await readAttachments([{ path: path1 }], limits()))[0].text
    assert.match(text, /工作表：销售（2 行 × 4 列）/)
    assert.match(text, /地区\t金额\t日期\t进度/)
    assert.match(text, /华东\t1200\t2026-01-01\t80%/)

    const wb2 = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([['one']]), '一表')
    XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([['two']]), '二表')
    XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([['secret']]), '隐藏表')
    wb2.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 0 }, { Hidden: 1 }] }
    const path2 = path.join(dir, 'sheets.xlsx')
    fs.writeFileSync(path2, writeXlsx(wb2))
    const text2 = (await readAttachments([{ path: path2 }], limits()))[0].text
    assert.match(text2, /工作表：一表/)
    assert.match(text2, /工作表：二表/)
    assert.doesNotMatch(text2, /隐藏表/)
    assert.match(text2, /已跳过 1 个隐藏工作表/)
  })

  await check('XLSX：合并单元格清单与网格留空', async () => {
    const dir = freshDir()
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([
      ['合并标题', null, null],
      ['华东', 'A', 100],
      [null, 'B', 120]
    ])
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 1 } },
      { s: { r: 1, c: 0 }, e: { r: 2, c: 0 } }
    ]
    ws['!ref'] = 'A1:C3'
    XLSX.utils.book_append_sheet(wb, ws, '合并')
    const p = path.join(dir, 'merged.xlsx')
    fs.writeFileSync(p, writeXlsx(wb))
    const text = (await readAttachments([{ path: p }], limits()))[0].text
    assert.match(text, /（含合并单元格）/)
    assert.match(text, /合并单元格：A1:B1=合并标题；A2:A3=华东/)
    assert.match(text, /华东\tA\t100/)
    assert.match(text, /\tB\t120/)
  })

  await check('XLSX：正式表格拆块 + 表格外零散单元格', async () => {
    const dir = freshDir()
    const wb = XLSX.utils.book_new()
    const rows: unknown[][] = [
      ['Region', 'Amount', 'Qty', null, 'Metric', 'Value'],
      ['East', 100, 2, null, 'Total', 180],
      ['South', 80, 1],
      [],
      ['备注：仅测试']
    ]
    const ws = XLSX.utils.aoa_to_sheet(rows)
    ws['!ref'] = 'A1:F5'
    if (!ws['A5']) ws['A5'] = { t: 's', v: '备注：仅测试' }
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const tableXml = (name: string, ref: string): string =>
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="${name}" displayName="${name}" ref="${ref}" totalsRowShown="0"><tableColumns count="3"/></table>`
    const rels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table2.xml"/>' +
      '</Relationships>'
    const buf = writeXlsx(wb, {
      'xl/worksheets/_rels/sheet1.xml.rels': rels,
      'xl/tables/table1.xml': tableXml('Sales', 'A1:C3'),
      'xl/tables/table2.xml': tableXml('Summary', 'E1:F2')
    })
    const p = path.join(dir, 'tables.xlsx')
    fs.writeFileSync(p, buf)
    const text = (await readAttachments([{ path: p }], limits()))[0].text
    assert.match(text, /表格：Sales（A1:C3，3 行 × 3 列）/)
    assert.match(text, /Region\tAmount\tQty/)
    assert.match(text, /表格：Summary（E1:F2，2 行 × 2 列）/)
    assert.match(text, /Metric\tValue/)
    assert.match(text, /其他单元格：A5=备注：仅测试/)
    assert.match(text, /以下按 Excel 表格拆分：/)
  })

  await check('XLSX：无缓存公式回退原文并计数', async () => {
    const dir = freshDir()
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([[1, 2, null]])
    ws['C1'] = { t: 'n', f: 'A1+B1' }
    ws['!ref'] = 'A1:C1'
    XLSX.utils.book_append_sheet(wb, ws, '公式')
    const p = path.join(dir, 'formula.xlsx')
    fs.writeFileSync(p, writeXlsx(wb))
    const text = (await readAttachments([{ path: p }], limits()))[0].text
    assert.match(text, /=A1\+B1（未计算，无缓存结果）/)
    assert.match(text, /1 个公式单元格没有缓存结果/)
  })

  await check('XLSX：字数上限/空工作簿/无 workbook ZIP/单元格上限', async () => {
    const dir = freshDir()
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['字'.repeat(100)]]), 'S')
    const p = path.join(dir, 'long.xlsx')
    fs.writeFileSync(p, writeXlsx(wb))
    const err = await expectRejected(
      readAttachments([{ path: p }], limits({ max_chars: 50 })),
      'FILE_TOO_LONG'
    )
    assert.match(err.message, /50/)

    const emptyWb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(emptyWb, {}, 'Sheet1')
    const emptyPath = path.join(dir, 'empty.xlsx')
    fs.writeFileSync(emptyPath, writeXlsx(emptyWb))
    await expectRejected(readAttachments([{ path: emptyPath }], limits()), 'XLSX_NO_DATA')

    const fakeZip = path.join(dir, 'fake.xlsx')
    fs.writeFileSync(fakeZip, Buffer.from(zipSync({ 'hello.txt': strToU8('not excel') })))
    await expectRejected(readAttachments([{ path: fakeZip }], limits()), 'XLSX_INVALID')

    // 单元格上限（通过 options 覆盖，避免构造 10 万行）
    const wb2 = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(
      wb2,
      XLSX.utils.aoa_to_sheet([
        ['a', 'b', 'c'],
        ['d', 'e', 'f']
      ]),
      'S'
    )
    const buf2 = writeXlsx(wb2)
    try {
      extractExcelIfPresent(buf2, 'huge.xlsx', { maxChars: 20_000, maxCellsPerSheet: 5 })
      throw new Error('应当抛 XLSX_TOO_LARGE')
    } catch (excelErr) {
      assert.ok(excelErr instanceof ExcelExtractError)
      assert.equal(excelErr.code, 'XLSX_TOO_LARGE')
    }
  })

  await check('PDF：文字抽取带页码分隔', async () => {
    const dir = freshDir()
    const p = path.join(dir, 'report.pdf')
    fs.writeFileSync(p, makePdf(['Hello PDF', 'Second page']))
    const text = (await readAttachments([{ path: p }], limits()))[0].text
    assert.ok(text.indexOf('— 第 1 页 —') < text.indexOf('Hello PDF'))
    assert.ok(text.indexOf('Hello PDF') < text.indexOf('— 第 2 页 —'))
    assert.ok(text.indexOf('— 第 2 页 —') < text.indexOf('Second page'))
  })

  await check('PDF：非 PDF 返回 null；假 PDF/无文字层/页范围/页数上限/字数上限', async () => {
    assert.equal(await extractPdfIfPresent(Buffer.from('just text'), 'a.txt', { maxChars: 100 }), null)
    try {
      await extractPdfIfPresent(Buffer.from('not a pdf'), 'fake.pdf', { maxChars: 100 })
      throw new Error('应当抛 PDF_INVALID')
    } catch (err) {
      assert.ok(err instanceof PdfExtractError)
      assert.equal(err.code, 'PDF_INVALID')
    }

    const rangeText = await extractPdfIfPresent(makePdf(['one', 'two', 'three']), 'range.pdf', {
      maxChars: 1000,
      pages: '2-3'
    })
    assert.ok(rangeText !== null)
    assert.doesNotMatch(rangeText, /第 1 页/)
    assert.match(rangeText, /第 2 页/)
    assert.match(rangeText, /two/)
    assert.match(rangeText, /第 3 页/)
    assert.match(rangeText, /three/)

    const bypass = await extractPdfIfPresent(makePdf(['one', 'two']), 'range.pdf', {
      maxChars: 1000,
      pages: '2',
      maxPages: 1
    })
    assert.match(bypass ?? '', /第 2 页/)
    assert.doesNotMatch(bypass ?? '', /第 1 页/)

    const expectPdfCode = async (promise: Promise<unknown>, code: string): Promise<void> => {
      try {
        await promise
        throw new Error(`应当抛 ${code}`)
      } catch (err) {
        assert.ok(err instanceof PdfExtractError)
        assert.equal(err.code, code)
      }
    }
    await expectPdfCode(
      extractPdfIfPresent(makePdf(['one']), 'x.pdf', { maxChars: 100, pages: 'abc' }),
      'PDF_PAGE_RANGE'
    )
    await expectPdfCode(
      extractPdfIfPresent(makePdf(['one', 'two']), 'long.pdf', { maxChars: 1000, maxPages: 1 }),
      'PDF_TOO_MANY_PAGES'
    )
    await expectPdfCode(
      extractPdfIfPresent(makePdf(['Hello PDF']), 'long.pdf', { maxChars: 5 }),
      'FILE_TOO_LONG'
    )
    await expectPdfCode(
      extractPdfIfPresent(makePdf([null]), 'scan.pdf', { maxChars: 100 }),
      'PDF_NO_TEXT'
    )
  })

  await check('PDF：扫描件经 reader 转成 FileRejected(PDF_NO_TEXT)', async () => {
    const dir = freshDir()
    const p = path.join(dir, 'scan.pdf')
    fs.writeFileSync(p, makePdf([null]))
    await expectRejected(readAttachments([{ path: p }], limits()), 'PDF_NO_TEXT')
  })

  await check('extractFiles 契约：路径/页范围校验、成功/失败结构、配置限额', async () => {
    const dir = freshDir()
    assert.equal((await extractFiles([])).code, 'INVALID_PATH')
    assert.equal((await extractFiles([123])).code, 'INVALID_PATH')
    assert.equal((await extractFiles(['x'], 123)).code, 'PDF_PAGE_RANGE')

    const hello = path.join(dir, 'hello.py')
    fs.writeFileSync(hello, 'print(1)\n', 'utf-8')
    const ok = await extractFiles([hello], undefined, { limits: limits() })
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.files, [
      { name: 'hello.py', text: 'print(1)\n', chars: 9, imageUrl: null, mime: null }
    ])

    const missing = await extractFiles([path.join(dir, 'nope.txt')], undefined, {
      limits: limits()
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'NOT_FOUND')
    assert.match(missing.message ?? '', /找不到文件/)

    const a = path.join(dir, 'a.txt')
    const b = path.join(dir, 'b.txt')
    fs.writeFileSync(a, 'a')
    fs.writeFileSync(b, 'b')
    const tooMany = await extractFiles([a, b], undefined, { limits: limits({ max_per_turn: 1 }) })
    assert.equal(tooMany.ok, false)
    assert.equal(tooMany.code, 'TOO_MANY_FILES')

    // 从 config.toml [files] 读限额
    const configPath = path.join(dir, 'config.toml')
    fs.writeFileSync(
      configPath,
      '[files]\nmax_chars = 20000\nmax_bytes = 1048576\nmax_per_turn = 1\nallow_images = true\nmax_image_bytes = 1048576\n',
      'utf-8'
    )
    const fromConfig = await extractFiles([a, b], undefined, { configPath })
    assert.equal(fromConfig.code, 'TOO_MANY_FILES')

    const defaults = DEFAULT_FILE_LIMITS
    assert.equal(defaults.max_per_turn, 3)
  })

  fs.rmSync(tmpRoot, { recursive: true, force: true })
  console.log(`local-server.files 全部通过（${passed} 项）`)
}

void main()
