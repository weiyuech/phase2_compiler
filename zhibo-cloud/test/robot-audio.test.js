import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerAssets, saveStationaryAudio } from '../server/assets.js'
import { registerBarrageLive } from '../server/barrage-live.js'
import { registerBarrageDocuments } from '../server/barrage-documents.js'
import { createVault, setSecretScope } from '../server/secrets.js'
import { createRobotAudioPreparer } from '../server/robot-audio.js'
import { validateRobotMp3 } from '../server/robot-audio.js'
import { synthesizePreview } from '../server/preview-tts.js'
import { V3_EVENTS } from '../../src/tts/volcengine-v3-protocol.js'
import { generatedFixture } from './fixtures/generated-onset.js'
import { correctGeneratedAudioOnset } from '../server/generated-audio-onset.js'

const validMp3 = await readFile(new URL('./fixtures/tone.mp3', import.meta.url))
const origin = 'http://127.0.0.1:4173'

async function setup(t, providers = {}, { withBarrage = false, withDocuments = false } = {}) {
  const db = await createDatabase(); await db.migrate()
  const vault = createVault(randomBytes(32))
  let prepareAudio
  const app = await buildApp({ database: db, origin, extensionRoutes: async server => {
    await registerAssets(server, { signingKey: vault.audioSigningKey(), origin })
    if (withDocuments) await registerBarrageDocuments(server)
    prepareAudio = createRobotAudioPreparer({ app: server, vault, origin, ...providers })
    if (withBarrage) {
      server.decorate('robotRuntime', { capabilities: { barrage: true }, status: async () => ({ device: { online: true } }) })
      await registerBarrageLive(server, { enabled: true, collectorFactory: ({ onStatus }) => ({
        async start() { onStatus({ status: 'watching' }) }, async stop() {},
      }) })
    }
  } })
  t.after(async () => { await app.close(); await db.close() })
  async function user(name) {
    const result = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { name, email: `${name}@robot.test`, password: 'robot-audio-test-password' }, headers: { origin, 'x-livecast-request': '1' } })
    assert.equal(result.statusCode, 201, result.body)
    return { id: result.json().user.id, tenantId: result.json().user.tenantId, headers: { origin, 'x-livecast-request': '1', cookie: result.headers['set-cookie'].split(';')[0], 'x-csrf-token': result.json().csrfToken } }
  }
  const staff = await user('robot-staff'), alice = await user('robot-alice'), bob = await user('robot-bob')
  await db.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [staff.id]) })
  const call = (actor, method, url, payload, contentType) => app.inject({ method, url, payload,
    headers: { ...actor.headers, ...(contentType ? { 'content-type': contentType } : {}) } })
  const roomA = (await call(alice, 'POST', '/api/v1/rooms', { name: 'A room' })).json().room
  const roomA2 = (await call(alice, 'POST', '/api/v1/rooms', { name: 'A second room' })).json().room
  const roomB = (await call(bob, 'POST', '/api/v1/rooms', { name: 'B room' })).json().room
  for (const owner of [alice, bob]) {
    const grant = await call(staff, 'PUT', `/api/v1/admin/customers/${owner.tenantId}/service-access`, { byokEnabled: true })
    assert.equal(grant.statusCode, 200, grant.body)
  }
  async function createAsset(owner, room) {
    const assetId = randomUUID()
    await db.withTenant(owner.tenantId, async tx => {
      await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
        VALUES($1,$2,'tone.mp3','audio/mpeg',16000,1,396,$3)`, [assetId, owner.tenantId, validMp3])
      await tx.query('INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)', [owner.tenantId, room.id, assetId])
    })
    return { id: assetId }
  }
  const assetA = await createAsset(alice, roomA)
  const assetA2 = await createAsset(alice, roomA2)
  const assetBob = await createAsset(bob, roomB)
  for (const [room, asset] of [[roomA, assetA], [roomA2, assetA2], [roomB, assetBob]]) {
    const program = (await call(room === roomB ? bob : alice, 'GET', `/api/v1/rooms/${room.id}/program`)).json().program
    const response = await call(room === roomB ? bob : alice, 'PUT', `/api/v1/rooms/${room.id}/program`, {
      revision: program.revision, stationarySpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [asset.id] },
    })
    assert.equal(response.statusCode, 200, response.body)
  }
  return { app, db, vault, staff, alice, bob, roomA, roomA2, roomB, assetA, assetA2, assetBob, call, prepareAudio }
}

test('robot audio validator accepts only bounded complete mono 16 kHz MPEG-2 Layer III', async () => {
  const metadata = await validateRobotMp3(validMp3)
  assert.equal(metadata.sampleRate, 16000)
  assert.equal(metadata.channels, 1)
  assert.ok(metadata.durationMs > 0)

  for (const bad of [
    Buffer.alloc(0), Buffer.from('<html>not mp3</html>'),
    validMp3.subarray(0, validMp3.length - 1), Buffer.concat([validMp3, Buffer.from('junk')]),
    Buffer.alloc(8 * 1024 * 1024 + 1),
  ]) await assert.rejects(validateRobotMp3(bad), { message: 'ROBOT_AUDIO_INVALID_MP3' })
})

test('robot audio validation observes an already cancelled request', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(validateRobotMp3(validMp3, { signal: controller.signal }), error => error.name === 'AbortError')
})

test('archived generated speech is corrected consistently for download, range, signed and robot playback while upload bytes are preserved', async t => {
  const x = await setup(t)
  const tenantId = x.alice.tenantId, roomId = x.roomA.id
  const original = generatedFixture(), expected = await correctGeneratedAudioOnset(original)
  assert.notDeepEqual(expected, original)
  const archived = await saveStationaryAudio(x.db, { tenantId, roomId, planId: randomUUID(),
    iteration: 1, bytes: original, durationMs: 1200 })
  await x.db.withTenant(tenantId, tx => tx.query('UPDATE audio_assets SET bytes=$1 WHERE tenant_id=$2 AND id=$3', [original, tenantId, x.assetA.id]))
  for (const [assetId, target] of [[x.assetA.id, original], [archived.assetId, expected]]) {
    const path = `/api/v1/rooms/${roomId}/assets/${assetId}`
    const download = await x.call(x.alice, 'GET', path + '/download')
    assert.equal(download.statusCode, 200)
    assert.deepEqual(download.rawPayload, target)
    const range = await x.app.inject({ url: path + '/content', headers: { ...x.alice.headers, range: 'bytes=0-2047' } })
    assert.equal(range.statusCode, 206)
    assert.deepEqual(range.rawPayload, target.subarray(0, 2048))
    const signed = await x.call(x.alice, 'POST', `/api/v1/assets/${assetId}/playback-url`, {})
    const signedUrl = new URL(signed.json().url)
    assert.deepEqual((await x.app.inject(signedUrl.pathname + signedUrl.search)).rawPayload, target)
    const programUrl = `/api/v1/rooms/${roomId}/program`
    const { revision } = (await x.call(x.alice, 'GET', programUrl)).json().program
    const selected = await x.call(x.alice, 'PUT', programUrl, { revision,
      stationarySpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [assetId] } })
    assert.equal(selected.statusCode, 200, selected.body)
    const prepared = await x.prepareAudio({ tenantId, roomId, source: 'stationary' })
    const robotUrl = new URL(prepared.url)
    assert.deepEqual((await x.app.inject(robotUrl.pathname + robotUrl.search)).rawPayload, target)
  }
  const stored = await x.db.withTenant(tenantId, tx => tx.query('SELECT bytes FROM audio_assets WHERE tenant_id=$1 AND id=$2', [tenantId, archived.assetId]))
  assert.deepEqual(Buffer.from(stored.rows[0].bytes), original)
})

test('stationary robot MP3 preparation skips legacy sentences in shuffle and honors explicit repeat-one', async t => {
  const x = await setup(t)
  const tenantId = x.alice.tenantId, roomId = x.roomA.id, legacy = randomUUID()
  const legacyBytes = generatedFixture(), name = '定点讲解-历史-第7轮-第1句.mp3'
  await x.db.withTenant(tenantId, async tx => {
    await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes,stationary_tts_key,stationary_room_id)
      VALUES($1,$2,$3,'audio/mpeg',16000,1,1200,$4,$5,$6)`, [legacy, tenantId, name, legacyBytes, 'a'.repeat(64), roomId])
    await tx.query('INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)', [tenantId, roomId, legacy])
    await tx.query('UPDATE audio_assets SET name=$1 WHERE tenant_id=$2 AND id=$3', [name, tenantId, x.assetA.id])
  })
  const url = `/api/v1/rooms/${roomId}/program`
  async function select(playbackMode, audioAssetIds) {
    const { revision } = (await x.call(x.alice, 'GET', url)).json().program
    const updated = await x.call(x.alice, 'PUT', url, { revision, stationarySpeech: { route: 'mp3', playbackMode, audioAssetIds } })
    assert.equal(updated.statusCode, 200, updated.body)
  }
  const prepare = () => x.prepareAudio({ tenantId, roomId, source: 'stationary' })
  async function readPrepared() {
    const media = new URL((await prepare()).url)
    const result = await x.app.inject(media.pathname + media.search)
    assert.equal(result.statusCode, 200, result.body)
    return result.rawPayload
  }
  await select('shuffle', [legacy])
  await assert.rejects(prepare)
  await select('shuffle', [legacy, x.assetA.id])
  assert.deepEqual(await readPrepared(), validMp3)
  await select('repeat-one', [legacy, x.assetA.id])
  assert.deepEqual(await readPrepared(), await correctGeneratedAudioOnset(legacyBytes))
})

