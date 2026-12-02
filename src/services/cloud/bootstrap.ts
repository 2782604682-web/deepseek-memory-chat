import { setApiKey, useSettings } from '../settings.js'
import { loadCheckpoints } from '../chat/compactionStore.js'
import { loadMemoryFiles } from '../chat/memoryStore.js'
import { loadWorldEntries } from '../chat/worldStore.js'
import { bindAuthEvents, initAuth, pullApiKey, syncApiKeyUp, useAuth } from './auth.js'
import { deactivateSync, fullSync } from './sync.js'

/**
 * 启动装配：把本地记忆库加载、登录态恢复、OAuth 回调处理、登录后同步串成一条链。
 * 顺序有讲究：
 * 1. 先读本地 IndexedDB —— 断网、未登录时记忆功能照常可用；
 * 2. 再恢复登录态（含 OAuth 回调），失败只记录不阻塞界面；
 * 3. 已登录且开了云同步时做一次全量同步，并在后续登录时自动触发。
 */

let started = false

/**
 * 登录后对齐 API Key：本地没有就从云端解密取回；云端没有就把本地的加密上传。
 * 两边都有时保留本地（多半是刚改过），避免把新 Key 覆盖成旧值。
 */
const reconcileApiKey = async (uid: string): Promise<void> => {
  const local = useSettings.getState().apiKey
  try {
    const remote = await pullApiKey(uid)
    if (!local && remote) {
      setApiKey(remote)
      return
    }
    if (local && !remote) {
      await syncApiKeyUp(local, uid)
    }
  } catch {
    // 解密失败（换账号、密文损坏）时保持现状，让用户重新填写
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
    await reconcileApiKey(user.id)
    if (syncOn()) {
      void fullSync()
    }
  }

  // 登录成功 / 退出登录时切换同步状态
  useAuth.subscribe((state, previous) => {
    if (state.user && state.user.id !== previous.user?.id) {
      void reconcileApiKey(state.user.id)
      if (syncOn()) {
        void fullSync()
      }
    } else if (!state.user && previous.user) {
      deactivateSync()
    }
  })
}
