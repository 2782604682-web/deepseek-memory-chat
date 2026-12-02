import type { MessageParam } from '../api/types.js'
import { getContextRounds, toRequestMessages } from './reply.js'
import type { AssistantMessage, Message, UserMessage } from './types.js'
import { applyBudget, estimateLocalMessageTokens, estimateMessagesTokens, type BudgetResult } from './contextBudget.js'
import { getLatestCheckpoint } from './compactionStore.js'
import { listMemoryFiles, useMemory } from './memoryStore.js'
import { renderMemoryBlock, selectMemory, type MemoryInjection } from './memory.js'
import { renderWorldBlock, scanWorldEntries, type WorldHit } from './worldBook.js'
import { useWorld } from './worldStore.js'
import { useSettings } from '../settings.js'

/**
 * 上下文管道：每次发送前，把「当前分支 → 压缩投影 → 预算裁剪 → 记忆/世界书注入」串起来。
 * 输出最终发给 API 的 system / messages，以及一份元信息供 UI 透明展示（所见即所发）。
 */

export type BaseSystemPrompt = string

export const DEFAULT_SYSTEM_PROMPT: BaseSystemPrompt = '该助手为DeepSeek，由深度求索公司创造。'

/** Agent 模式追加到 system 的工具使用说明 */
export const AGENT_SYSTEM_SUFFIX = `

You can call client-side tools when they help. Rules:
- Use tools only when they clearly improve the answer; do not call tools for simple chat.
- Call memory_* tools when the user shares a durable fact, preference, or asks you to remember / forget something. Never store secrets, passwords or API keys.
- Call get_current_time for anything time-sensitive, calculate for arithmetic, fetch_url to read a specific link, search_conversation to recover an exact earlier detail.
- After a tool returns, continue the task using its result. If a tool fails, say so briefly and proceed without it.`

export type PipelineTrace = {
  /** 当前分支上可见的消息数 */
  visibleMessages: number
  /** 进入请求的历史轮数 */
  sentRounds: number
  /** 被压缩覆盖的消息数 */
  compactedMessages: number
  /** 被预算省略的轮数 */
  omittedRounds: number
  /** 被预算省略部分的估算 token */
  omittedTokens: number
  /** 历史估算 token（进入请求的部分） */
  historyTokens: number
  /** 本轮注入的记忆 */
  memory: MemoryInjection[]
  /** 本轮注入的世界书条目 */
  world: WorldHit[]
  /** 记忆/世界书因预算被截断的数量 */
  truncated: number
  /** system 与本轮提问的估算 token */
  overheadTokens: number
}

export type PipelineOutput = {
  system: string
  messages: MessageParam[]
  trace: PipelineTrace
}

/** 把最近几条消息拼成扫描文本（供记忆关键词与世界书使用） */
const recentText = (history: Message[], depth: number, question: UserMessage): string[] => {
  const out: string[] = [question.content]
  for (const message of [...history].reverse().slice(0, Math.max(0, depth - 1))) {
    if (message.role === 'user') {
      out.push(message.content)
    } else {
      out.push(
        message.blocks
          .filter((block) => block.type === 'text')
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('')
      )
    }
  }
  return out
}

