import type { MessageParam } from '../api/types.js'
import { estimateLocalMessageTokens, isUsableReply } from './contextBudget.js'
import type { AssistantMessage, Message, UserMessage } from './types.js'

/**
 * 摘要压缩：参考 RikkaHub 的 checkpoint 模式。
 * - 原消息原样保留在 Session.messages，摘要作为独立记录存在 IndexedDB
 * - 请求投影时，被 checkpoint 覆盖的区间用一条摘要替代；其余消息照常
 * - 每个会话最多一个「活跃」checkpoint，覆盖「上一个 checkpoint 之后 → 本次边界」
 *   再次压缩时把旧摘要也纳入，生成新的、覆盖更长的摘要（避免多条摘要叠加）
 */

export type CompactionCheckpoint = {
  id: string
  sessionId: string
  /** 覆盖区间最后一条消息的 id（不含） */
  afterMessageId: string | null
  /** 覆盖的消息 id 列表，用于 UI 标注与一致性检查 */
  coveredIds: string[]
  /** Markdown 摘要 */
  summary: string
  model: string
  /** 覆盖区间的估算 token */
  coveredTokens: number
  createdAt: number
  revision: number
}

export type CompactionSettings = {
  /** 自动压缩：当历史估算 token 超过阈值时，在发送前触发 */
  autoCompact: boolean
  /** 触发阈值（估算 token） */
  thresholdTokens: number
  /** 不参与压缩的最近轮数 */
  keepRecentRounds: number
}

export const DEFAULT_COMPACTION: CompactionSettings = {
  autoCompact: true,
  thresholdTokens: 32_000,
  keepRecentRounds: 4,
}

/** 结构化摘要的提示词：要求模型输出可续接的交接文档 */
export const COMPACTION_PROMPT = `You are summarizing a conversation so that it can continue in a later session without the original messages.
Write in the same language the conversation is mostly in. Use Markdown with these sections, each only if there is something to say:

## Goal
What the user is trying to accomplish, in one or two sentences.

## Key facts
Stable facts established: names, dates, numbers, decisions, constraints, preferences the user stated. One bullet per fact.

## Done
Work completed so far, briefly.

## Open threads
Unresolved questions, pending tasks, anything the user said they would come back to.

## Important context
Anything a competent assistant would need to avoid repeating mistakes or contradicting earlier statements.

Rules: be concrete, quote exact values, do not add commentary, do not invent details, keep it under 600 words.`

/** 把消息渲染成压缩用的纯文本转录 */
export const toTranscript = (rounds: [UserMessage, AssistantMessage][]): string => {
  const lines: string[] = []
  for (const [user, reply] of rounds) {
    lines.push(`[user] ${user.content}`)
    if (user.files.length > 0) {
      lines.push(`[user attachments] ${user.files.map((file) => file.name).join(', ')}`)
    }
    const text = reply.blocks
      .filter((block) => block.type === 'text')
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n')
    lines.push(`[assistant] ${text}`)
  }
  return lines.join('\n\n')
}

/** 当前分支上，可被 checkpoint 覆盖的轮次（与请求投影同规则） */
export const getRounds = (history: Message[]): [UserMessage, AssistantMessage][] => {
  const rounds: [UserMessage, AssistantMessage][] = []
  for (let i = 0; i + 1 < history.length; i += 1) {
    const user = history[i]
    const reply = history[i + 1]
    if (user.role === 'user' && isUsableReply(reply)) {
      rounds.push([user, reply])
      i += 1
    }
  }
  return rounds
}

/** 覆盖区间（从旧到新）的估算 token */
export const roundsTokens = (rounds: [UserMessage, AssistantMessage][]): number =>
  rounds.reduce((sum, [user, reply]) => sum + estimateLocalMessageTokens(user) + estimateLocalMessageTokens(reply), 0)

/**
 * 决定本次压缩要覆盖哪些轮：
 * 从「上一个 checkpoint 之后」到「最近 keepRecentRounds 轮之前」。
 * 返回 null 表示没有可压缩的新内容。
 */
export const planCompaction = (
  history: Message[],
  previous: CompactionCheckpoint | undefined,
  settings: CompactionSettings
):
  | {
      rounds: [UserMessage, AssistantMessage][]
      afterMessageId: string | null
      coveredIds: string[]
      /** 继承的旧摘要；新摘要应在此基础上续写，避免第一段内容丢失 */
      inheritedSummary: string | null
      inheritedCoveredIds: string[]
    }
  | null => {
  const rounds = getRounds(history)
  let start = 0
  let inheritedSummary: string | null = null
  let inheritedCoveredIds: string[] = []
  if (previous) {
    // 锚点 = 上一轮 checkpoint 覆盖的最后一条消息；它不在当前分支（切分支/删除）时从头重算
    const anchor = history.findIndex((message) => message.id === previous.afterMessageId)
    if (anchor >= 0) {
      const index = rounds.findIndex(([, reply]) => reply.id === previous.afterMessageId)
      start = index >= 0 ? index + 1 : rounds.length
      inheritedSummary = previous.summary
      // 继承仍然在当前分支上的旧覆盖消息，切掉的分支不继承
      const ids = new Set(history.map((message) => message.id))
      inheritedCoveredIds = previous.coveredIds.filter((id) => ids.has(id))
    }
  }
  const end = Math.max(start, rounds.length - settings.keepRecentRounds)
  if (end <= start) {
    return null
  }
  const slice = rounds.slice(start, end)
  const lastRound = slice.at(-1)
  return {
    rounds: slice,
    afterMessageId: lastRound ? lastRound[1].id : null,
    coveredIds: [...inheritedCoveredIds, ...slice.flatMap(([user, reply]) => [user.id, reply.id])],
    inheritedSummary,
    inheritedCoveredIds,
  }
}

/** 请求投影：返回 (保留的原消息区间, 摘要文本, 覆盖的消息数) */
export const projectHistory = (
  history: Message[],
  checkpoint: CompactionCheckpoint | undefined
): { visible: Message[]; summary: string | null; covered: number } => {
  if (!checkpoint) {
    return { visible: history, summary: null, covered: 0 }
  }
  const covered = new Set(checkpoint.coveredIds)
  const visible = history.filter((message) => !covered.has(message.id))
  return { visible, summary: checkpoint.summary, covered: covered.size }
}

/** 摘要作为一条 user 侧的上下文消息注入（放在历史之前），避免伪造 assistant 历史 */
export const toSummaryMessage = (summary: string): MessageParam => ({
  role: 'user',
  content: [
    {
      type: 'text',
      text: `[Summary of earlier conversation]\n${summary}\n[End of summary. The conversation continues below.]`,
    },
  ],
})

/** 后续需要一条 ack 让对话结构合法（Anthropic 要求 user/assistant 交替） */
export const toSummaryAck = (): MessageParam => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'Understood, I have the summary of our earlier conversation. Let us continue.' }],
})
