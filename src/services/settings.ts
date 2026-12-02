import { create } from 'zustand'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  search: boolean
  siderCollapsed: boolean
  // ---- 记忆 / 上下文 / Agent（第二阶段新增，全部有默认值，老数据不受影响） ----
  /** 启用长期记忆注入 */
  memoryEnabled: boolean
  /** 启用世界书 */
  worldEnabled: boolean
  /** 记忆 + 世界书的注入预算（token） */
  memoryBudget: number
  /** 关键词命中的最大记忆文件数 */
  memoryMaxKeywordHits: number
  /** 上下文预算 */
  contextBudgetEnabled: boolean
  maxHistoryTokens: number
  keepRecentRounds: number
  /** 自动压缩 */
  autoCompact: boolean
  compactThresholdTokens: number
  compactKeepRecentRounds: number
  /** Agent 模式：允许模型调用客户端工具 */
  agentEnabled: boolean
  /** 允许调用的工具名；空数组 = 全部 */
  agentTools: string[]
  /** 单次回复的最大工具循环轮数 */
  agentMaxSteps: number
  /** 云同步 */
  cloudSyncEnabled: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
  memory: 'chat-demo:memory-settings',
} as const

/** 记忆/上下文/Agent 设置的字段与默认值 */
type MemorySettings = {
  memoryEnabled: boolean
  worldEnabled: boolean
  memoryBudget: number
  memoryMaxKeywordHits: number
  contextBudgetEnabled: boolean
  maxHistoryTokens: number
  keepRecentRounds: number
  autoCompact: boolean
  compactThresholdTokens: number
  compactKeepRecentRounds: number
  agentEnabled: boolean
  agentTools: string[]
  agentMaxSteps: number
  cloudSyncEnabled: boolean
}

/**
 * 服务端单次请求的输入上限。实测报错：`user input too long, N tokens exceeds max 32768 tokens`，
 * 所以历史预算与压缩包都必须留出 system、提问与输出的余量。
 */
export const MAX_INPUT_TOKENS = 32_768
/** 可安全用于历史 + 压缩的 token 数（预留 system、提问与输出空间） */
export const SAFE_HISTORY_TOKENS = 20_000

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  memoryEnabled: true,
  worldEnabled: true,
  memoryBudget: 4_000,
  memoryMaxKeywordHits: 4,
  contextBudgetEnabled: true,
  maxHistoryTokens: SAFE_HISTORY_TOKENS,
  keepRecentRounds: 2,
  autoCompact: true,
  compactThresholdTokens: 16_000,
  compactKeepRecentRounds: 4,
  agentEnabled: true,
  agentTools: [],
  agentMaxSteps: 8,
  cloudSyncEnabled: true,
}

const readMemorySettings = (): MemorySettings => {
  try {
    const parsed = JSON.parse(read(KEYS.memory) ?? 'null') as Partial<MemorySettings> | null
    const merged = { ...DEFAULT_MEMORY_SETTINGS, ...(parsed ?? {}) }
    // 旧版本存过 48k / 32k 这类超出服务端上限的值，读出来时统一收敛，避免继续触发 400
    merged.maxHistoryTokens = Math.min(Math.max(2_000, merged.maxHistoryTokens), SAFE_HISTORY_TOKENS)
    merged.compactThresholdTokens = Math.min(
      Math.max(4_000, merged.compactThresholdTokens),
      SAFE_HISTORY_TOKENS
    )
    return merged
  } catch {
    return { ...DEFAULT_MEMORY_SETTINGS }
  }
}

const writeMemorySettings = () => {
  const state = useSettings.getState()
  const snapshot: MemorySettings = {
    memoryEnabled: state.memoryEnabled,
    worldEnabled: state.worldEnabled,
    memoryBudget: state.memoryBudget,
    memoryMaxKeywordHits: state.memoryMaxKeywordHits,
    contextBudgetEnabled: state.contextBudgetEnabled,
    maxHistoryTokens: state.maxHistoryTokens,
    keepRecentRounds: state.keepRecentRounds,
    autoCompact: state.autoCompact,
    compactThresholdTokens: state.compactThresholdTokens,
    compactKeepRecentRounds: state.compactKeepRecentRounds,
    agentEnabled: state.agentEnabled,
    agentTools: state.agentTools,
    agentMaxSteps: state.agentMaxSteps,
    cloudSyncEnabled: state.cloudSyncEnabled,
  }
  write(KEYS.memory, JSON.stringify(snapshot))
}

/** 更新任意记忆/上下文/Agent 设置 */
export const setMemorySetting = <K extends keyof MemorySettings>(key: K, value: MemorySettings[K]) => {
  useSettings.setState({ [key]: value } as Partial<Settings>)
  writeMemorySettings()
}

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  search: read(KEYS.search) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  ...readMemorySettings(),
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}
