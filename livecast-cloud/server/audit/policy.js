export const AUDIT_EVENT_CATEGORIES = Object.freeze({
  'auth.register': 'authentication',
  'auth.login': 'authentication',
  'auth.logout': 'authentication',
  'auth.reauthentication': 'authentication',
  'auth.session_revoked': 'authentication',
  'access.denied': 'authorization',
  'configuration.viewed': 'configuration',
  'configuration.updated': 'configuration',
  'credential.revealed': 'credentials',
  'credential.updated': 'credentials',
  'credential.cleared': 'credentials',
  'account.client_config_permission_changed': 'administration',
  'admin.customer_workspace_opened': 'administration',
  'admin.content_viewed': 'administration',
  'admin.content_exported': 'administration',
  'admin.configuration_viewed': 'administration',
  'admin.configuration_updated': 'administration',
  'admin.credential_revealed': 'administration',
  'admin.function_test_run': 'administration',
  'admin.device_binding_changed': 'administration',
  'admin.device_issued': 'administration',
  'billing.credit_added': 'administration',
  'billing.credit_revoked': 'administration',
  'workspace.content_exported': 'administration',
  'runtime.started': 'runtime',
  'runtime.stopped': 'runtime',
  'runtime.failed': 'runtime',
  'function.test_run': 'runtime',
})
export const AUDIT_CATEGORIES = Object.freeze([...new Set(Object.values(AUDIT_EVENT_CATEGORIES))])
export const DEFAULT_AUDIT_POLICY = Object.freeze({
  maxOnlineEvents: 10000,
  maxAgeDays: 90,
  maxArchiveFiles: 1000,
  maxArchiveBytes: 64 * 1024 * 1024,
  batchSize: 500,
})
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
export function validateScope(tenantId, category) {
  if (!isUuid(tenantId) || !AUDIT_CATEGORIES.includes(category)) throw new TypeError('Invalid audit scope')
}
export function auditPolicy(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).some(key => !(key in DEFAULT_AUDIT_POLICY))) throw new TypeError('Invalid audit policy')
  const result = { ...DEFAULT_AUDIT_POLICY, ...overrides }
  const bounds = { maxOnlineEvents: [1, 1000000], maxAgeDays: [1, 3650], maxArchiveFiles: [1, 10000], maxArchiveBytes: [4096, 1024 * 1024 * 1024], batchSize: [1, 1000] }
  for (const [key, [min, max]] of Object.entries(bounds)) {
    if (!Number.isSafeInteger(result[key]) || result[key] < min || result[key] > max) throw new TypeError('Invalid audit policy limit')
  }
  return Object.freeze(result)
}
export class AuditCapacityError extends Error {
  constructor() { super('Audit category is at capacity; verified archival is required before another event can be recorded'); this.name = 'AuditCapacityError'; this.code = 'AUDIT_CAPACITY' }
}
export class AuditArchiveError extends Error {
  constructor() { super('Audit archive is unavailable, full, or failed integrity validation; online events were retained'); this.name = 'AuditArchiveError'; this.code = 'AUDIT_ARCHIVE_UNAVAILABLE' }
}

const outcomes = new Set(['success', 'denied', 'failure'])
const reasons = new Set(['invalid_credentials', 'session_expired', 'permission_denied', 'validation_failed', 'provider_unavailable', 'quota_exceeded', 'audit_capacity', 'internal_failure'])
export function auditEvent(input) {
  const fields = new Set(['tenantId', 'eventType', 'actorUserId', 'targetId', 'outcome', 'reasonCode', 'revision'])
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.has(key))) throw new TypeError('Audit events accept only predefined fields')
  if (!Object.hasOwn(AUDIT_EVENT_CATEGORIES, input.eventType)) throw new TypeError('Invalid audit event type')
  validateScope(input.tenantId, AUDIT_EVENT_CATEGORIES[input.eventType])
  if (!outcomes.has(input.outcome) || (input.reasonCode != null && !reasons.has(input.reasonCode))) throw new TypeError('Invalid audit outcome')
  if ((input.actorUserId != null && !isUuid(input.actorUserId)) || (input.targetId != null && !isUuid(input.targetId))) throw new TypeError('Invalid audit identifier')
  if (input.revision != null && (!Number.isSafeInteger(input.revision) || input.revision < 0)) throw new TypeError('Invalid audit revision')
  return { tenantId: input.tenantId.toLowerCase(), category: AUDIT_EVENT_CATEGORIES[input.eventType], eventType: input.eventType,
    actorUserId: input.actorUserId?.toLowerCase() || null, targetId: input.targetId?.toLowerCase() || null,
    outcome: input.outcome, reasonCode: input.reasonCode || null, revision: input.revision ?? null }
}
export function validateArchiveRows(rows, tenantId, category) {
  const fields = new Set(['id', 'tenant_id', 'category', 'event_type', 'actor_user_id', 'target_id', 'outcome', 'reason_code', 'revision', 'created_at'])
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 1000) throw new TypeError('Invalid audit archive batch')
  const ids = new Set()
  for (const row of rows) {
    if (!row || Object.keys(row).length !== fields.size || Object.keys(row).some(key => !fields.has(key)) || !isUuid(row.id) || ids.has(row.id)) throw new TypeError('Invalid audit archive row')
    const event = auditEvent({ tenantId: row.tenant_id, eventType: row.event_type, actorUserId: row.actor_user_id, targetId: row.target_id, outcome: row.outcome, reasonCode: row.reason_code, revision: row.revision })
    if (event.tenantId !== tenantId || event.category !== category || row.category !== category || typeof row.created_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.created_at) || !Number.isFinite(Date.parse(row.created_at))) throw new TypeError('Invalid audit archive scope or timestamp')
    ids.add(row.id)
  }
}
