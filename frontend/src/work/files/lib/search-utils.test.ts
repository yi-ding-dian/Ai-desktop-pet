/**
 * 文件标签搜索辅助离线自测（node 直接运行，不需要 Electron）：
 *   npm run test:work-files
 *
 * 覆盖：行数输入清洗（全角/>=/<=/非法字符/位数上限）、条件解析（≥ / > / < / 拒绝 0 与空）、
 * 条件与行数文案、模式标签与占位符。
 */
import assert from 'node:assert/strict'
import {
  SEARCH_MODES,
  formatLineCount,
  lineConditionText,
  parseLineCondition,
  sanitizeLineQuery,
  searchModeLabel,
  searchModePlaceholder
} from './search-utils'

function check(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`ok - ${name}`)
  } catch (err) {
    console.error(`FAIL - ${name}`)
    throw err
  }
}

function main(): void {
  check('sanitizeLineQuery：只留开头的 >/< 与数字，全角归一，>= / <= 语义归一', () => {
    assert.equal(sanitizeLineQuery('１０００'), '1000')
    assert.equal(sanitizeLineQuery('>=100'), '100')
    assert.equal(sanitizeLineQuery('<=50'), '<50')
    assert.equal(sanitizeLineQuery('> 12abc'), '>12')
    assert.equal(sanitizeLineQuery('＞＝3'), '>3')
    assert.equal(sanitizeLineQuery('abc'), '')
    assert.equal(sanitizeLineQuery('<' + '9'.repeat(20)), '<999999999')
  })

  check('parseLineCondition：无符号 = ≥、> = gt、< = lt；0/空/非法返回 null', () => {
    assert.deepEqual(parseLineCondition('1000'), { operator: 'gte', value: 1000 })
    assert.deepEqual(parseLineCondition('>10'), { operator: 'gt', value: 10 })
    assert.deepEqual(parseLineCondition('<5'), { operator: 'lt', value: 5 })
    assert.equal(parseLineCondition(''), null)
    assert.equal(parseLineCondition('0'), null)
    assert.equal(parseLineCondition('>'), null)
    assert.equal(parseLineCondition('<>5'), null)
    assert.equal(parseLineCondition('abc'), null)
  })

  check('条件与行数文案', () => {
    assert.equal(lineConditionText({ operator: 'gte', value: 1000 }), '≥ 1,000 行')
    assert.equal(lineConditionText({ operator: 'gt', value: 1000 }), '> 1,000 行')
    assert.equal(lineConditionText({ operator: 'lt', value: 100 }), '< 100 行')
    assert.equal(formatLineCount(1234), '1,234 行')
  })

  check('搜索模式标签与占位符', () => {
    assert.deepEqual(
      SEARCH_MODES.map((item) => item.key),
      ['file', 'content', 'line']
    )
    assert.equal(searchModeLabel('file'), '文件')
    assert.equal(searchModeLabel('content'), '内容')
    assert.equal(searchModeLabel('line'), '行数')
    assert.equal(searchModePlaceholder('file'), '搜索文件…')
    assert.equal(searchModePlaceholder('content'), '搜索内容…')
    assert.equal(searchModePlaceholder('line'), '输入行数，如 1000')
  })

  console.log('search-utils.test 全部通过')
}

main()