function frame(event, payload, audio = false) {
  const content = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))
  const header = Buffer.alloc(16)
  header.set([0x11, audio ? 0xb4 : 0x94, audio ? 0 : 0x10, 0])
  header.writeInt32BE(event, 4); header.writeUInt32BE(0, 8); header.writeUInt32BE(content.length, 12)
  return Buffer.concat([header, content])
}

test('robot TTS requests 16 kHz MP3 while standalone previews retain 24 kHz default', async () => {
  const instances = []
  class Socket extends EventEmitter {
    constructor(_url, options) { super(); this.options = options; instances.push(this); queueMicrotask(() => this.emit('open')) }
    send(data, callback) {
      this.request = JSON.parse(data.subarray(8).toString()); callback?.()
      queueMicrotask(() => {
        this.emit('message', frame(V3_EVENTS.TTS_RESPONSE, validMp3, true))
        this.emit('message', frame(V3_EVENTS.SESSION_FINISHED, { status_code: 20000000 }))
      })
    }
    terminate() {}
  }
  const options = { profile: { voice: 'fixture', connection_options: {} }, secrets: { ttsKey: 'key' }, text: '测试', WebSocketImpl: Socket }
  const robotAudio = await synthesizePreview({ ...options, sampleRate: 16000 })
  assert.equal(robotAudio.mime, 'audio/mpeg')
  assert.equal(instances[0].request.req_params.audio_params.sample_rate, 16000)
  await synthesizePreview(options)
  assert.equal(instances[1].request.req_params.audio_params.sample_rate, 24000)
})

