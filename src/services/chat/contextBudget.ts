import type { MessageParam } from '../api/types.js'
import type { AssistantMessage, Message } from './types.js'

/**
 * 上下文预算：估算 token、按预算裁剪历史。
 * 官方 demo 没有任何预算控制，当前分支的全部合法轮次都会进入请求；
 * 这里用「字符启发式 + 服务端 usage 校准」做轻量估算，不引入 tokenizer 依赖。
 */

/** 中文约 1 字 ≈ 1 token，英文约 4 字符 ≈ 1 token；这里取加权混合值 */
export const estimateText = (text: string): number => {
  if (!text) {
    return 0
  }
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(char)) {
      cjk += 1
    } else if (/\s/.test(char)) {
      other += 0.25
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk * 1.0 + other * 0.28)
}

/** 单条请求消息的估算 token */
export const estimateMessageTokens = (message: MessageParam): number => {
  if (message.role === 'latest_reminder') {
    return estimateText(message.content) + 4
  }
  if (typeof message.content === 'string') {
    return estimateText(message.content) + 8
  }
  let total = 8
  for (const block of message.content) {
    total += block.type === 'text' ? estimateText(block.text) + 4 : 400
  }
  return total
}

export const estimateMessagesTokens = (messages: MessageParam[]): number => {
  let total = 0
  for (const message of messages) {
    total += estimateMessageTokens(message)
  }
  return total
}

/**
 * 本地消息的估算 token，用于压缩前评估覆盖区间。
 * 消息是不可变对象，按对象身份缓存结果：历史很长时避免每次发送都重扫上百万字符。
 */
const localTokenCache = new WeakMap<Message, number>()

export const estimateLocalMessageTokens = (message: Message): number => {
  const cached = localTokenCache.get(message)
  if (cached !== undefined) {
    return cached
  }
  const total = computeLocalMessageTokens(message)
  localTokenCache.set(message, total)
  return total
}

const computeLocalMessageTokens = (message: Message): number => {
  if (message.role === 'user') {
    return estimateText(message.content) + message.files.length * 400 + 8
  }
  let total = 8
  for (const block of message.blocks) {
    if (block.type === 'text' || block.type === 'thinking') {
      total += estimateText(block.type === 'text' ? block.text : block.thinking)
    }
  }
  return total
}

export type ContextBudgetSettings = {
  /** 是否启用上下文预算（关闭 = 官方 demo 原行为：全部重发） */
  enabled: boolean
  /** 历史消息的最大 token 预算（不含 system 与本轮提问） */
  maxHistoryTokens: number
  /** 无论预算多小都保留的最近轮数 */
  keepRecentRounds: number
}

export const DEFAULT_BUDGET: ContextBudgetSettings = {
  enabled: true,
  maxHistoryTokens: 48_000,
  keepRecentRounds: 2,
}

export type BudgetResult<T> = {
  /** 实际进入请求的历史轮次，按时间顺序 */
  kept: T[]
  /** 因预算被省略的更早轮次数 */
  omitted: number
  /** 被省略部分原本的估算 token */
  omittedTokens: number
  /** 保留部分的估算 token */
  tokens: number
}

/**
 * 从最新往旧累计，装得下的轮次才保留；至少保留 keepRecentRounds 轮。
 * 泛型是为了同时服务「请求格式」与「本地消息」两种轮次。
 */
export const applyBudget = <T>(
  pairs: T[],
  costOf: (pair: T) => number,
  settings: ContextBudgetSettings
): BudgetResult<T> => {
  if (!settings.enabled) {
    const tokens = pairs.reduce((sum, pair) => sum + costOf(pair), 0)
    return { kept: [...pairs], omitted: 0, omittedTokens: 0, tokens }
  }
  const kept: T[] = []
  let used = 0
  let omittedTokens = 0
  let omitted = 0
  for (let i = pairs.length - 1; i >= 0; i -= 1) {
    const cost = costOf(pairs[i])
    const mustKeep = kept.length < settings.keepRecentRounds
    if (!mustKeep && used + cost > settings.maxHistoryTokens) {
      omitted += 1
      omittedTokens += cost
      continue
    }
    kept.unshift(pairs[i])
    used += cost
  }
  return { kept, omitted, omittedTokens, tokens: used }
}

/** 与 reply.ts 的 isUsableReply 一致：已结束、有正文、非拒绝、非模板 */
export const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((b) => b.type === 'text' && b.isTemplate) &&
  message.blocks.some((b) => b.type === 'text' && b.text !== '')

export type UsageStats = {
  inputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number
  outputTokens: number
}

type MessageUsageLike = {
  input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  output_tokens?: number
}

/** 把服务端返回的 usage 累加到会话统计里（返回新对象，不修改入参） */
export const addUsage = (prev: UsageStats | undefined, usage: MessageUsageLike): UsageStats => ({
  inputTokens: (prev?.inputTokens ?? 0) + (usage.input_tokens ?? 0),
  cacheReadTokens: (prev?.cacheReadTokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
  cacheCreationTokens: (prev?.cacheCreationTokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
  outputTokens: (prev?.outputTokens ?? 0) + (usage.output_tokens ?? 0),
})
