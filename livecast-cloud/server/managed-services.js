import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { PROFILE_KINDS, validateProfile } from './profiles.js'
import { SECRET_FIELDS } from './secrets.js'
import { id, object } from './validation.js'

const scope = (tenantId, roomId, kind) => JSON.stringify([tenantId, roomId, kind])

/** Operator-owned, explicit per-set configuration. Never serialized to a customer. */
export function createManagedServices(config = { sets: [] }) {
  object(config, ['sets'], ['sets'])
  if (!Array.isArray(config.sets) || config.sets.length > 1000) throw new Error('Invalid platform service configuration')
  const entries = new Map()
  for (const set of config.sets) {
    object(set, ['tenantId', 'roomId', 'profiles'], ['tenantId', 'roomId', 'profiles'])
    id(set.tenantId); id(set.roomId)
    if (!Array.isArray(set.profiles) || set.profiles.length > PROFILE_KINDS.length) throw new Error('Invalid platform service profiles')
    for (const item of set.profiles) {
      object(item, ['kind', 'profile', 'credentials'], ['kind', 'profile', 'credentials'])
      if (!PROFILE_KINDS.includes(item.kind)) throw new Error('Invalid platform service group')
      const key = scope(set.tenantId, set.roomId, item.kind)
      if (entries.has(key)) throw new Error('Duplicate platform service group')
      const value = validateProfile(item.profile)
      if (!value.model) throw new Error('Platform service model is required')
      object(item.credentials, SECRET_FIELDS)
      for (const secret of Object.values(item.credentials)) {
        if (typeof secret !== 'string' || secret.length > 4096 || /[\r\n\x00]/.test(secret)) throw new Error('Invalid platform service credentials')
      }
      const profile = { provider: value.provider, model: value.model, voice: value.voice,
        fallback_provider: value.fallbackProvider, fallback_model: value.fallbackModel,
        deepseek_platform: value.deepseekPlatform, prompt_mode: value.promptMode,
        custom_prompt: value.customPrompt, style_requirement: value.styleRequirement }
      const primaryKey = value.provider === 'deepseek' && value.deepseekPlatform === 'ark' ? 'deepseekArkKey' : `${value.provider}Key`
      if (!item.credentials[primaryKey]?.trim()) throw new Error('Platform primary provider credentials are required')
      entries.set(key, { profile, secrets: Object.fromEntries(Object.entries(item.credentials).map(([name, secret]) => [name, secret.trim()])) })
    }
  }
  return {
    get(tenantId, roomId, kind) { const entry = entries.get(scope(tenantId, roomId, kind)); return entry ? structuredClone(entry) : null },
    status(tenantId, roomId) { return { configured: entries.has(scope(tenantId, roomId, 'cruise')) } },
  }
}

export async function loadManagedServices(path) {
  if (!path) return createManagedServices()
  if (!isAbsolute(path)) throw new Error('PLATFORM_SERVICES_FILE must be an absolute path to an operator-owned secret file')
  let file
  try {
    file = await open(path, 'r')
    const info = await file.stat()
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error()
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead > 2 * 1024 * 1024) throw new Error()
    return createManagedServices(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
  } catch { throw new Error('Unable to load platform service configuration; check its schema and file access') }
  finally { await file?.close() }
}
