import { createAuditStore } from './store.js'
import { AUDIT_CATEGORIES, isUuid } from './policy.js'
import { choice, fail, id, object } from '../validation.js'

// The principal is server session identity. Never accept it from a query/body.
export function authorizeAuditRead(database) {
  return async ({ principal, tenantId }) => {
    if (!isUuid(principal?.userId) || !isUuid(principal?.tenantId)) return false
    if (principal.tenantId === tenantId) return true
    const { rows } = await database.query('SELECT user_id FROM platform_admins WHERE user_id=$1', [principal.userId])
    return rows.length > 0
  }
}

function readOptions(query) {
  object(query, ['category', 'limit', 'beforeId', 'beforeCreatedAt'], ['category'])
  const category = choice(query.category, AUDIT_CATEGORIES, '审计类别')
  if (query.limit !== undefined && (typeof query.limit !== 'string' || !/^[1-9]\d{0,2}$/.test(query.limit))) fail(400, '审计分页大小无效')
  const limit = query.limit === undefined ? 100 : Number(query.limit)
  if (limit > 200) fail(400, '审计分页最多 200 条')
  let before = null
  if (query.beforeId !== undefined || query.beforeCreatedAt !== undefined) {
    if (!isUuid(query.beforeId) || typeof query.beforeCreatedAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(query.beforeCreatedAt)
      || !Number.isFinite(Date.parse(query.beforeCreatedAt))) fail(400, '审计分页游标无效')
    before = { id: query.beforeId, createdAt: query.beforeCreatedAt }
  }
  return { category, limit, before }
}

/** Install before auth/routes; every request still passes installAuth's hooks. */
export async function installAudit(app, { auditStore } = {}) {
  app.decorate('audit', auditStore || createAuditStore({ database: app.database,
    authorizeRead: authorizeAuditRead(app.database) }))
  const scope = async (request, admin) => {
    if (!request.auth) fail(401, '请先登录')
    if (!admin) return request.auth.tenantId
    // Check membership freshly: a stale browser flag never grants cross-tenant access.
    const membership = await app.database.query('SELECT user_id FROM platform_admins WHERE user_id=$1', [request.auth.userId])
    if (!membership.rows.length) {
      await app.audit.record({ tenantId: request.auth.tenantId, actorUserId: request.auth.userId,
        eventType: 'access.denied', outcome: 'denied', reasonCode: 'permission_denied' })
      fail(403, '仅平台管理员可查询其他工作区审计')
    }
    const tenantId = id(request.params.tenantId).toLowerCase()
    const found = await app.database.query('SELECT id FROM tenants WHERE id=$1', [tenantId])
    if (!found.rows.length) fail(404, '未找到此工作区')
    return tenantId
  }
  for (const [prefix, admin] of [
    ['/api/v1/security-audit', false],
    ['/api/v1/admin/customers/:tenantId/security-audit', true],
  ]) {
    app.get(prefix, async request => {
      const tenantId = await scope(request, admin)
      const options = readOptions(request.query)
      if (admin) await app.audit.record({ tenantId, actorUserId: request.auth.userId,
        eventType: 'admin.content_viewed', outcome: 'success' })
      const events = await app.audit.read({ principal: request.auth, tenantId, ...options })
      const last = events.at(-1)
      return { events, nextCursor: events.length === options.limit
        ? { id: last.id, createdAt: last.created_at } : null }
    })
    app.get(`${prefix}/archives`, async request => {
      const tenantId = await scope(request, admin)
      object(request.query, ['category'], ['category'])
      const category = choice(request.query.category, AUDIT_CATEGORIES, '审计类别')
      return { archives: await app.audit.listArchives({ principal: request.auth, tenantId, category }) }
    })
    app.get(`${prefix}/archives/:archiveId`, async request => {
      const tenantId = await scope(request, admin)
      object(request.query, ['category'], ['category'])
      const category = choice(request.query.category, AUDIT_CATEGORIES, '审计类别')
      const archiveId = request.params.archiveId
      if (!/^[a-f0-9]{64}$/.test(archiveId)) fail(400, '归档标识无效')
      return { events: await app.audit.readArchive({ principal: request.auth, tenantId, category, archiveId }) }
    })
  }
}
