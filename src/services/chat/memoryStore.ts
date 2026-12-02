import { create } from 'zustand'
import { DEFAULT_MEMORY_FILES, normalizeMemoryPath, PROFILE_PATH, PREFERENCES_PATH, type MemoryFile } from './memory.js'
import { createId } from '../../utils/id.js'
import * as db from './db.js'

/**
 * 记忆文件库的状态与持久化。
 * 本地 IndexedDB 是一级缓存；登录后每次写入都会同步到云端（由 cloud/sync 负责）。
 */

type MemoryState = { files: MemoryFile[]; loaded: boolean }

export const useMemory = create<MemoryState>(() => ({ files: [...DEFAULT_MEMORY_FILES], loaded: false }))

const clone = (file: MemoryFile): MemoryFile => ({ ...file, keywords: [...file.keywords] })

const writeAll = (files: MemoryFile[]) => db.writeStore<MemoryFile>('memoryFiles', files)

export const loadMemoryFiles = async (): Promise<void> => {
  const stored = await db.readStore<Partial<MemoryFile>>('memoryFiles')
  const files = stored.map((file) => ({
    ...DEFAULT_MEMORY_FILES[0],
    ...file,
    path: file.path ?? '',
    keywords: Array.isArray(file.keywords) ? file.keywords : [],
    revision: file.revision ?? 0,
    createdAt: file.createdAt ?? 0,
    updatedAt: file.updatedAt ?? 0,
  })) as MemoryFile[]
  // 保证两个默认文件存在
  for (const preset of DEFAULT_MEMORY_FILES) {
    if (!files.some((file) => file.path === preset.path)) {
      files.push({ ...preset })
    }
  }
  useMemory.setState({ files, loaded: true })
}

const persist = async (files: MemoryFile[]) => {
  useMemory.setState({ files })
  try {
    await writeAll(files)
  } catch (error) {
    db.reportStorageError('save memory files')(error)
  }
}

const touch = (file: MemoryFile): MemoryFile => ({ ...file, updatedAt: Date.now(), revision: file.revision + 1 })

export const listMemoryFiles = async (): Promise<MemoryFile[]> => {
  const state = useMemory.getState()
  if (!state.loaded) {
    await loadMemoryFiles()
    return useMemory.getState().files
  }
  return state.files
}

export const readMemoryFile = async (path: string): Promise<string | null> => {
  const normalized = normalizeMemoryPath(path)
  if (!normalized) {
    return null
  }
  const file = (await listMemoryFiles()).find((item) => item.path === normalized)
  return file ? file.content : null
}

type WriteOptions = { pinned?: boolean; keywords?: string[]; scope?: 'global' | 'session'; sessionId?: string; source?: MemoryFile['source'] }

export const writeMemoryFile = async (rawPath: string, content: string, options: WriteOptions = {}): Promise<MemoryFile> => {
  const path = normalizeMemoryPath(rawPath)
  if (!path) {
    throw new Error(`invalid memory path: ${rawPath}`)
  }
  const files = await listMemoryFiles()
  const index = files.findIndex((file) => file.path === path)
  const previous = index >= 0 ? files[index] : undefined
  const next: MemoryFile = touch({
    path,
    content,
    scope: options.scope ?? previous?.scope ?? 'global',
    sessionId: options.sessionId ?? previous?.sessionId,
    pinned: options.pinned ?? previous?.pinned ?? false,
    keywords: options.keywords ?? previous?.keywords ?? [],
    enabled: previous?.enabled ?? true,
    createdAt: previous?.createdAt ?? Date.now(),
    updatedAt: 0,
    revision: previous?.revision ?? 0,
    source: options.source ?? previous?.source,
  })
  const updated = index >= 0 ? files.map((file, i) => (i === index ? next : file)) : [...files, next]
  await persist(updated)
  void pushToCloud(next)
  return next
}

export const appendMemoryFile = async (rawPath: string, content: string, options: WriteOptions = {}): Promise<MemoryFile> => {
  const path = normalizeMemoryPath(rawPath)
  if (!path) {
    throw new Error(`invalid memory path: ${rawPath}`)
  }
  const existing = await readMemoryFile(path)
  const merged = existing && existing.trim() ? `${existing.trimEnd()}\n${content}` : content
  return writeMemoryFile(path, merged, options)
}

export const strReplaceMemoryFile = async (rawPath: string, oldText: string, newText: string): Promise<MemoryFile> => {
  const path = normalizeMemoryPath(rawPath)
  if (!path) {
    throw new Error(`invalid memory path: ${rawPath}`)
  }
  const content = await readMemoryFile(path)
  if (content === null) {
    throw new Error(`no memory file at ${rawPath}`)
  }
  const count = content.split(oldText).length - 1
  if (count === 0) {
    throw new Error('old_text not found in memory file')
  }
  if (count > 1) {
    throw new Error(`old_text matches ${count} times; make it unique`)
  }
  return writeMemoryFile(path, content.replace(oldText, newText), {})
}

export const deleteMemoryFile = async (rawPath: string): Promise<void> => {
  const path = normalizeMemoryPath(rawPath)
  if (!path || path === PROFILE_PATH || path === PREFERENCES_PATH) {
    // 两个默认文件不允许删除，只能清空
    if (path) {
      await writeMemoryFile(path, '', {})
    }
    return
  }
  const files = (await listMemoryFiles()).filter((file) => file.path !== path)
  await persist(files)
  const { pushMemoryDelete } = await import('../cloud/sync.js')
  void pushMemoryDelete(path)
}

export const setMemoryEnabled = async (path: string, enabled: boolean): Promise<void> => {
  const files = (await listMemoryFiles()).map((file) => (file.path === path ? touch({ ...file, enabled }) : file))
  await persist(files)
  const target = files.find((file) => file.path === path)
  if (target) {
    void pushToCloud(target)
  }
}

/** 只改元数据（常驻 / 关键词 / 启用），不动正文 */
export const updateMemoryFileMeta = async (
  path: string,
  patch: Partial<Pick<MemoryFile, 'pinned' | 'keywords' | 'enabled' | 'scope'>>
): Promise<void> => {
  const files = (await listMemoryFiles()).map((file) => (file.path === path ? touch({ ...file, ...patch }) : file))
  await persist(files)
  const target = files.find((file) => file.path === path)
  if (target) {
    void pushToCloud(target)
  }
}

/** 云端拉下来的文件按 revision 合并 */
export const mergeMemoryFiles = async (remote: MemoryFile[]): Promise<void> => {
  const local = await listMemoryFiles()
  const byPath = new Map(local.map((file) => [file.path, file]))
  let changed = false
  for (const file of remote) {
    const existing = byPath.get(file.path)
    if (!existing || file.revision > existing.revision) {
      byPath.set(file.path, clone(file))
      changed = true
    }
  }
  if (changed) {
    await persist([...byPath.values()])
  }
}

/** 用户手动新建一个空文件 */
export const createMemoryFile = async (pathHint: string): Promise<MemoryFile | null> => {
  const path = normalizeMemoryPath(pathHint) ?? `/${createId()}.md`
  if ((await listMemoryFiles()).some((file) => file.path === path)) {
    return null
  }
  return writeMemoryFile(path, '', {})
}

const pushToCloud = async (file: MemoryFile) => {
  const { pushMemory } = await import('../cloud/sync.js')
  void pushMemory(file)
}
