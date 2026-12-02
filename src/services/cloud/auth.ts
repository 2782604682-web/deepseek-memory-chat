import { create } from 'zustand'
import { cloud, type CloudSessionRow } from './client.js'
import { decryptWithSecret, encryptWithSecret, secretForUser } from './crypto.js'

/**
 * 认证与账号状态。按 cloud-service 技能要求：
 * - 不做匿名登录、不做 localStorage 伪用户
 * - 用户数据访问前必须检查 session（auth gate）
 * - OTP 流程：sendOtp → verifyOtp，challenge 保存在事件处理器之外
 * - OAuth 回调在路由守卫之前处理，且按 provider 分发到唯一一个 handler
 */

type CloudUser = { id: string; name?: string; avatarUrl?: string; phone?: string; email?: string; provider?: string }

type AuthState = {
  /** null = 未登录或尚未恢复 */
  user: CloudUser | null
  ready: boolean
  /** 正在发送验证码 / 验证 / OAuth 跳转 */
  busy: boolean
  error: string | null
}

export const useAuth = create<AuthState>(() => ({
  user: null,
  ready: false,
  busy: false,
  error: null,
}))

const set = useAuth.setState

const toUser = (session: { user: CloudUser }): CloudUser => ({
  id: session.user.id,
  name: session.user.name,
  avatarUrl: session.user.avatarUrl,
  phone: session.user.phone,
  email: session.user.email,
  provider: session.user.provider,
})

let initialized = false

/**
 * 启动时恢复登录态 + 处理 OAuth 回调。
 * 必须在任何路由守卫之前调用；普通访问走 getSession，有 code/error 才分发 handler。
 */
export const initAuth = async (): Promise<void> => {
  if (initialized) {
    return
  }
  initialized = true
  const url = new URL(location.href)
  const hasCallback = url.searchParams.has('code') || url.searchParams.has('error')
  if (hasCallback) {
    const provider = url.searchParams.get('provider')
    if (provider !== 'workbuddy' && provider !== 'wechat') {
      set({ ready: true, error: '授权回调缺少有效的登录方式，请重新登录。' })
      return
    }
    const handle = provider === 'workbuddy' ? cloud.auth.handleWorkBuddyCallback : cloud.auth.handleWechatWebCallback
    if (typeof handle !== 'function') {
      set({ ready: true, error: '暂时无法使用此方式登录，请联系应用管理员。' })
      return
    }
    const { data: session, error } = await handle.call(cloud.auth)
    if (error) {
      set({ ready: true, error: error.message })
      return
    }
    if (session) {
      for (const key of ['code', 'state', 'provider']) {
        url.searchParams.delete(key)
      }
      history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
      set({ user: toUser(session), ready: true, error: null })
      return
    }
  }
  const { data: session, error } = await cloud.auth.getSession()
  if (error) {
    // 网络类错误保留现状（可能已登录，只是这次没拿到），其他按未登录处理
    set({ ready: true, user: useAuth.getState().user, error: null })
    void error
    return
  }
  set({ user: session ? toUser(session) : null, ready: true })
}

/** 订阅登录态变化（登出时清空 user） */
export const bindAuthEvents = () =>
  cloud.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_OUT') {
      set({ user: null })
    } else if (session) {
      set({ user: toUser(session) })
    }
  })

// ---------- 手机号 / 邮箱 OTP ----------

type PendingOtp = { recipient: string; verificationId: string; isExistingUser: boolean }

let pendingOtp: PendingOtp | null = null

export const sendCode = async (recipient: string): Promise<void> => {
  set({ busy: true, error: null })
  try {
    const credentials = recipient.includes('@') ? { email: recipient } : { phone: recipient }
    const { data, error } = await cloud.auth.sendOtp(credentials)
    if (error) {
      set({ error: error.message })
      return
    }
    pendingOtp = {
      recipient,
      verificationId: data.verificationId,
      isExistingUser: data.isExistingUser,
    }
  } finally {
    set({ busy: false })
  }
}

export const verifyCode = async (recipient: string, code: string): Promise<boolean> => {
  const pending = pendingOtp
  if (!pending || pending.recipient !== recipient) {
    set({ error: '请先获取当前账号的验证码' })
    return false
  }
  set({ busy: true, error: null })
  try {
    const credentials = recipient.includes('@') ? { email: recipient } : { phone: recipient }
    const { data: session, error } = await cloud.auth.verifyOtp({
      ...credentials,
      verificationId: pending.verificationId,
      isExistingUser: pending.isExistingUser,
      token: code,
    })
    if (error || !session) {
      set({ error: error?.message ?? '登录失败，请重试' })
      return false
    }
    pendingOtp = null
    set({ user: toUser(session), error: null })
    return true
  } finally {
    set({ busy: false })
  }
}

// ---------- OAuth（微信 / WorkBuddy）----------

export const startOAuth = async (provider: 'wechat' | 'workbuddy'): Promise<void> => {
  set({ busy: true, error: null })
  try {
    const back = new URL(location.href)
    back.pathname = '/'
    for (const key of ['code', 'state', 'provider']) {
      back.searchParams.delete(key)
    }
    const { data, error } = await cloud.auth.signInWithOAuth({ provider, redirectTo: back.toString() })
    if (error) {
      set({ error: error.message })
      return
    }
    location.assign(data.url)
  } finally {
    set({ busy: false })
  }
}

export const signOut = async (): Promise<void> => {
  const { error } = await cloud.auth.signOut()
  if (error) {
    set({ error: error.message })
  }
  set({ user: null })
}

// ---------- API Key 跨设备同步 ----------

/**
 * 把 DeepSeek API Key 加密后写入云端 profile。
 * 由登录身份派生密钥；换设备登录同一账号即可解密。
 */
export const syncApiKeyUp = async (apiKey: string, uid: string): Promise<void> => {
  const bundle = await encryptWithSecret(apiKey, secretForUser(uid))
  const { error } = await cloud.database
    .from('profiles')
    .upsert(
      {
        api_key_cipher: bundle.cipher,
        api_key_iv: bundle.iv,
        api_key_salt: bundle.salt,
        sync_enabled: true,
        updated_at: new Date().toISOString(),
      } as never,
      { onConflict: 'owner_id' }
    )
  if (error) {
    throw new Error(error.message)
  }
}

export const pullApiKey = async (uid: string): Promise<string | null> => {
  const { data, error } = await cloud.database.from('profiles').select('*').maybeSingle()
  if (error) {
    throw new Error(error.message)
  }
  if (!data || !data.api_key_cipher) {
    return null
  }
  try {
    return await decryptWithSecret(
      { cipher: data.api_key_cipher, iv: data.api_key_iv ?? '', salt: data.api_key_salt ?? '' },
      secretForUser(uid)
    )
  } catch {
    return null
  }
}

export type { CloudUser, CloudSessionRow }
