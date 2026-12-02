import { create } from 'zustand'
import type { CompactionCheckpoint } from './compaction.js'
import * as db from './db.js'

/**
 * 压缩检查点的存储。按 sessionId 索引；一个会话可以有多个历史 checkpoint，
 * 请求投影时只取「锚点仍在当前分支上」的最新一个。
 */

type CheckpointState = { checkpoints: CompactionCheckpoint[]; loaded: boolean }

export const useCheckpoints = create<CheckpointState>(() => ({ checkpoints: [], loaded: false }))

const persistAll = async (checkpoints: CompactionCheckpoint[]) => {
  useCheckpoints.setState({ checkpoints, loaded: true })
  try {
    await db.writeStore('compactionCheckpoints', checkpoints)
  } catch (error) {
    db.reportStorageError('save checkpoints')(error)
  }
}

export const loadCheckpoints = async (): Promise<void> => {
  const stored = await db.readStore<CompactionCheckpoint>('compactionCheckpoints')
  await persistAll(stored.filter((item) => typeof item?.id === 'string' && typeof item?.sessionId === 'string'))
}

const list = async (): Promise<CompactionCheckpoint[]> => {
  if (!useCheckpoints.getState().loaded) {
    await loadCheckpoints()
  }
  return useCheckpoints.getState().checkpoints
}

/** 某个会话最新的 checkpoint（按 createdAt 倒序取第一个） */
export const getLatestCheckpoint = async (sessionId: string): Promise<CompactionCheckpoint | undefined> => {
  const all = (await list()).filter((item) => item.sessionId === sessionId)
  return all.sort((a, b) => b.createdAt - a.createdAt)[0]
}

/** 每个会话的最新 checkpoint，按更新时间倒序；用于「全部对话的摘要」列表 */
export const listLatestCheckpoints = async (): Promise<CompactionCheckpoint[]> => {
  const latest = new Map<string, CompactionCheckpoint>()
  for (const item of await list()) {
    const existing = latest.get(item.sessionId)
    if (!existing || item.createdAt > existing.createdAt) {
      latest.set(item.sessionId, item)
    }
  }
  return [...latest.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export const saveCheckpoint = async (checkpoint: CompactionCheckpoint): Promise<void> => {
  const others = (await list()).filter((item) => item.id !== checkpoint.id)
  await persistAll([...others, checkpoint])
  const { pushCompaction } = await import('../cloud/sync.js')
  void pushCompaction(checkpoint)
}

export const deleteCheckpoints = async (sessionId: string): Promise<void> => {
  const removed = (await list()).filter((item) => item.sessionId === sessionId)
  await persistAll((await list()).filter((item) => item.sessionId !== sessionId))
  const { pushCompactionDelete } = await import('../cloud/sync.js')
  for (const item of removed) {
    void pushCompactionDelete(item.id)
  }
}

/**
 * 清掉指向已不存在会话的摘要。
 * 导入归档会整体替换对话、生成全新的消息 id，旧摘要的锚点再也命中不了，
 * 留着只会在「全部对话的摘要」里堆成孤儿，还占同步体积。
 */
export const pruneOrphanCheckpoints = async (keepSessionIds: string[]): Promise<number> => {
  const keep = new Set(keepSessionIds)
  const all = await list()
  const remaining = all.filter((item) => keep.has(item.sessionId))
  if (remaining.length === all.length) {
    return 0
  }
  const removed = all.filter((item) => !keep.has(item.sessionId))
  await persistAll(remaining)
  const { pushCompactionDelete } = await import('../cloud/sync.js')
  for (const item of removed) {
    void pushCompactionDelete(item.id)
  }
  return removed.length
}

export const mergeCheckpoints = async (remote: CompactionCheckpoint[]): Promise<void> => {
  const local = await list()
  const byId = new Map(local.map((item) => [item.id, item]))
  let changed = false
  for (const item of remote) {
    if (typeof item?.id !== 'string') {
      continue
    }
    const existing = byId.get(item.id)
    if (!existing || (item.revision ?? 0) > existing.revision) {
      byId.set(item.id, item)
      changed = true
    }
  }
  if (changed) {
    await persistAll([...byId.values()])
  }
}
