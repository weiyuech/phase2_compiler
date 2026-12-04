import { choice, fail, id, object, text } from './validation.js'

export const PROFILE_KINDS = ['cruise', 'transit', 'barrage']
export const PROVIDERS = Object.freeze(['doubao', 'deepseek', 'qwen'])
export async function requireSet(tx, tenantId, roomId, { lock = false } = {}) {
  const result = await tx.query(`SELECT * FROM rooms WHERE tenant_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [tenantId, id(roomId)])
  if (!result.rows.length) fail(404, '未找到此组合')
  return result.rows[0]
}
export async function getAccountService(tx, tenantId, { lock = false } = {}) {
  // Account changes acquire this row FOR UPDATE. Every gated mutation takes
  // its shared lock before a room lock, including newly created accounts that
  // do not yet have an account_service_access row.
  if (lock) await tx.query('SELECT id FROM tenants WHERE id=$1 FOR SHARE', [tenantId])
  const { rows } = await tx.query('SELECT byok_enabled,revision FROM account_service_access WHERE tenant_id=$1', [tenantId])
  const enabled = rows[0]?.byok_enabled === true
  return { byokEnabled: enabled, revision: Number(rows[0]?.revision ?? 0), scope: 'account' }
}
export async function requireAccountService(tx, tenantId, options = {}) {
  const service = await getAccountService(tx, tenantId, options)
  if (!service.byokEnabled) fail(403, '当前账号尚未开放配置查看与修改权限')
  return service
}
export async function getSetService(tx, tenantId, roomId, options = {}) {
  const service = await getAccountService(tx, tenantId, options)
  const room = await requireSet(tx, tenantId, roomId, options)
  // Access is an account permission only. Runtime always uses this room's
  // canonical configuration, including after customer access is revoked.
  return { roomId: room.id, ...service, providers: [...PROVIDERS] }
}
export async function requireByokSet(tx, tenantId, roomId, options = {}) {
  const service = await getSetService(tx, tenantId, roomId, options)
  if (!service.byokEnabled) fail(403, '当前账号尚未开放配置查看与修改权限')
  return service
}
export function publicProfile(row) {
  return { roomId: row.room_id, kind: row.kind, provider: row.provider, model: row.model, voice: row.voice,
    fallbackProvider: row.fallback_provider ?? 'deepseek', fallbackModel: row.fallback_model ?? '', deepseekPlatform: row.deepseek_platform ?? 'official',
    promptManaged: true,
    connectionOptions: { ...row.connection_options }, revision: Number(row.revision ?? 0),
    credentialsConfigured: Boolean(row.credentials_encrypted) }
}
export async function getProfiles(tx, tenantId, roomId) {
  await requireByokSet(tx, tenantId, roomId)
  const { rows } = await tx.query('SELECT * FROM room_speech_profiles WHERE tenant_id=$1 AND room_id=$2 ORDER BY kind', [tenantId, roomId])
  return PROFILE_KINDS.map(kind => publicProfile(rows.find(row => row.kind === kind) || {
    room_id: roomId, kind, provider: 'doubao', model: '', voice: '', prompt_mode: 'default', custom_prompt: '', style_requirement: '',
  }))
}
export function validateProfile(body) {
  object(body, ['provider', 'model', 'voice', 'promptMode', 'customPrompt', 'styleRequirement', 'fallbackProvider', 'fallbackModel', 'deepseekPlatform'], ['provider', 'model', 'voice', 'promptMode', 'customPrompt', 'styleRequirement'])
  const value = { provider: choice(body.provider, PROVIDERS, '服务商'),
    model: text(body.model, '模型', 120, { empty: true }), voice: text(body.voice, '音色', 120, { empty: true }),
    promptMode: choice(body.promptMode, ['default', 'custom'], '提示词模式'),
    customPrompt: text(body.customPrompt, '提示词', 32000, { empty: true }),
    styleRequirement: text(body.styleRequirement, '风格要求', 1000, { empty: true }),
    fallbackProvider: choice(body.fallbackProvider ?? 'deepseek', ['none', 'doubao', 'deepseek', 'qwen'], '备用服务商'),
    fallbackModel: text(body.fallbackModel ?? '', '备用模型', 120, { empty: true }),
    deepseekPlatform: choice(body.deepseekPlatform ?? 'official', ['official', 'ark'], 'DeepSeek 平台') }
  if (value.promptMode === 'custom' && !value.customPrompt) {
    const error = new Error('自定义提示词不能为空'); error.statusCode = 400; throw error
  }
  return value
}