test('a full queue retains twelve files until dispatch or cancellation and grants each URL its full lifetime', async t => {
  let now = Date.now()
  const x = await setup(t, { now: () => now })
  const scope = { tenantId: x.alice.tenantId, roomId: x.roomA.id, source: 'stationary', deferPublication: true }
  const queued = []
  for (let index = 0; index < 12; index++) {
    const controller = new AbortController()
    const audio = await x.prepareAudio({ ...scope, signal: controller.signal })
    assert.equal(audio.url, undefined)
    assert.equal(audio.deviceUrl, undefined)
    queued.push({ controller, audio })
  }
  now += 11 * 60 * 1000
  const controller = new AbortController()
  await assert.rejects(x.prepareAudio({ ...scope, signal: controller.signal }), { message: 'ROBOT_AUDIO_CAPACITY' })
  queued[0].controller.abort()
  assert.throws(() => queued[0].audio.publishForPlayback(), { message: 'ROBOT_AUDIO_CANCELLED' })
  const replacement = await x.prepareAudio({ ...scope, signal: controller.signal })
  const issued = replacement.publishForPlayback()
  assert.equal(issued.expiresAt, now + 10 * 60 * 1000)
  const url = new URL(issued.url)
  const device = new URL(issued.deviceUrl)
  assert.equal(device.origin, origin)
  assert.equal(device.search, '')
  assert.match(device.pathname, /^\/robot-media\/[A-Za-z0-9_-]{32}\.mp3$/)
  assert.deepEqual((await x.app.inject(device.pathname)).rawPayload, validMp3)
  assert.deepEqual((await x.app.inject(url.pathname + url.search)).rawPayload, validMp3)
  await issued.validateForPlayback()
  controller.abort()
  assert.equal((await x.app.inject(url.pathname + url.search)).statusCode, 404)
  assert.equal((await x.app.inject(device.pathname)).statusCode, 404)
})

test('signed HEAD offers one short MP3 path sharing access flags, validity and lifetime', async t => {
  let now = Date.now()
  const x = await setup(t, { now: () => now })
  const scope = { tenantId: x.alice.tenantId, roomId: x.roomA.id, source: 'stationary' }
  const header = 'x-livecast-device-path'
  const prepare = async options => {
    const audio = await x.prepareAudio({ ...scope, ...options })
    const signed = new URL(audio.url)
    const url = signed.pathname + signed.search
    const invalidHead = await x.app.inject({ method: 'HEAD', url, headers: { range: 'bytes=999999-' } })
    assert.equal(invalidHead.statusCode, 416)
    assert.equal(invalidHead.headers[header], undefined)
    const unsigned = await x.app.inject({ method: 'HEAD', url: signed.pathname })
    assert.equal(unsigned.statusCode, 404)
    assert.equal(unsigned.headers[header], undefined)
    assert.deepEqual(audio.mediaAccess, { head: false, get: false })
    const head = await x.app.inject({ method: 'HEAD', url })
    assert.equal(head.statusCode, 200)
    assert.equal(head.rawPayload.length, 0)
    const path = head.headers[header]
    assert.match(path, /^\/robot-media\/[A-Za-z0-9_-]{32}\.mp3$/)
    assert.equal(audio.deviceUrl, origin + path)
    assert.equal((await x.app.inject({ method: 'HEAD', url })).headers[header], path)
    assert.deepEqual(audio.mediaAccess, { head: true, get: false })
    return { audio, url, path }
  }
  const cancellation = new AbortController()
  const active = await prepare({ signal: cancellation.signal })
  assert.equal((await x.app.inject(active.path + '?room=' + x.roomA2.id)).statusCode, 404)
  assert.equal((await x.app.inject({ url: active.path, headers: { range: 'bytes=999999-' } })).statusCode, 416)
  assert.deepEqual(active.audio.mediaAccess, { head: true, get: false })
  const slice = await x.app.inject({ url: active.path, headers: { range: 'bytes=0-15' } })
  assert.equal(slice.statusCode, 206)
  assert.equal(slice.headers['content-range'], `bytes 0-15/${validMp3.length}`)
  assert.deepEqual(slice.rawPayload, validMp3.subarray(0, 16))
  assert.deepEqual(active.audio.mediaAccess, { head: true, get: true })
  cancellation.abort()
  for (const url of [active.url, active.path]) assert.equal((await x.app.inject(url)).statusCode, 404)

  let current = true
  const replaced = await prepare({ isCurrent: () => current })
  current = false
  assert.equal((await x.app.inject(replaced.path)).statusCode, 404)
  assert.equal(replaced.audio.mediaAccess.get, false)

  const expired = await prepare()
  now = expired.audio.expiresAt
  for (const url of [expired.url, expired.path]) assert.equal((await x.app.inject(url)).statusCode, 404)
  assert.equal(expired.audio.mediaAccess.get, false)

  const deleted = await prepare()
  assert.equal((await x.call(x.alice, 'DELETE', `/api/v1/rooms/${x.roomA.id}`)).statusCode, 200)
  assert.equal((await x.app.inject(deleted.path)).statusCode, 404)
  assert.equal(deleted.audio.mediaAccess.get, false)
})

