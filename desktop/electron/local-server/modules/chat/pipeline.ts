/**
 * 一轮对话的编排（对齐 Python 端 chat_pipeline/pipeline.py）：
 * 事件流、工具调用、文件分析、语音与搜索续写。
 */
import { randomUUID } from 'node:crypto'
import { emitParts, sendNotice, sendToolStep } from './emitter'
import {
  PromptBuilder,
  TEACHING_HINT,
  insertSystemHints,
  isSpeakable,
  storedUserText,
  type MemoryBookLike
} from './prompts'
import {
  contextWindowForModel,
  estimateCost,
  priceForModel,
  type TokenPrice
} from './pricing'
import { StreamRunner, type ToolAccumulatorItem } from './stream'
import {
  FALLBACK_ACK,
  collectToolCalls,
  composeToolAck,
  executeToolCalls,
  forcedToolMissedNotice,
  matchDirectiveSpec,
  selectToolDefs,
  toolsUnsupported,
  type FrontendCall
} from './tool-orchestrator'
import { EmotionTagParser, type Part } from './emotion'
import type { Session } from './session'
import { FileRejected, readAttachments, type FileRef } from '../files/reader'
import {
  buildAttachmentBlock,
  buildAttachmentUserContent,
  estimateMessagesTokens
} from '../files/budget'
import { SentenceSplitter } from '../voice/splitter'
import type { VoiceOut } from '../voice/voice-out'
import {
  LlmError,
  promptTokens,
  type ChatMessage,
  type LLMProvider,
  type ReplySink,
  type TokenUsage,
  type TurnOptions
} from './types'
import { matchForcedTool } from '../tools/directives'
import type { ToolRegistry } from '../tools/registry'
import type { AppConfigData } from '../../shared/config'
import type { MemoryStore } from '../memory/store'
import type { ProfileStore } from '../memory/profile'

export interface ChatPipelineOptions {
  providerFactory: () => LLMProvider
  memories?: MemoryStore | null
  profile?: ProfileStore | null
  petName?: (() => string | null) | null
  tools?: ToolRegistry | null
  memoryBook?: MemoryBookLike | null
  config?: (() => AppConfigData) | null
}

export interface RunTurnOptions {
  session: Session
  userText: string
  voice?: VoiceOut | null
  attachments?: FileRef[] | null
  options?: TurnOptions | null
  clientId?: string | null
  signal?: AbortSignal
}

function isAborted(signal: AbortSignal | undefined, err: unknown): boolean {
  if (signal?.aborted) return true
  const name = (err as { name?: string } | undefined)?.name
  return name === 'AbortError'
}

export class ChatPipeline {
  private readonly providerFactory: () => LLMProvider
  private readonly tools: ToolRegistry | null
  private readonly config: (() => AppConfigData) | null
  private readonly prompts: PromptBuilder

  constructor(options: ChatPipelineOptions) {
    this.providerFactory = options.providerFactory
    this.tools = options.tools ?? null
    this.config = options.config ?? null
    this.prompts = new PromptBuilder({
      memories: options.memories ?? null,
      profile: options.profile ?? null,
      petName: options.petName ?? null,
      memoryBook: options.memoryBook ?? null,
      tools: options.tools ?? null,
      config: options.config ?? null
    })
  }