export const buildContext = async (options: {
  history: Message[]
  question: UserMessage
  prefix?: AssistantMessage
  thinking?: boolean
  latestReminder?: string
  sessionId: string
  systemPrompt?: string
}): Promise<PipelineOutput> => {
  const { history, question, prefix, thinking, latestReminder, sessionId } = options
  const settings = useSettings.getState()
  const trace: PipelineTrace = {
    visibleMessages: history.length,
    sentRounds: 0,
    compactedMessages: 0,
    omittedRounds: 0,
    omittedTokens: 0,
    historyTokens: 0,
    memory: [],
    world: [],
    truncated: 0,
    overheadTokens: 0,
  }

  // 1. 压缩投影：被 checkpoint 覆盖的消息从历史里拿掉，换成一条摘要
  let effectiveHistory = history
  let summaryPrefix: MessageParam[] = []
  if (settings.autoCompact) {
    const checkpoint = await getLatestCheckpoint(sessionId)
    if (checkpoint) {
      const covered = new Set(checkpoint.coveredIds)
      // 锚点不在当前分支上（切分支了）→ 该 checkpoint 对当前路径无效。
      // afterMessageId 为 null 表示「继承来的摘要」：没有覆盖任何原文，直接用在新会话开头。
      const anchorOnPath =
        checkpoint.afterMessageId === null ||
        history.some((message) => message.id === checkpoint.afterMessageId)
      if (anchorOnPath) {
        effectiveHistory = history.filter((message) => !covered.has(message.id))
        trace.compactedMessages = history.length - effectiveHistory.length
        summaryPrefix = [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `[Summary of earlier conversation]\n${checkpoint.summary}\n[End of summary. The conversation continues below.]`,
              },
            ],
          },
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'Understood, I have the summary of our earlier conversation. Let us continue.' }],
          },
        ]
      }
    }
  }

  // 2. 预算裁剪：按 user/assistant 成对的轮次从旧到新丢弃
  const rounds = getContextRounds(effectiveHistory)
  const budget: BudgetResult<[UserMessage, AssistantMessage]> = applyBudget(
    rounds,
    ([user, reply]) => estimateLocalMessageTokens(user) + estimateLocalMessageTokens(reply),
    {
      enabled: settings.contextBudgetEnabled,
      maxHistoryTokens: Math.max(1_000, settings.maxHistoryTokens - (summaryPrefix.length ? estimateMessagesTokens(summaryPrefix) : 0)),
      keepRecentRounds: settings.keepRecentRounds,
    }
  )
  trace.omittedRounds = budget.omitted
  trace.omittedTokens = budget.omittedTokens
  trace.sentRounds = budget.kept.length
  trace.historyTokens = budget.tokens

  // 3. 重建 history：只保留被保留轮次里的消息（保持原顺序，与 getVisibleMessages 一致）
  const keptIds = new Set(budget.kept.flatMap(([user, reply]) => [user.id, reply.id]))
  const budgetedHistory = effectiveHistory.filter((message) => keptIds.has(message.id))

  // 4. 转成请求格式
  const messages = toRequestMessages(budgetedHistory, question, prefix, thinking, latestReminder)

  // 5. 记忆 + 世界书注入到 system
  const scan = recentText(history, 6, question)
  let memoryBlock = ''
  if (settings.memoryEnabled) {
    await listMemoryFiles()
    const { injections, truncated } = selectMemory(useMemory.getState().files, {
      scanText: scan.join('\n'),
      sessionId,
      budgetTokens: settings.memoryBudget,
      maxKeywordHits: settings.memoryMaxKeywordHits,
    })
    trace.memory = injections
    trace.truncated += truncated
    memoryBlock = renderMemoryBlock(injections, useMemory.getState().files)
  }
  if (settings.worldEnabled) {
    const hits = scanWorldEntries(useWorld.getState().entries, scan)
    trace.world = hits
    trace.truncated += renderWorldBlock(hits, Math.max(1_000, Math.floor(settings.memoryBudget / 2))).truncated
  }

  const base = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT
  const agentSuffix = settings.agentEnabled ? AGENT_SYSTEM_SUFFIX : ''
  const before = trace.world.filter((hit) => hit.entry.position === 'before')
  const after = trace.world.filter((hit) => hit.entry.position !== 'before')
  const half = Math.max(1_000, Math.floor(settings.memoryBudget / 2))
  const worldBefore = before.length ? renderWorldBlock(before, half).text : ''
  const worldAfter = after.length ? renderWorldBlock(after, half).text : ''
  const system = [base, agentSuffix, worldBefore, memoryBlock, worldAfter].filter(Boolean).join('\n\n')

  trace.overheadTokens = estimateMessagesTokens([{ role: 'latest_reminder', content: latestReminder ?? '' }, ...summaryPrefix]) + Math.ceil(system.length / 3)
  return { system, messages: [...summaryPrefix, ...messages], trace }
}