test('robot media URLs are signed, room-scoped, range-capable, and reject cross-room assets', async t => {
  const x = await setup(t)
  const prepared = await x.prepareAudio({ tenantId: x.alice.tenantId, roomId: x.roomA.id, source: 'stationary' })
  assert.equal(prepared.sampleRate, 16000); assert.equal(prepared.channels, 1)
  const parsed = new URL(prepared.url)
  assert.equal(parsed.origin, origin)
  assert.equal(Number(parsed.searchParams.get('expires')), prepared.expiresAt)
  assert.ok(prepared.expiresAt > Date.now() && prepared.expiresAt <= Date.now() + 10 * 60 * 1000)
  const response = await x.app.inject({ url: parsed.pathname + parsed.search, headers: { range: 'bytes=0-15' } })
  assert.equal(response.statusCode, 206)
  assert.equal(response.headers['content-range'], `bytes 0-15/${validMp3.length}`)
  assert.deepEqual(response.rawPayload, validMp3.subarray(0, 16))
  assert.equal(response.headers['cache-control'], 'private, no-store')
  const full = await x.app.inject(parsed.pathname + parsed.search)
  assert.equal(full.statusCode, 200); assert.deepEqual(full.rawPayload, validMp3)
  const badRange = await x.app.inject({ url: parsed.pathname + parsed.search, headers: { range: 'bytes=999999-' } })
  assert.equal(badRange.statusCode, 416); assert.equal(badRange.headers['content-range'], `bytes */${validMp3.length}`)
  const suffix = await x.app.inject({ url: parsed.pathname + parsed.search, headers: { range: 'bytes=-8' } })
  assert.equal(suffix.statusCode, 206); assert.deepEqual(suffix.rawPayload, validMp3.subarray(-8))
  const open = await x.app.inject({ url: parsed.pathname + parsed.search, headers: { range: `bytes=${validMp3.length - 8}-` } })
  assert.equal(open.statusCode, 206); assert.deepEqual(open.rawPayload, validMp3.subarray(-8))
  const malformed = await x.app.inject({ url: parsed.pathname + parsed.search, headers: { range: 'bytes=0-2,4-6' } })
  assert.equal(malformed.statusCode, 416)

  for (const mutate of [
    url => url.searchParams.set('room', x.roomA2.id),
    url => url.searchParams.set('tenant', x.bob.tenantId),
    url => url.searchParams.set('signature', '0'.repeat(64)),
    url => url.searchParams.delete('signature'),
    url => url.searchParams.set('expires', String(Date.now() + 86400000)),
  ]) {
    const tampered = new URL(prepared.url); mutate(tampered)
    assert.equal((await x.app.inject(tampered.pathname + tampered.search)).statusCode, 404)
  }
  const otherTenantUrl = await x.prepareAudio({ tenantId: x.bob.tenantId, roomId: x.roomB.id, source: 'stationary' })
  const otherTenant = new URL(otherTenantUrl.url)
  assert.equal((await x.app.inject(otherTenant.pathname + otherTenant.search)).statusCode, 200)
  otherTenant.searchParams.set('room', x.roomA.id)
  assert.equal((await x.app.inject(otherTenant.pathname + otherTenant.search)).statusCode, 404)
})

