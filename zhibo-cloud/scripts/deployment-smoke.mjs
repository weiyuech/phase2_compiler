// HTTPS deployment acceptance against an explicitly supplied test site.
// Creates only disposable users/content; no model, device or admin calls mutate
// external services. Passwords, API-key canaries and sessions stay in memory.
// Usage: node scripts/deployment-smoke.mjs https://test.example [tone.mp3]
// When READY_FOR_RESTART appears, restart the deployment, then send: continue
// Test accounts/content are retained for operator cleanup by printed exact IDs.
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

class SmokeError extends Error {}
const check = (condition, code) => { if (!condition) throw new SmokeError(code) }
const output = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const validId = value => typeof value === 'string' && uuidPattern.test(value)
const runId = randomBytes(10).toString('hex')
const users = []
const canaryKey = `deployment-test-not-a-real-key-${randomBytes(24).toString('hex')}`
const interrupted = new AbortController()
process.once('SIGINT', () => interrupted.abort())
process.once('SIGTERM', () => interrupted.abort())
let origin, fixture, stage = 'arguments'

function inspectPublicJson(value, { authentication = false } = {}) {
  const encoded = JSON.stringify(value)
  check(!encoded.includes(canaryKey), 'CREDENTIAL_CANARY_REFLECTED')
  for (const user of users) {
    check(!encoded.includes(user.password), 'PASSWORD_REFLECTED')
    if (user.cookie) check(!encoded.includes(user.cookie.slice('livecast_session='.length)), 'SESSION_TOKEN_REFLECTED')
  }
  const visit = object => {
    if (!object || typeof object !== 'object') return
    for (const [key, child] of Object.entries(object)) {
      check(!['password', 'password_hash', 'credentials_encrypted'].includes(key), 'PRIVATE_STORAGE_FIELD_EXPOSED')
      check(authentication || key !== 'csrfToken', 'CSRF_EXPOSED_OUTSIDE_AUTH')
      if (/^(doubaoKey|deepseekKey|qwenKey|ttsKey|apiKey|api_key)$/.test(key)) {
        check(typeof child === 'boolean', 'MODEL_KEY_EXPOSED')
      }
      visit(child)
    }
  }
  visit(value)
}

async function request(user, method, path, { body, form, expected = 200, range, binary = false, authentication = false, cleanup = false } = {}) {
  check(path.startsWith('/') && !path.startsWith('//'), 'INVALID_TEST_PATH')
  const headers = { origin, 'x-livecast-request': '1', accept: binary ? 'audio/mpeg' : 'application/json' }
  if (user?.cookie) headers.cookie = user.cookie
  if (user?.csrfToken) headers['x-csrf-token'] = user.csrfToken
  if (user?.id && !authentication) headers['x-workspace-user'] = user.id
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (range) headers.range = range
  const timeout = AbortSignal.timeout(cleanup ? 5000 : 20000)
  let response
  try {
    response = await fetch(`${origin}${path}`, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
      redirect: 'error', signal: cleanup ? timeout : AbortSignal.any([timeout, interrupted.signal]) })
  } catch { throw new SmokeError(cleanup ? 'LOGOUT_REQUEST_FAILED' : 'NETWORK_REQUEST_FAILED') }
  const statuses = Array.isArray(expected) ? expected : [expected]
  if (!statuses.includes(response.status)) {
    await response.body?.cancel().catch(() => {})
    throw new SmokeError(`UNEXPECTED_HTTP_${response.status}`)
  }
  if (binary) {
    const bytes = Buffer.from(await response.arrayBuffer())
    return { response, bytes }
  }
  let data
  try { data = await response.json() } catch { throw new SmokeError('INVALID_JSON_RESPONSE') }
  inspectPublicJson(data, { authentication })
  return { response, data }
}

function takeSession(user, response, data) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('livecast_session='))
  check(typeof cookie === 'string', 'SESSION_COOKIE_MISSING')
  check(/;\s*HttpOnly(?:;|$)/i.test(cookie), 'SESSION_NOT_HTTPONLY')
  check(/;\s*Secure(?:;|$)/i.test(cookie), 'SESSION_NOT_SECURE')
  check(/;\s*SameSite=Lax(?:;|$)/i.test(cookie), 'SESSION_SAMESITE_INVALID')
  check(/;\s*Path=\/(?:;|$)/i.test(cookie), 'SESSION_PATH_INVALID')
  const pair = cookie.split(';')[0]
  check(/^livecast_session=[A-Za-z0-9_-]{43}$/.test(pair), 'SESSION_TOKEN_INVALID')
  check(typeof data.csrfToken === 'string' && /^[A-Za-z0-9_-]{43}$/.test(data.csrfToken), 'CSRF_TOKEN_INVALID')
  check(validId(data.user?.id), 'USER_ID_INVALID')
  if (user.id) check(data.user.id === user.id, 'LOGIN_ID_CHANGED')
  check(data.user.platformAdmin === false, 'TEST_ACCOUNT_UNEXPECTED_ADMIN')
  user.id = data.user.id; user.cookie = pair; user.csrfToken = data.csrfToken
}

