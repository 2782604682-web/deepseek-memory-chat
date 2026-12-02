import { create } from 'zustand'
import { cloud, type CloudMemoryRow } from './client.js'
import { useAuth } from './auth.js'
import type { MemoryFile } from '../chat/memory.js'
import type { WorldEntry } from '../chat/worldBook.js'
import type { CompactionCheckpoint } from '../chat/compaction.js'
import type { Session } from '../chat/types.js'

/**
 * 同步引擎：本地 IndexedDB（一级缓存，离线可用）↔ 云数据库（真源）。
 * 冲突策略：会话按 updatedAt 取新；记忆/世界书/checkpoint 按 revision 取新。
 * 删除用 tombstone（sessions.deleted=true）。同一时间只跑一次同步。
 */

type SyncState = {
  /** 登录且完成过至少一次拉取 */
  active: boolean
  running: boolean
  lastSyncAt: number | null
  error: string | null
  /** 待上传的会话 id */
  pending: Set<string>
}

export const useSync = create<SyncState>(() => ({
  active: false,
  running: false,
  lastSyncAt: null,
  error: null,
  pending: new Set(),
}))

let pushTimer: ReturnType<typeof setTimeout> | null = null

const setError = (error: unknown) =>
  useSync.setState({ error: error instanceof Error ? error.message : String(error) })

const toEpoch = (value: string | number): number =>
  typeof value === 'number' ? value : new Date(value).getTime() || 0

/** 标记会话为脏，防抖后推送 */
export const markDirty = (sessionId: string) => {
  useSync.setState((state) => {
    const pending = new Set(state.pending)
    pending.add(sessionId)
    return { pending }
  })
  if (useSync.getState().active) {
    if (pushTimer) {
      clearTimeout(pushTimer)
    }
    pushTimer = setTimeout(() => void pushPending(), 1500)
  }
}

// ---------- 会话 ----------

const pullSessions = async (): Promise<void> => {
  const { data, error } = await cloud.database
    .from('sessions')
    .select('id, title, created_at, updated_at, data, revision, deleted')
    .order('updated_at', { ascending: false })
    .limit(500)
  if (error) {
    throw error
  }
  const db = await import('../chat/db.js')
  const store = await import('../chat/store.js')
  for (const row of data ?? []) {
    const local = await db.loadSession(row.id)
    const remoteUpdated = toEpoch(row.updated_at)
    if (row.deleted) {
      if (local && local.updatedAt <= remoteUpdated) {
        await db.deleteSession(row.id)
        store.useChatStore.setState((state) => ({
          sessions: state.sessions.filter((s) => s.id !== row.id),
          sessionCache: Object.fromEntries(Object.entries(state.sessionCache).filter(([key]) => key !== row.id)),
          activeId: state.activeId === row.id ? null : state.activeId,
        }))
      }
      continue
    }
    const payload = row.data as Partial<Session> | null
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) {
      continue
    }
    // 早期版本把 updated_at 写成了推送时刻，本地的假时间戳会永远压过云端真实值，
    // 因此除了时间比较，再用「消息条数更多」作为兜底判据
    if (local && remoteUpdated <= local.updatedAt + 50 && payload.messages.length <= local.messages.length) {
      continue
    }
    const session: Session = {
      id: row.id,
      title: row.title,
      createdAt: toEpoch(row.created_at),
      updatedAt: remoteUpdated,
      messages: payload.messages.map((message) =>
        // 云端快照不可能正在流式：残留的 streaming/pending 收敛成 stopped，
        // 否则另一端会显示"继续生成"，看起来像回复没写完
        message.role === 'assistant' &&
        (message.status === 'streaming' || message.status === 'pending')
          ? { ...message, status: 'stopped' as const }
          : message
      ),
      rootMessageId: payload.rootMessageId,
    }
    await db.saveSession(session)
    store.useChatStore.setState((state) => {
      const exists = state.sessions.some((s) => s.id === row.id)
      const summary = { id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt }
      return {
        sessions: exists
          ? state.sessions.map((s) => (s.id === row.id ? summary : s))
          : [...state.sessions, summary].sort((a, b) => b.updatedAt - a.updatedAt),
        // 已打开的会话同时刷新缓存
        sessionCache: Object.hasOwn(state.sessionCache, row.id)
          ? { ...state.sessionCache, [row.id]: session }
          : state.sessionCache,
      }
    })
  }
}