async function configureStationaryTts(x) {
  const { tenantId } = x.alice, roomId = x.roomA.id, base = `/api/v1/rooms/${roomId}`
  await x.db.withTenant(tenantId, async tx => {
    const secrets = x.vault.seal({ doubaoKey: 'fixture-key' }, tenantId, setSecretScope(roomId, 'cruise'))
    await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,model,credentials_encrypted)
      VALUES($1,$2,'cruise','fixture',$3) ON CONFLICT(tenant_id,room_id,kind) DO UPDATE
      SET model=EXCLUDED.model,credentials_encrypted=EXCLUDED.credentials_encrypted`, [tenantId,roomId,secrets])
  })
  const { program } = (await x.call(x.alice, 'GET', base + '/program')).json()
  const saved = await x.call(x.alice, 'PUT', base + '/program', { revision: program.revision,
    stationaryText: '两句讲解', stationarySpeech: { ...program.stationarySpeech, route: 'tts' } })
  assert.equal(saved.statusCode, 200, saved.body)
  return { tenantId, roomId, base, saved }
}

test('prepared sentence cues are immutable validated timestamps for one complete final MP3', async t => {
  const { durationMs } = await validateRobotMp3(validMp3)
  let cues
  const requests = []
  // This test varies the provider's cue output while keeping the text identical;
  // caching would serve the first cue list back, so it runs without one.
  const x = await setup(t, { preparedCache: null, synthesize: async ({ text }) => {
    requests.push(text)
    return { mime: 'audio/mpeg', bytes: validMp3, sentenceEndMs: cues }
  } })
  const scope = { tenantId: x.alice.tenantId, roomId: x.roomA.id, source: 'manual', text: '第一句。第二句！' }
  const uploaded = await x.prepareAudio({ ...scope, source: 'stationary' })
  assert.deepEqual(uploaded.sentenceEndMs, [])
  const invalidCues = [undefined, null, '100', [0], [-1], [1.5], ['100'], [100, 100], [200, 100],
    [durationMs + 1], [NaN], [Infinity], [100, , 200]]
  for (const value of invalidCues) {
    cues = value
    const cancellation = new AbortController()
    const prepared = await x.prepareAudio({ ...scope, signal: cancellation.signal })
    assert.deepEqual(prepared.sentenceEndMs, [])
    cancellation.abort()
  }
  cues = [100, 200, durationMs]
  const prepared = await x.prepareAudio(scope)
  assert.deepEqual(prepared.sentenceEndMs, [100, 200, durationMs])
  assert.notEqual(prepared.sentenceEndMs, cues)
  cues[0] = 1
  assert.deepEqual(prepared.sentenceEndMs, [100, 200, durationMs])
  assert.ok(Object.isFrozen(prepared.sentenceEndMs))
  const media = new URL(prepared.url)
  assert.deepEqual((await x.app.inject(media.pathname + media.search)).rawPayload, validMp3)
  assert.deepEqual(requests, Array(invalidCues.length + 1).fill(scope.text))
})

test('stationary sentence cues survive refresh only with their exact archived audio bytes', async t => {
  let syntheses = 0
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: '第一句。第二句。' } }] }),
    synthesize: async () => { syntheses++; return { mime: 'audio/mpeg', bytes: validMp3, sentenceEndMs: [100, 200] } },
  })
  const { tenantId, roomId } = await configureStationaryTts(x)
  const scope = { tenantId, roomId, source: 'stationary' }
  const first = await x.prepareAudio(scope)
  // Runtime object spreads retain the private association, but JSON cannot
  // disclose or restore it for legacy archived/uploaded recordings.
  const refreshed = await x.prepareAudio({ ...scope, stationaryPlan: { ...first.stationaryPlan } })
  assert.deepEqual(refreshed.sentenceEndMs, [100, 200])
  assert.equal(refreshed.archive.assetId, first.archive.assetId)
  assert.notEqual(refreshed.url, first.url)
  assert.doesNotMatch(JSON.stringify(refreshed.stationaryPlan), /sentenceEndMs|digest|sentenceCueBinding/)
  const unbound = await x.prepareAudio({ ...scope, stationaryPlan: JSON.parse(JSON.stringify(first.stationaryPlan)) })
  assert.deepEqual(unbound.sentenceEndMs, [])

  // A valid ID3v1 tag changes the file hash without changing its frame duration.
  const tag = Buffer.alloc(128)
  tag.write('TAG')
  const changedBytes = Buffer.concat([validMp3, tag])
  assert.equal((await validateRobotMp3(changedBytes)).durationMs, first.durationMs)
  await x.db.withTenant(tenantId, tx => tx.query('UPDATE audio_assets SET bytes=$1 WHERE tenant_id=$2 AND id=$3',
    [changedBytes, tenantId, first.archive.assetId]))
  const changed = await x.prepareAudio({ ...scope, stationaryPlan: refreshed.stationaryPlan })
  assert.deepEqual(changed.sentenceEndMs, [])
  const media = new URL(changed.url)
  assert.deepEqual((await x.app.inject(media.pathname + media.search)).rawPayload, changedBytes)
  assert.equal(syntheses, 1)
})

test('one TTS request contains the whole rewrite with barrage off or on, including paragraphs and long sentences', async t => {
  const script = '大家好！欢迎来到展厅。请大家往这边看。\n\n' + '这件展品来自哪里？'.repeat(64) + '\n接下来请跟我走。'
  const requests = []
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: script } }] }),
    synthesize: async ({ text }) => { requests.push(text); return { mime: 'audio/mpeg', bytes: validMp3 } },
  }, { withBarrage: true })
  const { tenantId, roomId, base } = await configureStationaryTts(x)
  assert.equal((await x.call(x.alice, 'PATCH', base, { liveUrl: 'https://live.douyin.com/123456' })).statusCode, 200)
  const scope = { tenantId, roomId, source: 'stationary' }
  const first = await x.prepareAudio(scope)
  assert.equal(first.stationaryPlan.text, script)
  assert.equal((await x.call(x.alice, 'POST', base + '/barrage/start', {})).statusCode, 200)
  const second = await x.prepareAudio({ ...scope, iteration: 2 })
  assert.equal(second.stationaryPlan.text, script)
  assert.equal((await x.call(x.alice, 'POST', base + '/barrage/stop', {})).statusCode, 200)
  await x.prepareAudio({ ...scope, iteration: 3 })
  // The same text with the same voice is synthesised once and reused, so three
  // rounds cost one provider request instead of three.
  assert.deepEqual(requests, [script])
})

test('stationary TTS archives one downloadable MP3 per rewrite in the active group and reuses it on URL refresh', async t => {
  let bytes = validMp3
  const synthesized = []
  const scripts = ['第一句。\n第二句。\n\n第三句请大家往这边看。', '下一轮换个角度。\n请大家看看背面的纹样。']
  let rewrites = 0
  const x = await setup(t, {
    // Each rewrite must reach the provider; caching would answer the second one.
    preparedCache: null,
    fetchImpl: async () => Response.json({ choices: [{ message: { content: scripts[Math.min(rewrites++, 1)] } }] }),
    synthesize: async ({ text }) => { synthesized.push(text); return { mime: 'audio/mpeg', bytes } },
  })
  const { tenantId, roomId, base, saved } = await configureStationaryTts(x)
  const group = { id: randomUUID(), name: '展厅二', text: '参观展品。' }
  const before = saved.json().program
  const changed = await x.call(x.alice, 'PUT', base + '/program', { revision: before.revision,
    stationaryGroups: [...before.stationaryGroups, group], activeStationaryGroupId: group.id })
  assert.equal(changed.statusCode, 200, changed.body)
  const program = changed.json().program
  const scope = { tenantId, roomId, source: 'stationary' }
  const first = await x.prepareAudio(scope)
  const ahead = { ...scope, iteration: 2, previousText: first.stationaryPlan.text, speculative: true }
  const second = await x.prepareAudio(ahead)
  await second.validateForPlayback()
  assert.ok(first.archive.assetId)
  assert.notEqual(first.archive.assetId, second.archive.assetId)
  const refreshed = await x.prepareAudio({ ...ahead, stationaryPlan: second.stationaryPlan })
  assert.equal(refreshed.archive.assetId, second.archive.assetId)
  assert.notEqual(refreshed.url, second.url)
  assert.equal(rewrites, 2)
  assert.deepEqual(synthesized, scripts)
  const readLibrary = async () => (await x.call(x.alice, 'GET', base + '/assets')).json().assets
  const generated = (await readLibrary()).filter(asset => asset.source === 'stationary-tts')
  assert.equal(generated.length, 2)
  for (const [index, prepared] of [first, second].entries()) {
    const asset = generated.find(item => item.id === prepared.archive.assetId)
    assert.ok(asset.name.endsWith(`-第${index + 1}轮.mp3`))
    assert.equal(asset.stationaryGroupId, group.id)
    assert.equal(asset.size, bytes.length)
    assert.equal(asset.durationMs, prepared.durationMs)
  }
  assert.deepEqual((await x.call(x.alice, 'GET', base + '/program')).json().program, program)

  const path = `/assets/${second.archive.assetId}/download`
  for (const [user, prefix] of [[x.alice, base], [x.staff, `/api/v1/admin/customers/${tenantId}/sets/${roomId}`]]) {
    const response = await x.call(user, 'GET', prefix + path)
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.rawPayload, validMp3)
    assert.match(response.headers['content-disposition'], /^attachment;.*filename\*=UTF-8''/)
    assert.equal(response.headers['cache-control'], 'private, no-store')
  }
  assert.equal((await x.app.inject(base + path)).statusCode, 401)
  assert.equal((await x.call(x.bob, 'GET', base + path)).statusCode, 404)
  assert.equal((await x.call(x.alice, 'GET', `/api/v1/rooms/${x.roomA2.id}` + path)).statusCode, 404)
  assert.equal((await x.call(x.bob, 'GET', `/api/v1/admin/customers/${tenantId}/sets/${roomId}` + path)).statusCode, 403)

  bytes = Buffer.from('invalid')
  await assert.rejects(x.prepareAudio({ ...scope, iteration: 3 }))
  assert.equal((await readLibrary()).length, 3)
  const replay = await x.call(x.alice, 'PUT', base + '/program', { revision: program.revision,
    stationarySpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [second.archive.assetId] } })
  assert.equal(replay.statusCode, 200)
  assert.equal((await x.prepareAudio(scope)).route, 'mp3')
  assert.equal((await readLibrary()).length, 3)
  for (const [room, status] of [[x.roomA, 200], [x.roomA2, 404]]) {
    const points = `/api/v1/rooms/${room.id}/points`
    const point = (await x.call(x.alice, 'POST', points, { name: '讲解点' })).json().point
    assert.equal((await x.call(x.alice, 'PUT', `${points}/${point.id}/audio`, { assetId: second.archive.assetId })).statusCode, status)
  }
  assert.equal((await x.call(x.alice, 'DELETE', base)).statusCode, 200)
  for (const id of [first.archive.assetId, second.archive.assetId]) {
    assert.equal((await x.call(x.alice, 'GET', `/api/v1/assets/${id}/content`)).statusCode, 404)
  }
  assert.equal((await x.call(x.alice, 'GET', `/api/v1/assets/${x.assetA.id}/content`)).statusCode, 200)
})

test('room archive preserves selected, point, uploaded and other-room assets while enforcing tenant capacity', async t => {
  const x = await setup(t)
  const { tenantId } = x.alice, roomId = x.roomA.id
  const save = (override = {}) => saveStationaryAudio(x.db, { tenantId, roomId, planId: randomUUID(),
    iteration: 1, bytes: validMp3, durationMs: 396, ...override })
  const otherRoom = await save({ roomId: x.roomA2.id })
  const selected = await save(), point = await save(), oldest = await save()
  const base = `/api/v1/rooms/${roomId}`
  const { program } = (await x.call(x.alice, 'GET', base + '/program')).json()
  assert.equal((await x.call(x.alice, 'PUT', base + '/program', { revision: program.revision,
    stationarySpeech: { ...program.stationarySpeech, audioAssetIds: [selected.assetId] } })).statusCode, 200)
  await x.db.withTenant(tenantId, async tx => {
    await tx.query(`INSERT INTO points(id,tenant_id,room_id,name,audio_asset_id) VALUES($1,$2,$3,'linked',$4)`,
      [randomUUID(), tenantId, roomId, point.assetId])
    await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
      SELECT gen_random_uuid(),$1,'keep.mp3','audio/mpeg',16000,1,396,$2 FROM generate_series(1,94)`, [tenantId,validMp3])
  })
  // Already validated live audio supports 8 MiB and ten minutes. The old
  // upload-only checks remain active for rows without a generated key.
  const long = { durationMs: 600000, bytes: Buffer.alloc(5 * 1024 * 1024 + 1) }
  const latest = await save(long)
  assert.ok(latest.assetId)
  const remaining = (await x.db.withTenant(tenantId, tx => tx.query('SELECT id FROM audio_assets WHERE tenant_id=$1', [tenantId]))).rows.map(r => r.id)
  assert.equal(remaining.length, 100)
  assert.ok(!remaining.includes(oldest.assetId))
  for (const id of [otherRoom.assetId, selected.assetId, point.assetId, x.assetA.id, x.assetA2.id]) assert.ok(remaining.includes(id))
  await assert.rejects(x.db.withTenant(tenantId, tx => tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
    VALUES($1,$2,'too-long.mp3','audio/mpeg',16000,1,$3,$4)`, [randomUUID(),tenantId,long.durationMs,long.bytes])))
  await x.db.withTenant(tenantId, tx => tx.query(`INSERT INTO points(id,tenant_id,room_id,name,audio_asset_id)
    VALUES($1,$2,$3,'also linked',$4)`, [randomUUID(),tenantId,roomId,latest.assetId]))
  assert.deepEqual(await save(), { warning: 'ROOM_AUDIO_POOL_FULL' })
})

test('board MP3 preparation reads the chosen group while the website uses TTS and validates again before dispatch', async t => {
  let providerCalls = 0
  const forbidden = () => { providerCalls++; throw new Error('unexpected provider') }
  const x = await setup(t, { fetchImpl: forbidden, synthesize: forbidden })
  const tenantId = x.alice.tenantId, roomId = x.roomA.id
  const scoped = { tenantId, roomId, pointId: roomId, source: 'shortcut' }
  const saved = await saveStationaryAudio(x.db, { tenantId, roomId, planId: randomUUID(),
    iteration: 1, bytes: validMp3, durationMs: 396 })
  const url = '/api/v1/rooms/' + roomId + '/program'
  const { revision } = (await x.call(x.alice, 'GET', url)).json().program
  assert.equal((await x.call(x.alice, 'PUT', url, { revision,
    stationarySpeech: { route: 'tts', playbackMode: 'repeat-one', audioAssetIds: [x.assetA.id] } })).statusCode, 200)
  const prepared = await x.prepareAudio({ ...scoped, shortcutAssetId: saved.assetId })
  await prepared.validateForPlayback()
  const media = new URL(prepared.url)
  assert.deepEqual((await x.app.inject(media.pathname + media.search)).rawPayload, validMp3)
  for (const invalid of [
    { shortcutAssetId: x.assetA.id },
    { shortcutAssetId: saved.assetId, pointId: randomUUID() },
    { shortcutAssetId: saved.assetId, roomId: x.roomA2.id },
    { shortcutAssetId: saved.assetId, tenantId: x.bob.tenantId },
  ]) await assert.rejects(x.prepareAudio({ ...scoped, ...invalid }))
  await x.db.withTenant(tenantId, tx => tx.query('DELETE FROM room_audio_assets WHERE tenant_id=$1 AND room_id=$2 AND asset_id=$3',
    [tenantId, roomId, saved.assetId]))
  await assert.rejects(prepared.validateForPlayback())
  assert.equal(providerCalls, 0)
})

test('a room speed reaches synthesis so the provider re-times the audio', async t => {
  const rates = []
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: '第一句。第二句。' } }] }),
    synthesize: async ({ speechRate }) => { rates.push(speechRate); return { mime: 'audio/mpeg', bytes: validMp3, sentenceEndMs: [100, 200] } },
  })
  const { tenantId, roomId } = await configureStationaryTts(x)
  await x.prepareAudio({ tenantId, roomId, source: 'stationary' })
  assert.deepEqual(rates, [0])
  // The speed is a program field, so changing it changes the round fingerprint
  // and the next round is synthesized again at the new pace.
  await x.db.withTenant(tenantId, tx => tx.query(
    'INSERT INTO room_programs(tenant_id,room_id,speech_speed) VALUES($1,$2,80) ON CONFLICT(tenant_id,room_id) DO UPDATE SET speech_speed=80',
    [tenantId, roomId]))
  await x.prepareAudio({ tenantId, roomId, source: 'stationary' })
  assert.deepEqual(rates, [0, -23])
})

test('stationary playback validation and next rounds survive barrage rules and document replacement', async t => {
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: '欢迎大家看看展品。' } }] }),
    synthesize: async () => ({ mime: 'audio/mpeg', bytes: validMp3 }),
  }, { withDocuments: true })
  const { tenantId, roomId, base } = await configureStationaryTts(x)
  const scope = { tenantId, roomId, source: 'stationary', speculative: true }
  const first = await x.prepareAudio(scope)
  const fingerprint = first.stationaryPlan.fingerprint
  async function verifyUnchanged() {
    await first.validateForPlayback()
    const next = await x.prepareAudio({ ...scope, iteration: 2, configurationFingerprint: fingerprint })
    assert.equal(next.stationaryPlan.fingerprint, fingerprint)
  }
  for (const change of [
    { barrageNamed: false },
    { barrageReplyRules: { intervalMinutes: 1, limit: 2, honorAbove: 10, fanAbove: null } },
    { barrageKnowledge: '只回答展品相关问题。' },
  ]) {
    const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
    const saved = await x.call(x.alice, 'PUT', base + '/program', { revision, ...change })
    assert.equal(saved.statusCode, 200, saved.body)
    await verifyUnchanged()
  }
  for (const body of ['展品来自本馆。', '展品现已重新布置。']) {
    const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
    const boundary = `AudioDocument-${randomUUID()}`
    const upload = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="facts.txt"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n--${boundary}--\r\n`)
    const saved = await x.call(x.alice, 'POST', base + `/barrage-knowledge?revision=${revision}`, upload,
      `multipart/form-data; boundary=${boundary}`)
    assert.equal(saved.statusCode, 201, saved.body)
    await verifyUnchanged()
  }
  const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
  const removed = await x.call(x.alice, 'DELETE', base + '/barrage-knowledge', { revision })
  assert.equal(removed.statusCode, 200, removed.body)
  await verifyUnchanged()
})

