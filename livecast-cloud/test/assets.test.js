import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHmac, randomUUID } from 'node:crypto'
import { buildApp } from '../server/app.js'
import { createDatabase } from '../server/db.js'
import { registerAssets } from '../server/assets.js'

const exec = promisify(execFile)
const origin = 'http://127.0.0.1:4173'
const signingKey = Buffer.alloc(32, 7)
const audio = await readFile(new URL('./fixtures/tone.mp3', import.meta.url))
async function setup(t) {
  const database = await createDatabase()
  await database.migrate()
  const app = await buildApp({ database, origin, extensionRoutes: server => registerAssets(server, { origin, signingKey }) })
  t.after(async () => { await app.close(); await database.close() })
  return { app, database }
}
async function signup(app, name) {
  const result = await app.inject({ method: 'POST', url: '/api/v1/auth/register', headers: { origin, 'x-livecast-request': '1' },
    payload: { name, email: `${name}@example.com`, password: 'private-assets-password' } })
  assert.equal(result.statusCode, 201, result.body)
  return { user: result.json().user, headers: { origin, cookie: result.headers['set-cookie'].split(';')[0], 'x-csrf-token': result.json().csrfToken } }
}
const call = (app, user, method, url, payload) => app.inject({ method, url, payload, headers: user.headers })
function multipartBody(buffer, { name = 'tone.mp3', mime = 'audio/mpeg', field = 'file' } = {}) {
  const boundary = `Livecast-${randomUUID()}`
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`)
  const payload = Buffer.concat([prefix, buffer, Buffer.from(`\r\n--${boundary}--\r\n`)])
  return { payload, contentType: `multipart/form-data; boundary=${boundary}` }
}
async function upload(app, user, buffer = audio, options) {
  const { payload, contentType } = multipartBody(buffer, options)
  return app.inject({ method: 'POST', url: '/api/v1/assets', headers: { ...user.headers, 'content-type': contentType }, payload })
}
async function asset(app, user) {
  const result = await upload(app, user)
  assert.equal(result.statusCode, 201, result.body)
  return result.json().asset
}

test('private MP3 assets enforce owner access in list, content, delete, signing and database RLS', async t => {
  const { app, database } = await setup(t)
  const alice = await signup(app, 'alice'), bob = await signup(app, 'bob')
  const saved = await asset(app, alice)
  assert.equal(saved.sampleRate, 16000)
  assert.equal(saved.channels, 1)
  assert.ok(saved.durationMs > 0 && saved.durationMs < 1000)
  assert.equal(saved.size, audio.length)
  assert.ok(!('bytes' in saved))
  assert.equal((await call(app, alice, 'GET', '/api/v1/assets')).json().assets[0].id, saved.id)
  assert.deepEqual((await call(app, bob, 'GET', '/api/v1/assets')).json().assets, [])
  for (const [method, suffix, payload] of [['GET', '/content'], ['POST', '/playback-url', {}], ['DELETE', '']]) {
    const denied = await call(app, bob, method, `/api/v1/assets/${saved.id}${suffix}`, payload)
    assert.equal(denied.statusCode, 404)
  }
  assert.equal((await app.inject(`/api/v1/assets/${saved.id}/content`)).statusCode, 401)
  const own = await call(app, alice, 'GET', `/api/v1/assets/${saved.id}/content`)
  assert.equal(own.statusCode, 200)
  assert.deepEqual(own.rawPayload, audio)
  assert.equal(own.headers['cache-control'], 'private, no-store')
  assert.equal(own.headers['content-type'], 'audio/mpeg')
  assert.equal(own.headers['content-length'], String(audio.length))
  assert.deepEqual((await database.query('SELECT * FROM audio_assets')).rows, [])
  const aTenant = alice.user.tenantId, bTenant = bob.user.tenantId
  assert.deepEqual((await database.withTenant(bTenant, tx => tx.query('SELECT id FROM audio_assets WHERE id=$1', [saved.id]))).rows, [])
  await assert.rejects(database.withTenant(bTenant, tx => tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
    VALUES($1,$2,'forged.mp3','audio/mpeg',16000,1,400,$3)`, [randomUUID(), aTenant, audio])), /row-level security/)
})

