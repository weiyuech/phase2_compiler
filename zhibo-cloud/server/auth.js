import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { fail, object, text } from './validation.js'

const scrypt = promisify(scryptCallback)
const SESSION_MS = 7 * 24 * 60 * 60 * 1000
export const COOKIE_NAME = 'livecast_session'
export const tokenHash = value => createHash('sha256').update(value).digest('hex')
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string'
  && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const key = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return `scrypt$32768$${salt}$${key.toString('hex')}`
}
export async function verifyPassword(password, stored) {
  const [, cost, salt, expected] = (stored || `scrypt$32768$${'0'.repeat(32)}$${'0'.repeat(128)}`).split('$')
  if (cost !== '32768' || !/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{128}$/.test(expected || '')) return false
  const key = await scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  return !!stored && safeEqual(key.toString('hex'), expected)
}

/** Verify the currently authenticated actor for one sensitive operation.
 * The plaintext is used only for this request and is never persisted or logged.
 */
export async function requireFreshPassword(app, userId, value, tenantId) {
  const candidate = password(value)
  if (typeof tenantId !== 'string') fail(403, '无法确认当前工作区身份，请重新登录')
  const { rows } = await app.database.withTenant(tenantId, tx => tx.query('SELECT password_hash FROM users WHERE id=$1', [userId]))
  const valid = !!rows[0] && await verifyPassword(candidate, rows[0].password_hash)
  if (tenantId) await app.audit.record({ tenantId, actorUserId: userId,
    eventType: 'auth.reauthentication', outcome: valid ? 'success' : 'denied',
    ...(valid ? {} : { reasonCode: 'invalid_credentials' }) })
  if (!valid) {
    fail(403, '身份验证失败，请重新输入当前账号密码')
  }
}
function password(value) {
  const result = text(value, '密码', 128, { trim: false })
  if (result.length < 10 || Buffer.byteLength(result) > 512) fail(400, '密码须为 10–128 个字符')
  return result
}
function email(value) {
  const result = text(value, '邮箱', 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) fail(400, '邮箱格式无效')
  return result
}
export const publicUser = row => ({ id: row.id, tenantId: row.tenant_id, name: row.name, email: row.email, platformAdmin: row.platform_admin === true })