test('stationary playback validation still rejects its own material, mode and speed changes', async t => {
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: '欢迎大家看看展品。' } }] }),
    synthesize: async () => ({ mime: 'audio/mpeg', bytes: validMp3 }),
  })
  const { tenantId, roomId, base } = await configureStationaryTts(x)
  const scope = { tenantId, roomId, source: 'stationary', speculative: true }
  for (const change of [{ stationaryText: '展品已有新的资料。' }, { mode: 'stationary' }, { speechSpeed: 90 }]) {
    const audio = await x.prepareAudio(scope)
    if (change.speechSpeed) {
      await x.db.withTenant(tenantId, tx => tx.query('UPDATE room_programs SET speech_speed=$3 WHERE tenant_id=$1 AND room_id=$2',
        [tenantId, roomId, change.speechSpeed]))
    } else {
      const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
      const saved = await x.call(x.alice, 'PUT', base + '/program', { revision, ...change })
      assert.equal(saved.statusCode, 200, saved.body)
    }
    await assert.rejects(audio.validateForPlayback(), { message: 'ROBOT_AUDIO_CANCELLED' })
    await assert.rejects(x.prepareAudio({ ...scope, iteration: 2, configurationFingerprint: audio.stationaryPlan.fingerprint }),
      { message: 'ROBOT_AUDIO_CANCELLED' })
  }
})

