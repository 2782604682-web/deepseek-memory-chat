import { create } from 'zustand'
import { DEFAULT_WORLD_ENTRY, type WorldEntry } from './worldBook.js'
import { createId } from '../../utils/id.js'
import * as db from './db.js'

type WorldState = { entries: WorldEntry[]; loaded: boolean }

export const useWorld = create<WorldState>(() => ({ entries: [], loaded: false }))

export const loadWorldEntries = async (): Promise<void> => {
  const stored = await db.readStore<Partial<WorldEntry>>('worldEntries')
  const entries = stored
    .filter((entry) => typeof entry.id === 'string')
    .map(
      (entry) =>
        ({
          ...DEFAULT_WORLD_ENTRY,
          ...entry,
          keys: Array.isArray(entry.keys) ? entry.keys : [],
          secondaryKeys: Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys : [],
          revision: entry.revision ?? 0,
          createdAt: entry.createdAt ?? 0,
          updatedAt: entry.updatedAt ?? 0,
        }) as WorldEntry
    )
  useWorld.setState({ entries, loaded: true })
}

const list = async (): Promise<WorldEntry[]> => {
  if (!useWorld.getState().loaded) {
    await loadWorldEntries()
  }
  return useWorld.getState().entries
}

const persist = async (entries: WorldEntry[]) => {
  useWorld.setState({ entries })
  try {
    await db.writeStore('worldEntries', entries)
  } catch (error) {
    db.reportStorageError('save world entries')(error)
  }
}

const pushToCloud = async (entry: WorldEntry) => {
  const { pushWorld } = await import('../cloud/sync.js')
  void pushWorld(entry)
}

export const createWorldEntry = async (patch: Partial<Omit<WorldEntry, 'id' | 'createdAt' | 'updatedAt' | 'revision'>> = {}): Promise<WorldEntry> => {
  const now = Date.now()
  const entry: WorldEntry = {
    ...DEFAULT_WORLD_ENTRY,
    ...patch,
    id: createId(),
    createdAt: now,
    updatedAt: now,
    revision: 1,
  }
  await persist([...(await list()), entry])
  void pushToCloud(entry)
  return entry
}

export const updateWorldEntry = async (id: string, patch: Partial<Omit<WorldEntry, 'id' | 'createdAt' | 'revision'>>): Promise<WorldEntry | null> => {
  const entries = await list()
  const index = entries.findIndex((entry) => entry.id === id)
  if (index < 0) {
    return null
  }
  const next: WorldEntry = { ...entries[index], ...patch, id, createdAt: entries[index].createdAt, updatedAt: Date.now(), revision: entries[index].revision + 1 }
  const updated = entries.map((entry, i) => (i === index ? next : entry))
  await persist(updated)
  void pushToCloud(next)
  return next
}

export const deleteWorldEntry = async (id: string): Promise<void> => {
  await persist((await list()).filter((entry) => entry.id !== id))
  const { pushWorldDelete } = await import('../cloud/sync.js')
  void pushWorldDelete(id)
}

export const mergeWorldEntries = async (remote: WorldEntry[]): Promise<void> => {
  const local = await list()
  const byId = new Map(local.map((entry) => [entry.id, entry]))
  let changed = false
  for (const entry of remote) {
    if (typeof entry?.id !== 'string') {
      continue
    }
    const existing = byId.get(entry.id)
    if (!existing || (entry.revision ?? 0) > existing.revision) {
      byId.set(entry.id, { ...DEFAULT_WORLD_ENTRY, ...entry })
      changed = true
    }
  }
  if (changed) {
    await persist([...byId.values()])
  }
}
