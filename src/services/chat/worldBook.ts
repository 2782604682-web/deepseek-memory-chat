import { estimateText } from './contextBudget.js'
import { matchesKeyword } from './memory.js'

/**
 * 世界书：参考 SillyTavern World Info 的触发 DSL，但只保留最实用的子集。
 * - constant：常驻注入
 * - keys：主关键词，任一命中即触发
 * - secondaryKeys + secondaryMode：次关键词过滤（AND_ANY / NOT_ANY）
 * - scanDepth：只扫最近 N 条消息
 * - order：多个条目命中时的插入顺序（小的在前）
 * - position：before / after 相对记忆块的位置
 * 世界书是「作者预先编写的设定」，与「模型从对话中学到的记忆文件」是两类数据。
 */

export type WorldEntry = {
  id: string
  /** 条目名，便于在设置页识别 */
  name: string
  /** 注入的正文 */
  content: string
  /** 主关键词 */
  keys: string[]
  /** 次关键词 */
  secondaryKeys: string[]
  secondaryMode: 'AND_ANY' | 'NOT_ANY' | 'NONE'
  /** 常驻：不扫描直接注入 */
  constant: boolean
  /** 只扫最近 N 条消息 */
  scanDepth: number
  order: number
  position: 'before' | 'after'
  enabled: boolean
  createdAt: number
  updatedAt: number
  revision: number
}

export const DEFAULT_WORLD_ENTRY: Omit<WorldEntry, 'id' | 'createdAt' | 'updatedAt' | 'revision'> = {
  name: '',
  content: '',
  keys: [],
  secondaryKeys: [],
  secondaryMode: 'NONE',
  constant: false,
  scanDepth: 4,
  order: 100,
  position: 'after',
  enabled: true,
}

export type WorldHit = { entry: WorldEntry; matchedKeys: string[] }

/** 扫描最近 scanDepth 条消息（取最大值），返回命中的条目（已按 order 排序） */
export const scanWorldEntries = (
  entries: WorldEntry[],
  recentMessages: string[]
): WorldHit[] => {
  const enabled = entries.filter((entry) => entry.enabled && entry.content.trim() !== '')
  const maxDepth = enabled.reduce((max, entry) => Math.max(max, entry.scanDepth), 0)
  const window = recentMessages.slice(0, maxDepth).join('\n')
  if (!window) {
    return enabled.filter((entry) => entry.constant).map((entry) => ({ entry, matchedKeys: [] }))
  }

  const hits: WorldHit[] = []
  for (const entry of enabled) {
    if (entry.constant) {
      hits.push({ entry, matchedKeys: [] })
      continue
    }
    if (entry.keys.length === 0) {
      continue
    }
    const scope = recentMessages.slice(0, entry.scanDepth).join('\n')
    const matched = entry.keys.filter((key) => matchesKeyword(key, scope))
    if (matched.length === 0) {
      continue
    }
    if (entry.secondaryMode !== 'NONE' && entry.secondaryKeys.length > 0) {
      const anySecondary = entry.secondaryKeys.some((key) => matchesKeyword(key, scope))
      if (entry.secondaryMode === 'AND_ANY' && !anySecondary) {
        continue
      }
      if (entry.secondaryMode === 'NOT_ANY' && anySecondary) {
        continue
      }
    }
    hits.push({ entry, matchedKeys: matched })
  }
  void window
  return hits.sort((a, b) => a.entry.order - b.entry.order || a.entry.createdAt - b.entry.createdAt)
}

/** 渲染世界书块；budget 用尽即停止 */
export const renderWorldBlock = (
  hits: WorldHit[],
  budgetTokens: number
): { text: string; used: number; truncated: number } => {
  let used = 0
  let truncated = 0
  const parts: string[] = []
  for (const { entry } of hits) {
    const chunk = `### ${entry.name || entry.id}\n${entry.content}`
    const cost = estimateText(chunk) + 12
    if (used + cost > budgetTokens) {
      truncated += 1
      continue
    }
    used += cost
    parts.push(chunk)
  }
  if (parts.length === 0) {
    return { text: '', used: 0, truncated }
  }
  const text = ['# Reference notes', '(Background reference material that matched the current topic.)', '', ...parts].join('\n')
  return { text, used, truncated }
}