async function configureBarrageAudio(x) {
  const { tenantId } = x.alice, roomId = x.roomA.id, base = `/api/v1/rooms/${roomId}`
  await x.db.withTenant(tenantId, async tx => {
    const secrets = x.vault.seal({ doubaoKey: 'fixture-key' }, tenantId, setSecretScope(roomId, 'barrage'))
    await tx.query(`INSERT INTO room_speech_profiles(tenant_id,room_id,kind,model,credentials_encrypted)
      VALUES($1,$2,'barrage','fixture',$3) ON CONFLICT(tenant_id,room_id,kind) DO UPDATE
      SET model=EXCLUDED.model,credentials_encrypted=EXCLUDED.credentials_encrypted`, [tenantId, roomId, secrets])
  })
  return { tenantId, roomId, base }
}
const barrageProviders = {
  fetchImpl: async (_url, options) => {
    const user = JSON.parse(options.body).messages[1].content
    return Response.json({ choices: [{ message: { content: user.includes('"knowledge"') ? '欢迎看看展品。' : '{"reply":true}' } }] })
  },
  synthesize: async () => ({ mime: 'audio/mpeg', bytes: validMp3 }),
}

test('prepared barrage audio survives stationary material, group, speech and unused transition changes', async t => {
  const x = await setup(t, barrageProviders)
  const { tenantId, roomId, base } = await configureBarrageAudio(x)
  const audio = await x.prepareAudio({ tenantId, roomId, source: 'barrage', text: '介绍一下展品。', speculative: true })
  const program = (await x.call(x.alice, 'GET', base + '/program')).json().program
  const group = { id: randomUUID(), name: '第二展厅', text: '这里展示另一件展品。' }
  for (const change of [
    { stationaryText: '展品已有新的资料。' },
    { stationaryGroups: [...program.stationaryGroups, group], activeStationaryGroupId: group.id },
    { stationarySpeech: { route: 'tts', playbackMode: 'shuffle', audioAssetIds: [] } },
    { tourTransitSpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [x.assetA.id] } },
  ]) {
    const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
    const saved = await x.call(x.alice, 'PUT', base + '/program', { revision, ...change })
    assert.equal(saved.statusCode, 200, saved.body)
    await audio.validateForPlayback()
  }
})