/**
 * 推送单个会话。判据只看 IndexedDB 里有没有这条记录：
 * 早期实现用「内存列表里有没有」判断，刷新后列表是空的，
 * 会把真实会话当成已删除上传成墓碑，反过来把云端数据抹掉。
 */
const pushSession = async (sessionId: string): Promise<void> => {
  const db = await import('../chat/db.js')
  const session = await db.loadSession(sessionId)
  if (!session) {
    // 本地确实没有这条：写墓碑，让其他设备跟着删
    const { error } = await cloud.database.from('sessions').upsert(
      {
        id: sessionId,
        title: '',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        data: {},
        revision: 1,
        deleted: true,
      } as never,
      { onConflict: 'id' }
    )
    if (error) {
      throw error
    }
    return
  }
  const { error } = await cloud.database.from('sessions').upsert(
    {
      id: sessionId,
      title: session.title,
      created_at: new Date(session.createdAt).toISOString(),
      updated_at: new Date(session.updatedAt).toISOString(),
      data: session as unknown as Record<string, unknown>,
      revision: 1,
      deleted: false,
    } as never,
    { onConflict: 'id' }
  )
  if (error) {
    throw error
  }
}

/** 立即上传本地全部会话；返回结果，供设置面板显示诊断信息 */
export const pushAllSessions = async (): Promise<{
  ok: number
  failed: number
  error: string | null
}> => {
  const db = await import('../chat/db.js')
  const summaries = await db.loadSessionSummaries()
  useSync.setState({ active: true })
  let ok = 0
  let failed = 0
  let firstError: string | null = null
  for (const item of summaries) {
    try {
      await pushSession(item.id)
      ok += 1
    } catch (error) {
      failed += 1
      firstError ??= error instanceof Error ? error.message : String(error)
    }
  }
  if (ok > 0) {
    useSync.setState({ lastSyncAt: Date.now() })
  }
  if (firstError) {
    setError(firstError)
  }
  return { ok, failed, error: firstError }
}

/** 本地会话条数，用于诊断「到底有没有可上传的东西」 */
export const countLocalSessions = async (): Promise<number> => {
  const db = await import('../chat/db.js')
  return (await db.loadSessionSummaries()).length
}

/** 云端可见会话条数 */
export const countRemoteSessions = async (): Promise<number | null> => {
  const { data, error } = await cloud.database
    .from('sessions')
    .select('id, deleted')
    .limit(1000)
  if (error) {
    setError(error)
    return null
  }
  return (data ?? []).filter((row) => !(row as { deleted?: boolean }).deleted).length
}

/**
 * 导入/清空历史之后对齐云端：
 * 被替换掉的旧会话在本地已不存在，必须写墓碑，否则下次拉取会把它们"复活"；
 * 新导入的会话则要主动上传，不然另一台设备永远看不到。
 */
export const reconcileAfterHistoryReplace = async (previousIds: string[]): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const db = await import('../chat/db.js')
  const current = new Set((await db.loadSessionSummaries()).map((item) => item.id))
  useSync.setState({ active: true })
  for (const id of previousIds) {
    if (current.has(id)) {
      continue
    }
    try {
      await pushSession(id)
    } catch (error) {
      setError(error)
    }
  }
  for (const id of current) {
    try {
      await pushSession(id)
    } catch (error) {
      setError(error)
    }
  }
  useSync.setState({ lastSyncAt: Date.now() })
}

/** 实际推送待同步队列；全量同步时也要用，所以不检查 running 标记 */
const drainPending = async (): Promise<void> => {
  const ids = [...useSync.getState().pending]
  for (const id of ids) {
    await pushSession(id)
    useSync.setState((s) => {
      const pending = new Set(s.pending)
      pending.delete(id)
      return { pending }
    })
  }
}

/** 把本地所有会话加入待推送队列（登录后首次同步用：登录前产生的会话从没被标记过） */
const markAllLocalDirty = async (): Promise<void> => {
  const db = await import('../chat/db.js')
  const summaries = await db.loadSessionSummaries()
  useSync.setState((state) => ({
    pending: new Set([...state.pending, ...summaries.map((item) => item.id)]),
  }))
}

