/**
 * 模型失败检测离线自测（npm run test:agent-model-failure）。
 */
import {
  dropLastFailureMessage,
  isRetryableModelFailure,
  lastAssistantFailure
} from './model-failure'

let pass = 0
const failures: string[] = []
function check(name: string, ok: boolean): void {
  if (ok) pass += 1
  else failures.push(name)
}

// 最后一条 assistant 标记 error：返回错误文案
check(
  '识别 stopReason=error',
  lastAssistantFailure([
    { role: 'user', content: '你好' },
    { role: 'assistant', stopReason: 'error', errorMessage: '401: Authentication Fails' }
  ]) === '401: Authentication Fails'
)

// 正常结束：不算失败
check(
  'stop=stop 不算失败',
  lastAssistantFailure([
    { role: 'user', content: '你好' },
    { role: 'assistant', stopReason: 'stop' }
  ]) === null
)

// error 但没有原因：给兜底文案
check(
  'error 无原因时给兜底文案',
  lastAssistantFailure([{ role: 'assistant', stopReason: 'error' }]) !== null
)

// 历史轮次失败、最后一轮成功：不能误报
check(
  '只看最后一条 assistant',
  lastAssistantFailure([
    { role: 'assistant', stopReason: 'error', errorMessage: '401: 旧的失败' },
    { role: 'user', content: '重试' },
    { role: 'assistant', stopReason: 'stop' }
  ]) === null
)

// 末尾只有 user（请求未返回）：不算失败
check(
  '末尾无 assistant 不算失败',
  lastAssistantFailure([{ role: 'user', content: '你好' }]) === null
)
check('空消息不算失败', lastAssistantFailure([]) === null)

// 可重试判定：超时/连接/流中断/429/5xx 重试；鉴权/请求非法/取消不重试
check(
  'headersTimeout 超时可重试',
  isRetryableModelFailure(
    'Request timed out. Node.js fetch timed out waiting for response headers; configure a matching undici fetch and fetchOptions.dispatcher with an Agent whose headersTimeout is at least the SDK timeout.'
  )
)
check('连接错误可重试', isRetryableModelFailure('Connection error.'))
check('429 可重试', isRetryableModelFailure('429 Too Many Requests'))
check('503 可重试', isRetryableModelFailure('503 Service Unavailable'))
check('流中断可重试', isRetryableModelFailure('stream disconnected before completion'))
check('401 不重试', !isRetryableModelFailure('401 Unauthorized'))
check('API key 错误不重试', !isRetryableModelFailure('Incorrect API key provided'))
check('400 不重试', !isRetryableModelFailure('400 Bad Request: invalid model'))
check('上下文超长不重试', !isRetryableModelFailure('maximum context length exceeded'))
check('用户取消不重试', !isRetryableModelFailure('Request aborted'))

// 去掉末尾失败 assistant 消息（让 continue() 从原历史重发）
const failedMessages: unknown[] = [
  { role: 'user', content: '你好' },
  { role: 'assistant', stopReason: 'error', errorMessage: 'timeout' }
]
check('dropLastFailureMessage 移除末尾失败 assistant', dropLastFailureMessage(failedMessages) && failedMessages.length === 1)
check('末尾不是失败 assistant 时不动', !dropLastFailureMessage([{ role: 'user', content: '你好' }]))
check(
  '成功 assistant 不误删',
  !dropLastFailureMessage([
    { role: 'user', content: '你好' },
    { role: 'assistant', stopReason: 'stop' }
  ])
)

console.log(`\n=== agent model-failure 离线测试：${pass} 通过 / ${failures.length} 失败 ===`)
if (failures.length > 0) {
  failures.forEach((failure) => console.error(`  ✗ ${failure}`))
  process.exit(1)
}
