/**
 * 模型请求失败检测（2026-10-26）。
 *
 * pi-agent 遇到 API/鉴权失败时不抛异常，而是把 assistant 消息标记为
 * `stopReason: 'error'` 并带上 `errorMessage` 正常返回。主进程若不检查，
 * 任务会被误标成「已完成」，界面上完全看不出失败（DeepSeek 401 即此情况）。
 */

interface ModelMessage {
  role?: string
  stopReason?: string
  errorMessage?: string
}

/** 只看最后一条 assistant：返回失败原因；成功或无 assistant 消息返回 null。 */
export function lastAssistantFailure(messages: readonly unknown[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as ModelMessage | null
    if (message?.role !== 'assistant') continue
    if (message.stopReason !== 'error') return null
    const text = (message.errorMessage ?? '').trim()
    return text || '模型请求失败（未返回原因）'
  }
  return null
}

/**
 * 可重试判定（2026-12-29）：只有临时性故障才整轮重发——
 * 超时/网络/流中断/429/5xx 重试；鉴权、请求非法、上下文超长、取消直接失败。
 */
const NON_RETRYABLE_FAILURE_RE =
  /\b(400|401|403|404|422)\b|unauthori[sz]ed|forbidden|invalid[_ ]?api|api[_ ]?key|authentication|permission denied|content[_ ]?policy|safety|invalid[_ ]?request|context[_ ]?(length|window)|maximum context|too many tokens|abort/i
const RETRYABLE_FAILURE_RE =
  /timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|UND_ERR|fetch failed|network|stream (disconnected|closed|terminated)|connection (error|reset|closed|lost)|other side closed|server[_ ]?error|internal server|bad gateway|service unavailable|gateway timeout|overloaded|rate limit|too many requests|\b(408|409|429|500|502|503|504)\b/i

export function isRetryableModelFailure(message: string): boolean {
  const text = (message ?? '').trim()
  if (!text) return false
  if (NON_RETRYABLE_FAILURE_RE.test(text)) return false
  return RETRYABLE_FAILURE_RE.test(text)
}

/**
 * 移除末尾的失败 assistant 消息（stopReason=error）：agent.continue() 要求最后一条
 * 不是 assistant，pop 后从原历史重发，前缀不变、缓存继续命中。
 */
export function dropLastFailureMessage(messages: unknown[]): boolean {
  const last = messages[messages.length - 1] as ModelMessage | null
  if (last?.role !== 'assistant' || last.stopReason !== 'error') return false
  messages.pop()
  return true
}
