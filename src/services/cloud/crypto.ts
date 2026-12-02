/**
 * 端到端加密：DeepSeek API Key 在浏览器端用「登录身份派生密钥」加密后再上传。
 * 服务器只见密文；换设备登录同一账号后，用同样的身份信息重新派生密钥即可解密。
 * 这不是严格意义的 E2EE（派生材料包含 uid，服务端知道），但能防止：
 * - 数据库被拖库后直接拿到明文 Key
 * - 其他用户（即使绕过 RLS）拿到可用 Key
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const toBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

const fromBase64 = (text: string): Uint8Array => {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/** 生成不共享的 ArrayBuffer 视图，满足 SubtleCrypto 对 BufferSource 的类型要求 */
const randomBytes = (length: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(crypto.getRandomValues(new Uint8Array(length)))

/** 把任意 Uint8Array 拷贝到独立的 ArrayBuffer 上 */
const copy = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(new ArrayBuffer(bytes.length))
  out.set(bytes)
  return out
}

/** 从登录身份 + 随机盐派生 256 位 AES 密钥（PBKDF2，12 万轮） */
const deriveKey = async (secret: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> => {
  const material = await crypto.subtle.importKey('raw', encoder.encode(secret), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 120_000, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export type CipherBundle = { cipher: string; iv: string; salt: string }

export const encryptWithSecret = async (plaintext: string, secret: string): Promise<CipherBundle> => {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await deriveKey(secret, salt)
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext))
  return { cipher: toBase64(new Uint8Array(encrypted)), iv: toBase64(iv), salt: toBase64(salt) }
}

export const decryptWithSecret = async (bundle: CipherBundle, secret: string): Promise<string> => {
  const key = await deriveKey(secret, copy(fromBase64(bundle.salt)))
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: copy(fromBase64(bundle.iv)) }, key, copy(fromBase64(bundle.cipher)))
  return decoder.decode(decrypted)
}

/**
 * 派生密钥用的 secret：uid + 一个固定的应用级 pepper。
 * 换设备时只要 uid 相同就能派生出同样的密钥；pepper 写在前端，不是安全边界，
 * 真正的边界是 RLS（别人拿不到密文）和 PBKDF2 的成本（拖库后暴力破解的代价）。
 */
const PEPPER = 'xiaolan-deepseek-memory:v1'

export const secretForUser = (uid: string): string => `${PEPPER}:${uid}`