function fixtureIds(user) {
  return { userId: user.id, roomId: user.roomId, pointId: user.pointId, assetId: user.assetId }
}

async function register(index) {
  const user = { email: `deployment-${runId}-${index}@example.test`, password: randomBytes(32).toString('base64url'),
    name: `部署验收 ${runId.slice(0, 8)} ${index}` }
  users.push(user)
  const { response, data } = await request(null, 'POST', '/api/v1/auth/register', { authentication: true, expected: 201,
    body: { name: user.name, email: user.email, password: user.password } })
  takeSession(user, response, data)
  output({ event: 'TEST_USER_CREATED', runId, userId: user.id })
  return user
}

async function logout(user) {
  if (!user.cookie || !user.csrfToken) return true
  try {
    await request(user, 'POST', '/api/v1/auth/logout', { body: {}, expected: [200, 401], cleanup: true })
    user.cookie = ''; user.csrfToken = ''
    return true
  } catch { return false }
}

async function populate(user, index) {
  const createdRoom = await request(user, 'POST', '/api/v1/rooms', { expected: 201, body: { name: `验收直播间 ${index}` } })
  check(validId(createdRoom.data.room?.id), 'ROOM_ID_INVALID')
  check(createdRoom.data.room.byokEnabled === false, 'NEW_ROOM_BYOK_ENABLED')
  user.roomId = createdRoom.data.room.id
  output({ event: 'TEST_ROOM_CREATED', runId, ...fixtureIds(user) })
  user.pointBody = `部署持久化验收原文 ${runId} ${index}`
  const point = await request(user, 'POST', `/api/v1/rooms/${user.roomId}/points`, { expected: 201,
    body: { name: `验收点位 ${index}`, body: user.pointBody, playMode: 'mp3' } })
  check(validId(point.data.point?.id), 'POINT_ID_INVALID')
  user.pointId = point.data.point.id
  output({ event: 'TEST_POINT_CREATED', runId, ...fixtureIds(user) })
  const form = new FormData()
  form.append('file', new Blob([fixture], { type: 'audio/mpeg' }), `deployment-${runId}-${index}.mp3`)
  const asset = await request(user, 'POST', '/api/v1/assets', { expected: 201, form })
  check(validId(asset.data.asset?.id), 'ASSET_ID_INVALID')
  check(asset.data.asset.size === fixture.length, 'ASSET_SIZE_MISMATCH')
  user.assetId = asset.data.asset.id
  output({ event: 'TEST_ASSET_CREATED', runId, ...fixtureIds(user) })
  await request(user, 'PUT', `/api/v1/rooms/${user.roomId}/points/${user.pointId}/audio`, { body: { assetId: user.assetId } })
}

async function verifyOwn(user) {
  const { data } = await request(user, 'GET', '/api/v1/bootstrap')
  check(data.user?.id === user.id, 'BOOTSTRAP_USER_MISMATCH')
  check(data.rooms?.length === 1 && data.rooms[0].id === user.roomId, 'ROOM_PERSISTENCE_OR_ISOLATION_FAILED')
  check(data.rooms[0].byokEnabled === false, 'BYOK_CHANGED_UNEXPECTEDLY')
  const points = (await request(user, 'GET', `/api/v1/rooms/${user.roomId}/points`)).data.points
  check(points?.length === 1 && points[0].id === user.pointId && points[0].body === user.pointBody
    && points[0].audioAssetId === user.assetId, 'POINT_PERSISTENCE_FAILED')
  const assets = (await request(user, 'GET', '/api/v1/assets')).data.assets
  check(assets?.length === 1 && assets[0].id === user.assetId, 'ASSET_PERSISTENCE_OR_ISOLATION_FAILED')
  const { response, bytes } = await request(user, 'GET', `/api/v1/assets/${user.assetId}/content`, { binary: true, range: 'bytes=0-31', expected: 206 })
  check(bytes.equals(fixture.subarray(0, 32)), 'AUDIO_RANGE_MISMATCH')
  check(response.headers.get('content-range') === `bytes 0-31/${fixture.length}`, 'AUDIO_CONTENT_RANGE_INVALID')
  check(response.headers.get('content-type')?.startsWith('audio/mpeg'), 'AUDIO_CONTENT_TYPE_INVALID')
  const service = (await request(user, 'GET', `/api/v1/rooms/${user.roomId}/service`)).data
  check(service.byokEnabled === false && service.mode === 'platform' && service.scope === 'account', 'ACCOUNT_SERVICE_DEFAULT_INVALID')
  await request(user, 'GET', '/api/v1/admin/customers', { expected: 403 })
  await request(user, 'GET', `/api/v1/rooms/${user.roomId}/profiles`, { expected: 403 })
  await request(user, 'GET', `/api/v1/rooms/${user.roomId}/profiles/cruise/credentials`, { expected: 403 })
  await request(user, 'PUT', `/api/v1/rooms/${user.roomId}/profiles/cruise/credentials`, { expected: 403, body: { doubaoKey: canaryKey } })
}

