import { setApiKey, useSettings } from '../settings.js'
import { loadCheckpoints } from '../chat/compactionStore.js'
import { loadMemoryFiles } from '../chat/memoryStore.js'
import { loadWorldEntries } from '../chat/worldStore.js'
import { bindAuthEvents, initAuth, pullApiKey, useAuth } from './auth.js'
import { deactivateSync, fullSync } from './sync.js'

/**
 * 启动装配：把本地记忆库加载、登录态恢复、OAuth 回调处理、登录后同步串成一条链。
 * 顺序有讲究：
 * 1. 先读本地 IndexedDB —— 断网、未登录时记忆功能照常可用；
 * 2. 再恢复登录态（含 OAuth 回调），失败只记录不阻塞界面；
 * 3. 已登录且开了云同步时做一次全量同步，并在后续登录时自动触发。
 */

let started = false

/** 已登录但本机没有 API Key 时，从云端取回解密后的 Key */
const fillApiKey = async (uid: string): Promise<void> => {
  if (useSettings.getState().apiKey) {
    return
  }
  try {
    const key = await pullApiKey(uid)
    if (key) {
      setApiKey(key)
    }
  } catch {
    // 解密失败（换账号、密文损坏）时保持未填状态，让用户重新输入
  }
}

export const bootstrapApp = async (): Promise<void> => {
  if (started) {
    return
  }
  started = true

  await Promise.all([loadMemoryFiles(), loadWorldEntries(), loadCheckpoints()]).catch(() => undefined)

  try {
    bindAuthEvents()
    await initAuth()
  } catch {
    // 云端不可达时按未登录继续，本地功能不受影响
  }

  const syncOn = () => useSettings.getState().cloudSyncEnabled
  const user = useAuth.getState().user
  if (user) {
    await fillApiKey(user.id)
    if (syncOn()) {
      void fullSync()
    }
  }

  // 登录成功 / 退出登录时切换同步状态
  useAuth.subscribe((state, previous) => {
    if (state.user && state.user.id !== previous.user?.id) {
      void fillApiKey(state.user.id)
      if (syncOn()) {
        void fullSync()
      }
    } else if (!state.user && previous.user) {
      deactivateSync()
    }
  })
}
