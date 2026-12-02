/**
 * 客户端工具注册表：Agent 的能力边界。
 * 每个工具声明 Anthropic 格式的 JSON Schema，并提供一个 execute(input, ctx)。
 * 官方 demo 对 tool_use 块是直接丢弃的（reply.ts:88），这里把它接上。
 */

export type ToolContext = {
  sessionId: string
  signal: AbortSignal
  /** 当前会话的可见路径（调用时快照） */
  history: () => import('./types.js').Message[]
  /** 记忆读写由调用方注入，避免循环依赖 */
  memory: {
    list: () => Promise<import('./memory.js').MemoryFile[]>
    read: (path: string) => Promise<string | null>
    write: (path: string, content: string, options?: { pinned?: boolean; keywords?: string[]; scope?: 'global' | 'session'; sessionId?: string }) => Promise<void>
    append: (path: string, content: string) => Promise<void>
    strReplace: (path: string, oldText: string, newText: string) => Promise<void>
    remove: (path: string) => Promise<void>
  }
}

export type ToolDefinition = {
  name: string
  description: string
  /** Anthropic 格式的 input_schema */
  input_schema: Record<string, unknown>
  /** 执行；返回给模型的文本（过长由运行器截断） */
  execute: (input: unknown, ctx: ToolContext) => Promise<string>
}

const asRecord = (input: unknown): Record<string, unknown> =>
  typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}

const str = (value: unknown, field: string): string => {
  if (typeof value !== 'string') {
    throw new Error(`${field} must be a string`)
  }
  return value
}

const clampText = (text: string, max = 20_000): string =>
  text.length > max ? `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]` : text

// ---------- 内置工具 ----------

const memoryList: ToolDefinition = {
  name: 'memory_list',
  description: 'List memory files. Returns path, pinned flag and first line of each file. Use this before memory_read to discover what is remembered.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
  async execute(_input, ctx) {
    const files = await ctx.memory.list()
    if (files.length === 0) {
      return '(no memory files)'
    }
    return files
      .map((file) => `${file.enabled ? '' : '[disabled] '}${file.pinned ? '[pinned] ' : ''}${file.path} — ${file.content.split('\n')[0]?.slice(0, 80) ?? ''}`)
      .join('\n')
  },
}

const memoryRead: ToolDefinition = {
  name: 'memory_read',
  description: 'Read a memory file by path, e.g. /profile.md.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Absolute path starting with /' } },
    required: ['path'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const { path } = asRecord(input)
    const content = await ctx.memory.read(str(path, 'path'))
    return content === null ? `(no memory file at ${String(path)})` : clampText(content)
  },
}

const memoryWrite: ToolDefinition = {
  name: 'memory_write',
  description: 'Create or fully overwrite a memory file. Use for stable facts about the user (profile), their preferences, or project notes worth keeping across sessions. Do not store secrets.',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string', description: 'Markdown body' },
      pinned: { type: 'boolean', description: 'Inject into every conversation (only for small, always-relevant files)' },
      keywords: { type: 'array', items: { type: 'string' }, description: 'Words that trigger injection when they appear in the conversation' },
      scope: { type: 'string', enum: ['global', 'session'], description: 'session = only this conversation' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const record = asRecord(input)
    const scope = record.scope === 'session' ? 'session' : 'global'
    await ctx.memory.write(str(record.path, 'path'), str(record.content, 'content'), {
      pinned: record.pinned === true,
      keywords: Array.isArray(record.keywords) ? record.keywords.filter((k): k is string => typeof k === 'string') : [],
      scope,
      sessionId: scope === 'session' ? ctx.sessionId : undefined,
    })
    return `wrote ${String(record.path)}`
  },
}

const memoryAppend: ToolDefinition = {
  name: 'memory_append',
  description: 'Append text to a memory file (creates it if missing). Good for adding one new fact without rewriting the file.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' } },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const { path, content } = asRecord(input)
    await ctx.memory.append(str(path, 'path'), str(content, 'content'))
    return `appended to ${String(path)}`
  },
}

const memoryStrReplace: ToolDefinition = {
  name: 'memory_str_replace',
  description: 'Replace an exact snippet inside a memory file. old_text must match exactly once. Use this to correct or remove a single fact.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } },
    required: ['path', 'old_text', 'new_text'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const { path, old_text, new_text } = asRecord(input)
    await ctx.memory.strReplace(str(path, 'path'), str(old_text, 'old_text'), str(new_text, 'new_text'))
    return `updated ${String(path)}`
  },
}

const memoryDelete: ToolDefinition = {
  name: 'memory_delete',
  description: 'Delete a memory file. Use when the user asks to forget something.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const { path } = asRecord(input)
    await ctx.memory.remove(str(path, 'path'))
    return `deleted ${String(path)}`
  },
}