test('byte ranges support first/open/suffix/clamped ranges and reject malformed or unsatisfiable requests', async t => {
  const { app } = await setup(t)
  const alice = await signup(app, 'alice'), saved = await asset(app, alice)
  const url = `/api/v1/assets/${saved.id}/content`
  for (const [range, start, end] of [['bytes=0-9', 0, 9], ['bytes=10-', 10, audio.length - 1], ['bytes=-7', audio.length - 7, audio.length - 1], [`bytes=0-${audio.length + 100}`, 0, audio.length - 1]]) {
    const result = await app.inject({ url, headers: { ...alice.headers, range } })
    assert.equal(result.statusCode, 206)
    assert.equal(result.headers['content-range'], `bytes ${start}-${end}/${audio.length}`)
    assert.equal(result.headers['content-length'], String(end - start + 1))
    assert.deepEqual(result.rawPayload, audio.subarray(start, end + 1))
  }
  for (const range of ['bytes=10-2', `bytes=${audio.length}-`, 'bytes=-0', 'bytes=-', 'bytes=0-1,3-4', 'items=0-2', 'bytes=999999999999999999999-']) {
    const result = await app.inject({ url, headers: { ...alice.headers, range } })
    assert.equal(result.statusCode, 416, range)
    assert.equal(result.headers['content-range'], `bytes */${audio.length}`)
  }
})

test('signed URLs last ten minutes, resist owner/asset/signature tampering and expire or revoke on deletion', async t => {
  const { app, database } = await setup(t)
  const alice = await signup(app, 'alice'), bob = await signup(app, 'bob')
  const a = await asset(app, alice), b = await asset(app, bob)
  const response = await call(app, alice, 'POST', `/api/v1/assets/${a.id}/playback-url`, {})
  assert.equal(response.statusCode, 200)
  const { url, expiresAt } = response.json()
  assert.ok(expiresAt > Date.now() + 5 * 60 * 1000)
  assert.ok(expiresAt <= Date.now() + 15 * 60 * 1000)
  const parsed = new URL(url)
  assert.equal(parsed.origin, origin)
  const publicGet = await app.inject({ url: parsed.pathname + parsed.search, headers: { range: 'bytes=0-9' } })
  assert.equal(publicGet.statusCode, 206)
  assert.deepEqual(publicGet.rawPayload, audio.subarray(0, 10))
  assert.equal(publicGet.headers['cache-control'], 'private, no-store')
  for (const mutate of [
    value => { value.pathname = `/media/${b.id}` },
    value => { value.searchParams.set('owner', randomUUID()) },
    value => { value.searchParams.set('signature', '0'.repeat(64)) },
    value => { value.searchParams.delete('signature') },
    value => { value.searchParams.set('expires', String(Date.now() + 24 * 60 * 60 * 1000)) },
  ]) {
    const tampered = new URL(url); mutate(tampered)
    assert.equal((await app.inject(tampered.pathname + tampered.search)).statusCode, 404)
  }
  const owner = parsed.searchParams.get('owner'), expired = Date.now() - 1000
  const signature = createHmac('sha256', signingKey).update(`livecast-audio-v1\n${owner}\n${a.id}\n${expired}`).digest('hex')
  assert.equal((await app.inject(`/media/${a.id}?${new URLSearchParams({ owner, expires: String(expired), signature })}`)).statusCode, 404)
  const room = (await call(app, alice, 'POST', '/api/v1/rooms', { name: 'A' })).json().room
  const point = (await call(app, alice, 'POST', `/api/v1/rooms/${room.id}/points`, { name: '入口', playMode: 'mp3' })).json().point
  assert.equal((await call(app, alice, 'PUT', `/api/v1/rooms/${room.id}/points/${point.id}/audio`, { assetId: b.id })).statusCode, 404)
  assert.equal((await call(app, bob, 'PUT', `/api/v1/rooms/${room.id}/points/${point.id}/audio`, { assetId: b.id })).statusCode, 404)
  assert.equal((await call(app, alice, 'PUT', `/api/v1/rooms/${room.id}/points/${point.id}/audio`, { assetId: a.id })).json().point.audioAssetId, a.id)
  assert.equal((await call(app, alice, 'DELETE', `/api/v1/assets/${a.id}`)).statusCode, 200)
  assert.equal((await app.inject(parsed.pathname + parsed.search)).statusCode, 404)
  const after = await database.withTenant(owner, tx => tx.query('SELECT audio_asset_id FROM points WHERE id=$1', [point.id]))
  assert.equal(after.rows[0].audio_asset_id, null)
})