/** 推送所有待同步的会话 */
export const pushPending = async (): Promise<void> => {
  const state = useSync.getState()
  if (!state.active || state.running || state.pending.size === 0) {
    return
  }
  useSync.setState({ running: true, error: null })
  try {
    await drainPending()
    useSync.setState({ lastSyncAt: Date.now() })
  } catch (error) {
    setError(error)
  } finally {
    useSync.setState({ running: false })
  }
}

// ---------- 记忆 / 世界书 / checkpoint ----------

const fromCloudMemory = (row: CloudMemoryRow): MemoryFile => ({
  path: row.path,
  content: row.content,
  scope: row.scope,
  sessionId: row.session_id ?? undefined,
  pinned: row.pinned,
  keywords: row.keywords ?? [],
  enabled: row.enabled,
  createdAt: 0,
  updatedAt: row.updated_at,
  revision: row.revision,
})

const pullMemory = async (): Promise<void> => {
  const { data, error } = await cloud.database.from('memory_files').select('*')
  if (error) {
    throw error
  }
  const { mergeMemoryFiles } = await import('../chat/memoryStore.js')
  await mergeMemoryFiles((data ?? []).map(fromCloudMemory))
}

const pullWorld = async (): Promise<void> => {
  const { data, error } = await cloud.database.from('world_entries').select('*')
  if (error) {
    throw error
  }
  const { mergeWorldEntries } = await import('../chat/worldStore.js')
  await mergeWorldEntries((data ?? []).map((row) => row.entry as WorldEntry))
}

const pullCompaction = async (): Promise<void> => {
  const { data, error } = await cloud.database.from('compaction_checkpoints').select('*')
  if (error) {
    throw error
  }
  const { mergeCheckpoints } = await import('../chat/compactionStore.js')
  await mergeCheckpoints((data ?? []).map((row) => row.checkpoint as CompactionCheckpoint))
}

/** 登录后的首次同步：拉云端 → 推本地脏数据。每一步独立容错，一步失败不影响其余 */
export const fullSync = async (): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  useSync.setState({ running: true, error: null, active: true })
  const step = async (task: () => Promise<void>) => {
    try {
      await task()
    } catch (error) {
      setError(error)
    }
  }
  try {
    await step(pullMemory)
    await step(pullWorld)
    await step(pullCompaction)
    await step(pullSessions)
    // 登录前产生的会话从未标记为脏，首次同步要一并补齐
    await step(markAllLocalDirty)
    await step(drainPending)
    useSync.setState({ lastSyncAt: Date.now() })
  } finally {
    useSync.setState({ running: false })
  }
}

/** 登出后停止同步 */
export const deactivateSync = () => {
  useSync.setState({ active: false, pending: new Set(), lastSyncAt: null, error: null })
}

export const pushMemory = async (file: MemoryFile): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('memory_files').upsert(
    {
      path: file.path,
      content: file.content,
      scope: file.scope,
      session_id: file.sessionId ?? null,
      pinned: file.pinned,
      keywords: file.keywords,
      enabled: file.enabled,
      updated_at: file.updatedAt,
      revision: file.revision,
    } as never,
    { onConflict: 'path' }
  )
  if (error) {
    setError(error)
  }
}

export const pushMemoryDelete = async (path: string): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('memory_files').delete().eq('path', path)
  if (error) {
    setError(error)
  }
}

export const pushWorld = async (entry: WorldEntry): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('world_entries').upsert(
    {
      id: entry.id,
      entry: entry as unknown as Record<string, unknown>,
      updated_at: entry.updatedAt,
      revision: entry.revision,
    } as never,
    { onConflict: 'id' }
  )
  if (error) {
    setError(error)
  }
}

export const pushWorldDelete = async (id: string): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('world_entries').delete().eq('id', id)
  if (error) {
    setError(error)
  }
}

export const pushCompaction = async (checkpoint: CompactionCheckpoint): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('compaction_checkpoints').upsert(
    {
      id: checkpoint.id,
      session_id: checkpoint.sessionId,
      checkpoint: checkpoint as unknown as Record<string, unknown>,
      revision: checkpoint.revision,
    } as never,
    { onConflict: 'id' }
  )
  if (error) {
    setError(error)
  }
}

export const pushCompactionDelete = async (id: string): Promise<void> => {
  if (!useAuth.getState().user) {
    return
  }
  const { error } = await cloud.database.from('compaction_checkpoints').delete().eq('id', id)
  if (error) {
    setError(error)
  }
}