async function verifyForeign(user, other) {
  await request(user, 'GET', `/api/v1/rooms/${other.roomId}/service`, { expected: [403, 404] })
  await request(user, 'GET', `/api/v1/rooms/${other.roomId}/points`, { expected: [403, 404] })
  await request(user, 'PATCH', `/api/v1/rooms/${other.roomId}`, { expected: [403, 404], body: { name: 'must-not-change' } })
  await request(user, 'PATCH', `/api/v1/rooms/${other.roomId}/points/${other.pointId}`, { expected: [403, 404], body: { body: 'must-not-change' } })
  await request(user, 'GET', `/api/v1/assets/${other.assetId}/content`, { expected: [403, 404] })
  await request(user, 'PUT', `/api/v1/rooms/${user.roomId}/points/${user.pointId}/audio`, { expected: [403, 404], body: { assetId: other.assetId } })
}

async function waitForRestart() {
  await new Promise((resolve, reject) => {
    const input = createInterface({ input: process.stdin, terminal: false })
    let finished = false
    const finish = error => {
      if (finished) return
      finished = true; clearTimeout(timer); interrupted.signal.removeEventListener('abort', abort); input.close()
      if (error) reject(error); else resolve()
    }
    const abort = () => finish(new SmokeError('INTERRUPTED'))
    const timer = setTimeout(() => finish(new SmokeError('RESTART_CONFIRMATION_TIMEOUT')), 15 * 60 * 1000)
    input.once('line', line => finish(line.trim() === 'continue' ? null : new SmokeError('EXPECTED_CONTINUE_ON_STDIN')))
    input.once('close', () => { if (!finished) finish(new SmokeError('STDIN_CLOSED_BEFORE_RESTART')) })
    interrupted.signal.addEventListener('abort', abort, { once: true })
    if (interrupted.signal.aborted) abort()
    else process.stdout.write('READY_FOR_RESTART\n')
  })
}

try {
  check(process.argv.length >= 3 && process.argv.length <= 4, 'USAGE_HTTPS_ORIGIN_OPTIONAL_FIXTURE')
  let url
  try { url = new URL(process.argv[2]) } catch { throw new SmokeError('INVALID_HTTPS_ORIGIN') }
  check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/', 'HTTPS_ORIGIN_REQUIRED')
  origin = url.origin
  check(Number(process.versions.node.split('.')[0]) >= 22, 'NODE_22_REQUIRED')
  stage = 'fixture'
  try { fixture = await readFile(process.argv[3] || fileURLToPath(new URL('../test/fixtures/tone.mp3', import.meta.url))) }
  catch { throw new SmokeError('MP3_FIXTURE_READ_FAILED') }
  check(fixture.length >= 32 && fixture.length <= 5 * 1024 * 1024, 'MP3_FIXTURE_SIZE_INVALID')
  output({ event: 'START', runId, origin })
  stage = 'health'
  const health = (await request(null, 'GET', '/healthz')).data
  check(health.ok === true && health.service === 'livecast-cloud', 'WRONG_DEPLOYMENT_SERVICE')
  await request(null, 'GET', '/api/v1/bootstrap', { expected: 401 })
  stage = 'create-test-fixtures'
  for (let index = 1; index <= 2; index++) await populate(await register(index), index)
  stage = 'before-restart'
  for (const user of users) await verifyOwn(user)
  await verifyForeign(users[0], users[1]); await verifyForeign(users[1], users[0])
  for (const user of users) await verifyOwn(user)
  output({ event: 'PHASE_ONE_PASS', runId, fixtures: users.map(fixtureIds) })
  stage = 'wait-for-restart'
  await waitForRestart()
  stage = 'after-restart'
  for (const user of users) {
    check(await logout(user), 'PRE_LOGIN_LOGOUT_FAILED')
    const { response, data } = await request(null, 'POST', '/api/v1/auth/login', { authentication: true, body: { email: user.email, password: user.password } })
    takeSession(user, response, data)
    await verifyOwn(user)
  }
  await verifyForeign(users[0], users[1]); await verifyForeign(users[1], users[0])
  for (const user of users) await verifyOwn(user)
  output({ event: 'PHASE_TWO_PASS', runId, fixtures: users.map(fixtureIds) })
} catch (error) {
  output({ event: 'FAIL', runId, stage, code: error instanceof SmokeError ? error.message : 'UNEXPECTED_TEST_FAILURE', fixtures: users.map(fixtureIds) })
  process.exitCode = 1
} finally {
  const outcomes = await Promise.all(users.map(logout))
  if (outcomes.some(ok => !ok)) { output({ event: 'SESSION_LOGOUT_INCOMPLETE', runId }); process.exitCode = 1 }
  if (!process.exitCode) output({ event: 'PASS', runId, checks: ['HTTPS', 'Secure/HttpOnly/SameSite session', 'two-user isolation', 'default account BYOK disabled', 'admin/profile gates', 'no credential response exposure', 'MP3 range', 'restart persistence', 'session logout'], fixtures: users.map(fixtureIds) })
  for (const user of users) { user.password = ''; user.cookie = ''; user.csrfToken = '' }
}
