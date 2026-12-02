import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk'

/**
 * 云服务客户端：唯一实例，Auth / Database / Storage 共用。
 * publicConfig 来自 workbuddy_cloud_service 的 activate 结果，可以随前端代码发布（不含任何密钥）。
 * endpoint 与 publishableKey 必传；oauthRelayBaseUrl 供微信 / WorkBuddy 登录使用。
 */
export const publicConfig = {
  resourceId: 'wbcs_MahxZAdPSGeNzQukUo9vme',
  endpoint: 'https://xiaolan-deepseek-memory.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_yiKlkVSiwQddcG76moMYMb_J9T7HFthsXQCWvblgzbEjT53PqShV6MW',
} as const

export type ProfileRow = {
  id: number
  owner_id: string
  /** 加密后的 DeepSeek API Key（AES-GCM，密钥由登录身份派生） */
  api_key_cipher: string | null
  api_key_iv: string | null
  api_key_salt: string | null
  /** 是否同步到云端 */
  sync_enabled: boolean
  updated_at: string
  created_at: string
}

export type CloudSessionRow = {
  id: string
  owner_id: string
  title: string
  created_at: string
  updated_at: string
  data: unknown
  revision: number
  deleted: boolean
}

export type CloudMemoryRow = {
  path: string
  owner_id: string
  content: string
  scope: 'global' | 'session'
  session_id: string | null
  pinned: boolean
  keywords: string[]
  enabled: boolean
  updated_at: number
  revision: number
}

export type CloudWorldRow = {
  id: string
  owner_id: string
  entry: unknown
  updated_at: number
  revision: number
}

export type CloudCompactionRow = {
  id: string
  owner_id: string
  session_id: string
  checkpoint: unknown
  revision: number
}

export type CloudSchema = {
  public: {
    Tables: {
      profiles: { Row: ProfileRow; Insert: Omit<ProfileRow, 'id' | 'owner_id' | 'created_at' | 'updated_at'>; Update: Partial<ProfileRow> }
      sessions: { Row: CloudSessionRow; Insert: Omit<CloudSessionRow, 'owner_id'>; Update: Partial<CloudSessionRow> }
      memory_files: { Row: CloudMemoryRow; Insert: Omit<CloudMemoryRow, 'owner_id'>; Update: Partial<CloudMemoryRow> }
      world_entries: { Row: CloudWorldRow; Insert: Omit<CloudWorldRow, 'owner_id'>; Update: Partial<CloudWorldRow> }
      compaction_checkpoints: { Row: CloudCompactionRow; Insert: Omit<CloudCompactionRow, 'owner_id'>; Update: Partial<CloudCompactionRow> }
    }
    Views: Record<string, never>
    Functions: Record<string, never>
  }
}

export const cloud = createWorkBuddyCloud<CloudSchema>({
  endpoint: publicConfig.endpoint,
  oauthRelayBaseUrl: publicConfig.oauthRelayBaseUrl,
  publishableKey: publicConfig.publishableKey,
})
