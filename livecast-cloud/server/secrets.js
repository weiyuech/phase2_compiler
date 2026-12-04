import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'node:crypto'
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'

export const SECRET_FIELDS = ['doubaoKey', 'deepseekKey', 'deepseekArkKey', 'qwenKey', 'ttsKey']
export const setSecretScope = (roomId, kind) => JSON.stringify(['set', roomId, kind])

export const managedSecretScope = (roomId, kind) => JSON.stringify(['managed-set', roomId, kind])

/** Authenticated encryption binds a ciphertext to one owner and one speech group. */
export function createVault(masterKey) {
  const key = Buffer.isBuffer(masterKey) ? masterKey : Buffer.from(masterKey || '', 'base64')
  if (key.length !== 32) throw new Error('CREDENTIALS_KEY must contain 32 random bytes encoded as base64')
  const aad = (tenantId, kind) => Buffer.from(JSON.stringify(['livecast-credentials-v1', tenantId, kind]))
  return {
    audioSigningKey() { return Buffer.from(hkdfSync('sha256', key, 'miaofei', 'private-audio-url-v1', 32)) },
    seal(value, tenantId, kind) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad(tenantId, kind))
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
      return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.')
    },
    open(envelope, tenantId, kind) {
      if (!envelope) return {}
      try {
        if (typeof envelope !== 'string' || envelope.length > 40000) throw new Error()
        const parts = envelope.split('.')
        if (parts.length !== 4 || parts[0] !== 'v1') throw new Error()
        const [, iv, tag, data] = parts.map((part, index) => index ? Buffer.from(part, 'base64url') : part)
        if (iv.length !== 12 || tag.length !== 16) throw new Error()
        const cipher = createDecipheriv('aes-256-gcm', key, iv)
        cipher.setAAD(aad(tenantId, kind)); cipher.setAuthTag(tag)
        const value = JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
        return value
      } catch { throw new Error('凭据无法解密，请检查服务端密钥或重新配置本组凭据') }
    },
  }
}

export const configuredSecrets = secrets => Object.fromEntries(SECRET_FIELDS.map(field => [field, Boolean(secrets[field])]))

export async function loadVault({ encodedKey, dataDir, production = false }) {
  if (encodedKey) return createVault(encodedKey)
  if (production) throw new Error('Production requires CREDENTIALS_KEY; keep it outside the database and back it up securely')
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const path = join(dataDir, 'credentials.key')
  try { await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  await chmod(path, 0o600)
  return createVault(await readFile(path))
}
