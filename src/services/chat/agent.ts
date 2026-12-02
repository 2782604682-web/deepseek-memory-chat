import { ApiError, streamMessage } from '../api/client.js'
import type { AssistantBlockParam, ClientToolResultBlock, CreateMessageRequest, MessageStreamEvent } from '../api/types.js'
import type { AssistantMessage } from './types.js'
import { applyEvent, settleReply } from './reply.js'
import { getTool, toAnthropicTools, type ToolContext } from './tools.js'
import { useSettings } from '../settings.js'

/**
 * Agent 运行器：客户端 tool_use 循环。
 * 每一轮：发请求 → 把事件合并进 reply → 若 stop_reason=tool_use，执行所有工具，
 * 把 tool_result 追加到 messages，再发下一轮；直到 end_turn/max_tokens/refusal 或达到步数上限。
 * UI 通过 onReply 回调拿到实时 reply（含 tool_use 块与 tools 往返）。
 */

export type AgentRunOptions = {
  apiKey: string
  /** 基础请求（system / model / thinking / 服务端工具等） */
  request: Omit<CreateMessageRequest, 'messages' | 'tools'>
  /** 服务端工具（搜索 / 读链接） */
  serverTools: CreateMessageRequest['tools']
  messages: CreateMessageRequest['messages']
  signal: AbortSignal
  initial: AssistantMessage
  toolContext: ToolContext
  onReply: (reply: AssistantMessage) => void
  /** 每轮开始时回调（用于 UI 显示"第 N 步"） */
  onStep?: (step: number) => void
  /** 每个流式事件的旁路钩子（store 层用它处理标题等与回复内容无关的副作用） */
  onEvent?: (event: MessageStreamEvent) => void
  /** 不声明客户端工具时为 false：只跑一轮，不做工具循环（官方 demo 原行为） */
  clientTools: boolean
}

export type AgentRunResult = { reply: AssistantMessage; error?: AssistantMessage['error'] }

const TOOL_RESULT_LIMIT = 24_000

export const runAgent = async (options: AgentRunOptions): Promise<AgentRunResult> => {
  const { apiKey, request, serverTools, signal, initial, toolContext, onReply, onStep, onEvent, clientTools } = options
  const settings = useSettings.getState()
  const enabledTools = clientTools ? toAnthropicTools(settings.agentTools.length ? settings.agentTools : undefined) : []
  const maxSteps = enabledTools.length > 0 ? Math.max(1, settings.agentMaxSteps) : 1
  const messages: CreateMessageRequest['messages'] = [...options.messages]
  let reply = initial
  let step = 0

  const emit = (next: AssistantMessage) => {
    reply = next
    onReply(next)
  }

  try {
    for (;;) {
      step += 1
      if (step > maxSteps) {
        return {
          reply: settleReply(reply, 'done', Date.now()),
          error: {
            kind: 'protocol',
            message: `Reached the maximum of ${maxSteps} tool steps. Ask the user how to continue.`,
          },
        }
      }
      onStep?.(step)
      const blockIndexes = new Map<number, number>()
      // reply.blocks 跨轮累积，记下本轮起点，之后只处理本轮新增的块
      const roundStart = reply.blocks.length
      const events = streamMessage(
        apiKey,
        {
          ...request,
          messages,
          // 不显式传 tool_choice：默认即 auto，避免服务端不认该字段时整轮请求失败
          tools: [...serverTools, ...enabledTools],
        },
        signal
      )
      for await (const event of events) {
        onEvent?.(event)
        emit(applyEvent(reply, event, Date.now(), blockIndexes))
      }
      emit(settleReply(reply, 'done', Date.now()))

      const roundBlocks = reply.blocks.slice(roundStart)
      if (reply.stopReason !== 'tool_use' || !clientTools) {
        return { reply }
      }
      // 只执行本轮的调用：上一轮的 tool_use 已经带过结果，重复执行会导致 id 重复
      const calls = roundBlocks.filter((block) => block.type === 'tool_use')
      if (calls.length === 0) {
        return { reply }
      }
      const results: ClientToolResultBlock[] = []
      for (const call of calls) {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
        }
        const startedAt = Date.now()
        let result: ClientToolResultBlock
        try {
          const tool = getTool(call.name)
          if (!tool) {
            throw new Error(`Unknown tool: ${call.name}`)
          }
          const output = await tool.execute(call.input, toolContext)
          result = { type: 'tool_result', tool_use_id: call.id, content: output.slice(0, TOOL_RESULT_LIMIT), is_error: false }
        } catch (error) {
          if (signal.aborted) {
            throw error
          }
          result = {
            type: 'tool_result',
            tool_use_id: call.id,
            content: `error: ${error instanceof Error ? error.message : String(error)}`,
            is_error: true,
          }
        }
        const round = { call: { type: 'tool_use' as const, id: call.id, name: call.name, input: call.input }, result, startedAt, endedAt: Date.now() }
        emit({ ...reply, tools: [...(reply.tools ?? []), round], status: 'streaming' })
        results.push(result)
      }
      // 下一轮：assistant(tool_use…) → user(tool_result…)
      const assistantBlocks: AssistantBlockParam[] = []
      for (const block of roundBlocks) {
        if (block.type === 'text') {
          if (block.text) {
            assistantBlocks.push({ type: 'text', text: block.text })
          }
        } else if (block.type === 'thinking' && reply.thinking) {
          assistantBlocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' })
        } else if (block.type === 'tool_use') {
          assistantBlocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input })
        }
      }
      messages.push({ role: 'assistant', content: assistantBlocks }, { role: 'user', content: results })
    }
  } catch (error) {
    if (signal.aborted) {
      return { reply: settleReply(reply, 'stopped', Date.now()) }
    }
    if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
      return { reply: settleReply(reply, 'done', Date.now()) }
    }
    if (error instanceof ApiError) {
      return {
        reply: settleReply(reply, 'error', Date.now(), {
          kind: error.kind,
          message: error.message,
          status: error.status,
          localMessage: error.localMessage,
        }),
      }
    }
    return {
      reply: settleReply(reply, 'error', Date.now(), {
        kind: 'protocol',
        message: error instanceof Error ? error.message : String(error),
      }),
    }
  }
}