test('uploads reject fake MP3, wrong MIME, wrong name/field, oversized requests and invalid metadata', async t => {
  const { app } = await setup(t)
  const alice = await signup(app, 'alice')
  assert.equal((await upload(app, alice, Buffer.from('<html>not audio</html>'))).statusCode, 400)
  assert.equal((await upload(app, alice, audio, { mime: 'text/html' })).statusCode, 400)
  assert.equal((await upload(app, alice, audio, { name: 'file.txt' })).statusCode, 400)
  assert.equal((await upload(app, alice, audio, { field: 'filePath' })).statusCode, 400)
  assert.equal((await upload(app, alice, Buffer.alloc(0))).statusCode, 400)
  assert.equal((await upload(app, alice, Buffer.alloc(50 * 1024 * 1024 + 1))).statusCode, 413)
  // Mutate the MPEG sampling-rate bits in every frame from 16 kHz to 24 kHz.
  const wrongRate = Buffer.from(audio)
  for (let index = 0; index < wrongRate.length - 3; index++) {
    if (wrongRate[index] === 0xff && (wrongRate[index + 1] & 0xfe) === 0xf2) wrongRate[index + 2] = (wrongRate[index + 2] & ~12) | 4
  }
  assert.equal((await upload(app, alice, wrongRate)).statusCode, 400)
  const malformed = await app.inject({ method: 'POST', url: '/api/v1/assets', headers: alice.headers, payload: { filePath: '/etc/passwd' } })
  assert.equal(malformed.statusCode, 415)
  assert.deepEqual((await call(app, alice, 'GET', '/api/v1/assets')).json().assets, [])
})

test('tenant asset limits are enforced inside a locked transaction', async t => {
  const { app, database } = await setup(t)
  const alice = await signup(app, 'alice')
  const owner = alice.user.tenantId
  await database.withTenant(owner, async tx => {
    for (let i = 0; i < 999; i++) await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
      VALUES($1,$2,'fixture.mp3','audio/mpeg',16000,1,400,$3)`, [randomUUID(), owner, audio])
  })
  const competing = await Promise.all([upload(app, alice), upload(app, alice)])
  assert.deepEqual(competing.map(result => result.statusCode).sort(), [201, 409])
  assert.equal((await call(app, alice, 'GET', '/api/v1/assets')).json().assets.length, 1000)
})

test('an uploaded asset reports whether it can host an interruption', async t => {
  const { app } = await setup(t)
  const user = await signup(app, 'dana')
  // A continuous tone has no pause, so there is nowhere to cut in.
  const flat = await asset(app, user)
  assert.equal(flat.insertable, false)
})

test('an uploaded asset with real pauses is marked insertable', async t => {
  let speech
  try {
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=16000',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=0.6',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=16000',
      '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1[a]', '-map', '[a]',
      '-ac', '1', '-ar', '16000', '-f', 'mp3', '-'], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 })
    speech = stdout
  } catch { t.skip('ffmpeg unavailable'); return }
  const { app } = await setup(t)
  const user = await signup(app, 'erin')
  const response = await upload(app, user, speech, { name: 'pauses.mp3' })
  assert.equal(response.statusCode, 201, response.body)
  assert.equal(response.json().asset.insertable, true)
})