  async runTurn(sink: ReplySink, input: RunTurnOptions): Promise<void> {
    const {
      session,
      userText,
      voice,
      attachments,
      options,
      clientId,
      signal
    } = input
    const messageId = `m_${randomUUID().replace(/-/g, '')}`
    const replyCreatedAt = Date.now()
    const turnStarted = Date.now()
    let statsCalls = 0
    let statsGenMs = 0
    let statsInput = 0
    let statsOutput = 0
    let statsCache = 0
    let statsCost = 0
    let statsCostKnown = false
    let statsContextUsed = 0
    let statsContextWindow = 0
    let statsModel = ''
    let statsPrice: TokenPrice | null = null
    try {
      if (this.config) {
        const cfg = this.config()
        statsModel = cfg ? cfg.llm.model : ''
      }
      statsPrice = priceForModel(statsModel)
      statsContextWindow = contextWindowForModel(statsModel)
    } catch {
      statsModel = ''
    }

    const accumulateUsage = (usage: TokenUsage | null, elapsedMs: number): void => {
      statsCalls += 1
      statsGenMs += Math.max(0, elapsedMs)
      if (!usage) return
      statsInput += usage.input
      statsOutput += usage.output
      statsCache += usage.cache_read
      if (statsPrice) {
        statsCost += estimateCost(statsPrice, {
          input: usage.input,
          cache_read: usage.cache_read,
          output: usage.output,
          at: new Date()
        })
        statsCostKnown = true
      }
      statsContextUsed = promptTokens(usage) + usage.output
    }

    const buildStats = (): Record<string, unknown> | null => {
      if (statsCalls <= 0) return null
      const result: Record<string, unknown> = {
        calls: statsCalls,
        durationMs: Math.trunc(Date.now() - turnStarted),
        genMs: Math.trunc(statsGenMs),
        input: statsInput,
        output: statsOutput,
        cacheRead: statsCache,
        contextUsed: statsContextUsed
      }
      if (statsContextWindow) result.contextWindow = statsContextWindow
      if (statsCostKnown) result.cost = Math.round(statsCost * 1e6) / 1e6
      return result
    }

    const search = options ? options.search : true
    const teaching = Boolean(options && options.teaching)
    const parser = new EmotionTagParser()
    const cleanParts: string[] = []
    let emotionSeen = false
    let lastEmotion: string | null = null
    let replyStarted = false
    let llmError: LlmError | null = null
    let finishReason = ''
    const toolCallsToEmit: FrontendCall[] = []
    const toolAcc: Record<number, ToolAccumulatorItem> = {}
    let forcedTool: string | null = null
    let forcedToolMissed = false

    let splitter: SentenceSplitter | null = null
    let voiceReply: ReturnType<VoiceOut['openReply']> | null = null
    if (voice && voice.available) {
      splitter = new SentenceSplitter()
      voiceReply = voice.openReply(sink, messageId)
    }
    let sentenceSeq = 0

    const emitSentences = async (sentences: string[]): Promise<void> => {
      if (!voiceReply) return
      for (const text of sentences) {
        if (!voiceReply.enabled) return
        if (!isSpeakable(text)) continue
        await sink.sentence(messageId, sentenceSeq, text)
        voiceReply.push(sentenceSeq, text)
        sentenceSeq += 1
      }
    }

    const onCleanText = async (text: string): Promise<void> => {
      if (splitter) await emitSentences(splitter.feed(text))
    }

    const emitAndTrack = async (parts: Part[]): Promise<string | null> => {
      const emotion = await emitParts(sink, messageId, parts, cleanParts, onCleanText)
      if (emotion !== null) {
        emotionSeen = true
        lastEmotion = emotion
      }
      return emotion
    }

    const fileRefs: FileRef[] = attachments ? [...attachments] : []
    const storedText = fileRefs.length > 0 ? storedUserText(userText, fileRefs) : userText
    let llmMessages: ChatMessage[] | null = null
    let messages: ChatMessage[] | null = null
    let provider: LLMProvider | null = null

    const saveMessage = async (
      role: string,
      content: string,
      opts: {
        emotion?: string | null
        savedClientId?: string
        createdAt?: number
      } = {}
    ): Promise<void> => {
      const dbId = await session.appendMessage(role, content, {
        emotion: opts.emotion ?? null,
        createdAt: opts.createdAt
      })
      if (dbId !== null && sink.messageSaved) {
        await sink.messageSaved(opts.savedClientId ?? '', dbId, role)
      }
    }

    const rejectWith = async (text: string): Promise<void> => {
      await saveMessage('user', storedText, { savedClientId: clientId ?? '' })
      await sink.replyStart(messageId)
      replyStarted = true
      cleanParts.push(text)
      await sink.token(messageId, text)
      emotionSeen = true
      lastEmotion = 'sad'
      await sink.emotion(messageId, 'sad', 1.0)
      await saveMessage('assistant', text, {
        emotion: 'sad',
        savedClientId: messageId,
        createdAt: replyCreatedAt
      })
      await sink.replyEnd(messageId, text)
      await sink.state('idle')
    }

    const directiveSpec =
      this.tools && fileRefs.length === 0
        ? matchDirectiveSpec(this.tools, userText)
        : null

    try {
      await sink.state('thinking')

      if (fileRefs.length > 0) {
        const limits = this.prompts.fileLimits()
        let prepared
        try {
          prepared = await readAttachments(fileRefs, limits)
        } catch (err) {
          if (err instanceof FileRejected) {
            await rejectWith(err.message)
            return
          }
          throw err
        }
        const textFiles = prepared.filter((item) => item.imageUrl === null)
        const imageFiles = prepared.filter((item) => item.imageUrl !== null)
        const block = buildAttachmentBlock(textFiles)
        const imageLabels = imageFiles.map((item, index) => {
          const num = index + 1
          if (item.ref) {
            return (
              `第${num}张 = [${item.ref}]` +
              (item.name !== item.ref ? `（原文件 ${item.name}）` : '')
            )
          }
          return `第${num}张 = ${item.name}`
        })
        const content = buildAttachmentUserContent(userText, block, imageLabels)
        const images = imageFiles
          .map((item) => item.imageUrl)
          .filter((url): url is string => url !== null)
        const memoryBlock = await this.prompts.buildMemoryBlock(userText)
        const history = session.recentMessages().map((item) => ({
          role: item.role,
          content: item.content
        }))
        let candidate = await this.prompts.composeMessages(memoryBlock, history, content, {
          images,
          search
        })
        const budget = this.prompts.contextBudget()
        if (estimateMessagesTokens(candidate) > budget) {
          const withoutHistory = await this.prompts.composeMessages(memoryBlock, [], content, {
            images,
            search
          })
          const required = estimateMessagesTokens(withoutHistory)
          if (required > budget) {
            await rejectWith(
              `这批附件加问题约需 ${required.toLocaleString('en-US')} tokens，` +
                `超过本轮可用上下文预算 ${budget.toLocaleString('en-US')} tokens～` +
                '可以换个小文件/图片，或在设置 → 文件里调高上下文预算。'
            )
            return
          }
          const dropped = session.dropContext()
          if (dropped > 0) {
            await sendNotice(
              sink,
              'context_reset',
              '为了装下这批附件，本轮先不带之前的聊天记录；历史消息还在，随时可以回看。'
            )
          }
          candidate = withoutHistory
        }
        llmMessages = candidate
        console.log(
          `[local-server] 文件分析：${prepared.length} 个附件（图片 ${imageFiles.length} 张）/ ` +
            `文本 ${textFiles.reduce((sum, item) => sum + item.chars, 0)} 字` +
            `（估算 ${estimateMessagesTokens(candidate)} tokens，预算 ${budget}）`
        )
      }

      await saveMessage('user', storedText, { savedClientId: clientId ?? '' })
      await sink.replyStart(messageId)
      replyStarted = true

      if (directiveSpec) {
        const ackText = directiveSpec.ack || FALLBACK_ACK
        cleanParts.push(ackText)
        await sink.token(messageId, ackText)
        await onCleanText(ackText)
        emotionSeen = true
        lastEmotion = 'happy'
        await sink.emotion(messageId, 'happy', 1.0)
        toolCallsToEmit.push([
          `dir_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
          directiveSpec.name,
          {}
        ])
      } else {
        messages =
          llmMessages ??
          (await this.prompts.buildMessages(session, { userText, search }))
        const useTools = this.tools !== null && !toolsUnsupported()
        if (useTools && this.tools) {
          const candidateName = matchForcedTool(userText)
          if (candidateName && this.tools.get(candidateName) !== null) {
            forcedTool = candidateName
          }
        }
        const requestOpts: Record<string, unknown> = {}
        if (signal) requestOpts.signal = signal
        if (useTools && this.tools) {
          const toolDefs = selectToolDefs(this.tools, { search })
          if (toolDefs.length > 0) requestOpts.tools = toolDefs
          if (forcedTool !== null) {
            requestOpts.tool_choice = {
              type: 'function',
              function: { name: forcedTool }
            }
            console.log(`[local-server] 意图明确，强制调用工具：${forcedTool}`)
          }
        }
        const extraSystem: string[] = []
        if (teaching) extraSystem.push(TEACHING_HINT)
        messages = insertSystemHints(messages, extraSystem)

        provider = this.providerFactory()
        const runner = new StreamRunner({
          provider,
          parser,
          cleanParts,
          toolAcc,
          emit: emitAndTrack,
          reasoning: (text) => sink.reasoning(messageId, text)
        })
        const callStarted = Date.now()
        llmError = await runner.consumeWithFallback(messages, requestOpts, { useTools })
        finishReason = runner.finishReason
        accumulateUsage(runner.usage, Date.now() - callStarted)
        if (llmError !== null) {
          console.warn(`[local-server] LLM 请求失败（${llmError.code}）：${llmError.message}`)
        }
      }

      await emitAndTrack(parser.flush())

      toolCallsToEmit.push(...collectToolCalls(toolAcc))
      forcedToolMissed =
        forcedTool !== null &&
        !toolCallsToEmit.some(([, name]) => name === forcedTool)
      if (forcedToolMissed) {
        console.warn(`[local-server] 已强制 tool_choice=${forcedTool}，但模型仍未返回该工具调用`)
      }
      const onToolStep = async (step: Record<string, unknown>): Promise<void> => {
        await sendToolStep(sink, messageId, step)
      }
      const { frontendCalls, backendResults } = await executeToolCalls(
        this.tools,
        toolCallsToEmit,
        userText,
        { onStep: onToolStep }
      )
      if ((frontendCalls.length > 0 || backendResults.length > 0) && cleanParts.length === 0) {
        const ackText = composeToolAck(this.tools, frontendCalls, backendResults)
        cleanParts.push(ackText)
        await sink.token(messageId, ackText)
        await onCleanText(ackText)
      }

      const sourceItems: Array<Record<string, unknown>> = []
      for (const [, result] of backendResults) {
        if (!Array.isArray(result.sources)) continue
        for (const item of result.sources) {
          if (
            item &&
            typeof item === 'object' &&
            !Array.isArray(item) &&
            (item as Record<string, unknown>).url
          ) {
            sourceItems.push(item as Record<string, unknown>)
          }
        }
      }
      if (sourceItems.length > 0 && sink.sources) {
        const deduped: Array<Record<string, unknown>> = []
        const seen = new Set<string>()
        for (const item of sourceItems) {
          const urlText = String(item.url ?? '').trim()
          if (!urlText || seen.has(urlText)) continue
          seen.add(urlText)
          deduped.push(item)
        }
        try {
          await sink.sources(messageId, deduped)
        } catch {
          /* 来源信息发送失败忽略 */
        }
      }

      // ---- 联网搜索/抓取：工具结果回喂模型，再生成一轮最终回答 ----
      const feedbackItems = backendResults.filter(
        ([, result]) => typeof result.model_content === 'string' && result.model_content !== ''
      )
      if (feedbackItems.length > 0 && messages !== null && llmError === null) {
        const assistantCalls: Array<Record<string, unknown>> = []
        const toolMessages: ChatMessage[] = []
        for (const [toolName, result] of feedbackItems) {
          const callId = String(
            result._tool_call_id || `call_${randomUUID().replace(/-/g, '').slice(0, 8)}`
          )
          const callArgs =
            result._tool_args && typeof result._tool_args === 'object' ? result._tool_args : {}
          assistantCalls.push({
            id: callId,
            type: 'function',
            function: { name: toolName, arguments: JSON.stringify(callArgs) }
          })
          toolMessages.push({
            role: 'tool',
            content: String(result.model_content),
            tool_call_id: callId
          })
        }
        const followUp: ChatMessage[] = [
          ...messages,
          { role: 'assistant', content: cleanParts.join(''), tool_calls: assistantCalls },
          ...toolMessages
        ]
        console.log(
          `[local-server] 联网搜索/抓取结果回传：${feedbackItems.length} 个工具调用，开始第二轮生成`
        )
        const followProvider = provider ?? this.providerFactory()
        const followOpts: Record<string, unknown> = signal ? { signal } : {}
        const followStarted = Date.now()
        let followUsage: TokenUsage | null = null
        try {
          for await (const chunk of followProvider.streamChat(followUp, followOpts)) {
            if (chunk.finish_reason) finishReason = chunk.finish_reason
            if (chunk.usage) followUsage = chunk.usage
            if (chunk.reasoning) await sink.reasoning(messageId, chunk.reasoning)
            if (!chunk.text) continue
            await emitAndTrack(parser.feed(chunk.text))
          }
        } catch (err) {
          if (err instanceof LlmError) {
            llmError = err
            console.warn(`[local-server] 搜索结果续写失败（${err.code}）：${err.message}`)
          } else {
            throw err
          }
        } finally {
          accumulateUsage(followUsage, Date.now() - followStarted)
        }
      }

      if (!emotionSeen) {
        lastEmotion = 'neutral'
        await sink.emotion(messageId, 'neutral', 1.0)
      }

      if (splitter) {
        await emitSentences(splitter.flush())
        if (voiceReply && sentenceSeq > 0) voiceReply.markFinal(sentenceSeq - 1)
      }
      if (voiceReply) await voiceReply.finish()

      const fullText = cleanParts.join('')
      if (fullText) {
        await saveMessage('assistant', fullText, {
          emotion: lastEmotion,
          savedClientId: messageId,
          createdAt: replyCreatedAt
        })
      }
      await sink.replyEnd(messageId, fullText, { stats: buildStats() })
      if (sink.toolCall) {
        for (const [toolId, toolName, toolArgs] of frontendCalls) {
          await sink.toolCall(toolId, toolName, toolArgs)
        }
      }
      for (const [toolName, result] of backendResults) {
        await sendNotice(
          sink,
          String(result.code || `${toolName}_result`),
          String(result.message || '已经办好啦～'),
          result.ok ? 'info' : 'warn'
        )
      }
      if (llmError === null && finishReason === 'length') {
        if (fullText) {
          await sendNotice(
            sink,
            'reply_truncated',
            '这次回复达到输出长度上限，后面的内容被截断了～可以让我接着说。',
            'warn'
          )
        } else {
          await sendNotice(
            sink,
            'reply_empty_truncated',
            '这次思考太久，输出长度都花在思考上了，没来得及写正文～可以再问一次，或把问题说得更具体些。',
            'warn'
          )
        }
      }
      if (forcedToolMissed && llmError === null) {
        const [missedCode, missedText] = forcedToolMissedNotice(forcedTool)
        await sendNotice(sink, missedCode, missedText, 'warn')
      }
      if (llmError !== null) {
        await sink.error(String(llmError.code), llmError.message)
      }
      await sink.state('idle')
    } catch (err) {
      if (!isAborted(signal, err)) throw err
      if (voiceReply) await voiceReply.cancel()
      if (replyStarted) {
        const partial = cleanParts.join('')
        if (partial) {
          await saveMessage('assistant', partial, {
            emotion: lastEmotion,
            savedClientId: messageId,
            createdAt: replyCreatedAt
          })
        }
        try {
          await sink.replyEnd(messageId, partial, {
            interrupted: true,
            stats: buildStats()
          })
          await sink.state('idle')
        } catch {
          /* 连接可能已断开，收尾失败不影响取消语义 */
        }
      }
    } finally {
      console.debug(`[local-server] 对话结束 session=${session.id} message_id=${messageId}`)
    }
  }
}