export async function installAuth(app, { origin, production, sessionTtlMs = SESSION_MS } = {}) {
  const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax', secure: production,
    maxAge: Math.floor(sessionTtlMs / 1000) }
  app.decorateRequest('auth', null)
  app.decorateRequest('authSession', null)
  // Deployment switches travel with the session user so the client can decide
  // which blocks exist on this site without a second request.
  const withFeatures = user => ({ ...user, features: app.features || {} })
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return
    reply.header('Cache-Control', 'no-store')
    const mutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)
    if (mutation) {
      if (request.headers.origin !== origin) fail(403, '请求来源无效')
      const contentType = request.headers['content-type']?.split(';')[0].trim().toLowerCase()
      if ((request.method !== 'DELETE' || contentType) && contentType !== 'application/json'
        && request.routeOptions.config?.allowMultipart !== true) fail(415, '仅接受 JSON 请求')
    }
    const token = request.cookies[COOKIE_NAME]
    if (typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)) {
      const { rows } = await app.database.query('SELECT * FROM public.livecast_auth_session($1)', [tokenHash(token)])
      if (rows[0]) {
        const row = rows[0]
        request.auth = { userId: row.id, tenantId: row.tenant_id, user: withFeatures(publicUser(row)) }
        request.authSession = { tokenHash: row.token_hash, csrfToken: row.csrf_token }
      }
    }
    const routePath = request.url.split('?')[0]
    const publicRoute = ['/api/v1/auth/login', '/api/v1/auth/register'].includes(routePath)
    const expectedUser = request.headers['x-workspace-user']
    if (!publicRoute && routePath !== '/api/v1/auth/me' && expectedUser !== undefined
      && expectedUser !== request.auth?.userId) fail(401, '账号已切换，请重新载入当前工作区')
    if (mutation) {
      if (request.auth) {
        if (!safeEqual(request.headers['x-csrf-token'], request.authSession.csrfToken)) fail(403, '会话校验失败，请刷新后重试')
      } else if (request.headers['x-livecast-request'] !== '1') fail(403, '请求校验失败')
    }
    if (!publicRoute && !request.auth) fail(401, '请先登录')
  })

  async function issueSession(tx, user, previousHash, eventType = 'auth.login') {
    if (previousHash) await tx.query('DELETE FROM sessions WHERE token_hash=$1', [previousHash])
    await tx.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at<=now()', [user.id])
    const token = randomBytes(32).toString('base64url')
    const csrfToken = randomBytes(32).toString('base64url')
    await tx.query('INSERT INTO sessions(token_hash,user_id,tenant_id,csrf_token,expires_at) VALUES($1,$2,$3,$4,$5)',
      [tokenHash(token), user.id, user.tenant_id, csrfToken, new Date(Date.now() + sessionTtlMs).toISOString()])
    await tx.query(`DELETE FROM sessions WHERE token_hash IN
      (SELECT token_hash FROM sessions WHERE user_id=$1 ORDER BY created_at DESC,token_hash LIMIT ALL OFFSET 10)`, [user.id])
    await app.audit.recordWithinTenant(tx, { tenantId: user.tenant_id, actorUserId: user.id,
      eventType, outcome: 'success' })
    return { token, user: withFeatures(publicUser(user)), csrfToken }
  }
  const sendSession = (reply, result) => {
    reply.setCookie(COOKIE_NAME, result.token, cookieOptions)
    return { user: result.user, csrfToken: result.csrfToken }
  }
  app.post('/api/v1/auth/register', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    object(request.body, ['name', 'email', 'password'], ['name', 'email', 'password'])
    const name = text(request.body.name, '姓名', 80)
    const address = email(request.body.email)
    const encoded = await hashPassword(password(request.body.password))
    const user = { id: randomUUID(), tenant_id: randomUUID(), name, email: address }
    try {
      const result = await app.database.withTenant(user.tenant_id, async tx => {
        await tx.query('INSERT INTO tenants(id,name) VALUES($1,$2)', [user.tenant_id, `${name}的工作区`.slice(0, 80)])
        await tx.query('INSERT INTO room_configuration_migrations(tenant_id,room_count) VALUES($1,0)', [user.tenant_id])
        await tx.query('INSERT INTO users(id,tenant_id,name,email,password_hash) VALUES($1,$2,$3,$4,$5)',
          [user.id, user.tenant_id, name, address, encoded])
        // A new random tenant has no existing category to prune. Admission is
        // locked/capped inside this transaction; any failure rolls everything back.
        return issueSession(tx, user, request.authSession?.tokenHash, 'auth.register')
      })
      return reply.code(201).send(sendSession(reply, result))
    } catch (error) {
      if (error.code === '23505') fail(409, '无法使用此邮箱注册，请尝试登录')
      throw error
    }
  })
  app.post('/api/v1/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    object(request.body, ['email', 'password'], ['email', 'password'])
    const address = email(request.body.email)
    const rawPassword = password(request.body.password)
    const { rows } = await app.database.query('SELECT * FROM public.livecast_auth_user_for_login($1)', [address])
    if (!await verifyPassword(rawPassword, rows[0]?.password_hash)) {
      // Unknown addresses have no authoritative tenant and must never be assigned one.
      if (rows[0]) await app.audit.record({ tenantId: rows[0].tenant_id, targetId: rows[0].id,
        eventType: 'auth.login', outcome: 'denied', reasonCode: 'invalid_credentials' })
      fail(401, '邮箱或密码不正确')
    }
    await app.audit.prepare({ tenantId: rows[0].tenant_id, eventType: 'auth.login' })
    const result = await app.database.withTenant(rows[0].tenant_id,
      tx => issueSession(tx, rows[0], request.authSession?.tokenHash))
    return sendSession(reply, result)
  })
  app.get('/api/v1/auth/me', async request => ({ user: request.auth.user, csrfToken: request.authSession.csrfToken }))
  app.post('/api/v1/auth/logout', async (request, reply) => {
    object(request.body, [])
    await app.audit.prepare({ tenantId: request.auth.tenantId, eventType: 'auth.logout' })
    await app.database.withTenant(request.auth.tenantId, async tx => {
      await tx.query('DELETE FROM sessions WHERE token_hash=$1', [request.authSession.tokenHash])
      await app.audit.recordWithinTenant(tx, { tenantId: request.auth.tenantId,
        actorUserId: request.auth.userId, eventType: 'auth.logout', outcome: 'success' })
    })
    reply.clearCookie(COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'lax', secure: production })
    return { ok: true }
  })
}