const getCurrentTime: ToolDefinition = {
  name: 'get_current_time',
  description: 'Get the current local date and time with timezone. Use when the question involves "today", "now", deadlines or scheduling.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
  async execute() {
    const now = new Date()
    const offset = -now.getTimezoneOffset()
    const sign = offset >= 0 ? '+' : '-'
    const pad = (n: number) => String(Math.abs(n)).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} UTC${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`
  },
}

/** 纯算术表达式计算器：只允许数字、括齐、四则、幂、取模，避免 eval */
const calculate: ToolDefinition = {
  name: 'calculate',
  description: 'Evaluate an arithmetic expression, e.g. "(1234*1.13+200)/12". Supports + - * / % ** and parentheses.',
  input_schema: {
    type: 'object',
    properties: { expression: { type: 'string' } },
    required: ['expression'],
    additionalProperties: false,
  },
  async execute(input) {
    const expression = str(asRecord(input).expression, 'expression').replace(/\s+/g, '')
    if (!/^[\d+\-*/%().eE]+$/.test(expression) || /\*\*[*\/]/.test(expression)) {
      return 'error: expression contains unsupported characters'
    }
    try {
      // 只对合法字符做 Function 求值；正则已排除字母与下划线（e/E 仅作为科学计数法，经校验不含标识符）
      if (/[a-df-zA-DF-Z_]/.test(expression.replace(/\d[eE][+-]?\d/g, ''))) {
        return 'error: expression contains unsupported characters'
      }
      // eslint-disable-next-line no-new-func
      const evaluate = Function(`"use strict"; return (${expression})`) as () => unknown
      // 必须调用：只写 Function(...) 得到的是函数对象本身，会被误判成非数字
      const value = evaluate()
      return typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : `error: not a finite number (${String(value)})`
    } catch (error) {
      return `error: ${error instanceof Error ? error.message : String(error)}`
    }
  },
}

const fetchUrl: ToolDefinition = {
  name: 'fetch_url',
  description: 'Fetch a public web page and return its main text (max ~6k chars). Use for reading a specific URL the user gave. Only http/https.',
  input_schema: {
    type: 'object',
    properties: { url: { type: 'string' } },
    required: ['url'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const raw = str(asRecord(input).url, 'url')
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return 'error: invalid url'
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'error: only http/https urls are allowed'
    }
    try {
      const response = await fetch(url.toString(), {
        signal: ctx.signal,
        headers: { Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
      })
      if (!response.ok) {
        return `error: http ${response.status}`
      }
      const html = await response.text()
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, ' ')
        .trim()
      return clampText(text, 6_000)
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return `error: ${error instanceof Error ? error.message : String(error)} (CORS may block this site)`
    }
  },
}

const searchConversation: ToolDefinition = {
  name: 'search_conversation',
  description: 'Search earlier messages in the current conversation by keyword. Useful when the summary lost a detail and you need the exact wording.',
  input_schema: {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'number', description: 'max matches, default 8' } },
    required: ['query'],
    additionalProperties: false,
  },
  async execute(input, ctx) {
    const record = asRecord(input)
    // 按空格拆成多个词，要求全部出现即可（不要求连续），否则「浙大 徽章」这种永远匹配不到
    const terms = str(record.query, 'query')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    if (terms.length === 0) {
      return 'error: query is empty'
    }
    const limit = typeof record.limit === 'number' ? Math.min(Math.max(1, Math.floor(record.limit)), 20) : 8
    const matches: string[] = []
    for (const message of ctx.history()) {
      const text =
        message.role === 'user'
          ? message.content
          : message.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
      const lower = text.toLowerCase()
      if (!terms.every((term) => lower.includes(term))) {
        continue
      }
      const index = Math.max(0, lower.indexOf(terms[0]))
      const start = Math.max(0, index - 160)
      const snippet = text.slice(start, index + 240)
      matches.push(`[${message.role}] …${snippet}…`)
      if (matches.length >= limit) {
        break
      }
    }
    return matches.length === 0 ? `(no matches for: ${terms.join(' + ')})` : matches.join('\n\n')
  },
}

export const BUILTIN_TOOLS: ToolDefinition[] = [
  memoryList,
  memoryRead,
  memoryWrite,
  memoryAppend,
  memoryStrReplace,
  memoryDelete,
  getCurrentTime,
  calculate,
  fetchUrl,
  searchConversation,
]

export const TOOL_NAMES = BUILTIN_TOOLS.map((tool) => tool.name) as [
  'memory_list',
  'memory_read',
  'memory_write',
  'memory_append',
  'memory_str_replace',
  'memory_delete',
  'get_current_time',
  'calculate',
  'fetch_url',
  'search_conversation',
]

export type ToolName = (typeof TOOL_NAMES)[number]

/** 转成 Anthropic 请求里的 tools 字段（不含 DeepSeek 服务端工具） */
export const toAnthropicTools = (names: readonly string[] | undefined) =>
  BUILTIN_TOOLS.filter((tool) => !names || names.includes(tool.name)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,
  }))

export const getTool = (name: string): ToolDefinition | undefined =>
  BUILTIN_TOOLS.find((tool) => tool.name === name)