test('prepared barrage audio still rejects its own knowledge, naming, mode and speed changes', async t => {
  const x = await setup(t, barrageProviders)
  const { tenantId, roomId, base } = await configureBarrageAudio(x)
  for (const change of [{ barrageKnowledge: '展品来自本馆。' }, { barrageNamed: false }, { mode: 'stationary' }, { speechSpeed: 90 }]) {
    const audio = await x.prepareAudio({ tenantId, roomId, source: 'barrage', text: '介绍一下展品。', speculative: true })
    if (change.speechSpeed) {
      await x.db.withTenant(tenantId, tx => tx.query('UPDATE room_programs SET speech_speed=$3 WHERE tenant_id=$1 AND room_id=$2',
        [tenantId, roomId, change.speechSpeed]))
    } else {
      const { revision } = (await x.call(x.alice, 'GET', base + '/program')).json().program
      const saved = await x.call(x.alice, 'PUT', base + '/program', { revision, ...change })
      assert.equal(saved.statusCode, 200, saved.body)
    }
    await assert.rejects(audio.validateForPlayback(), { message: 'ROBOT_AUDIO_CANCELLED' })
  }
})

test('a room on an old robot link is prepared as PCM, one synthesis per sentence', async t => {
  const script = '第一句。第二句！第三句？'
  const requests = []
  const x = await setup(t, {
    fetchImpl: async () => Response.json({ choices: [{ message: { content: script } }] }),
    synthesize: async ({ text }) => { requests.push(text); return { mime: 'audio/mpeg', bytes: validMp3 } },
  })
  const { tenantId, roomId } = await configureStationaryTts(x)
  const prepared = await x.prepareAudio({ tenantId, roomId, source: 'stationary', pcm: true })
  assert.equal(prepared.url, undefined, 'a PCM delivery creates no media URL')
  assert.ok(Buffer.isBuffer(prepared.pcm) && prepared.pcm.length > 0, 'PCM was assembled')
  assert.equal(prepared.pcm.length % 2, 0, 'the buffer holds whole 16-bit samples')
  assert.deepEqual(requests, ['第一句。', '第二句！', '第三句？'], 'each sentence is its own request')
  assert.equal(prepared.sentenceEndMs.length, 3)
  assert.equal(prepared.route, 'tts')
})
