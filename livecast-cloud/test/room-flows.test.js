import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { createExtensions } from '../server/extensions.js'
import { createVault } from '../server/secrets.js'
import { getProgram } from '../server/programs.js'
import { readStationaryPlaylist } from '../server/assets.js'

const origin = 'http://127.0.0.1:4173'
const password = 'room-flow-password'
const mp3 = await readFile(new URL('./fixtures/tone.mp3', import.meta.url))
const docx = await readFile(new URL('./fixtures/knowledge.docx', import.meta.url))

async function setup(t) {
  const db = await createDatabase()
  await db.migrate()
  const modelCalls = [], ttsCalls = []
  const app = await buildApp({ database: db, origin, extensionRoutes: createExtensions({ vault: createVault(randomBytes(32)),
    fetchImpl: async (_url, options) => { const body = JSON.parse(options.body); modelCalls.push(body)
      const filtering = body.messages[0].content.includes('"reply":true')
      return new Response(JSON.stringify({ choices: [{ message: { content: filtering ? '{"reply":true}' : '依据文件资料回答' }, finish_reason: 'stop' }] })) },
    synthesizePreview: async input => { ttsCalls.push(input.text); return { mime: 'audio/mpeg', bytes: Buffer.from('tts-preview') } },
  }) })
  t.after(async () => { await app.close(); await db.close() })
  async function user(name) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { name, email: `${name}@example.test`, password }, headers: { origin, 'x-livecast-request': '1' } })
    assert.equal(res.statusCode, 201, res.body)
    const data = res.json()
    return { id: data.user.id, tenantId: data.user.tenantId, headers: { origin, 'x-livecast-request': '1', cookie: res.headers['set-cookie'].split(';')[0], 'x-csrf-token': data.csrfToken } }
  }
  const staff = await user('flow-staff'), client = await user('flow-client'), other = await user('flow-other')
  await db.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [staff.id]) })
  const room = (await call(client, 'POST', '/api/v1/rooms', { name: '定点房间' })).json().room
  const second = (await call(client, 'POST', '/api/v1/rooms', { name: '另一房间' })).json().room
  const base = `/api/v1/rooms/${room.id}`
  const admin = `/api/v1/admin/customers/${client.tenantId}/sets/${room.id}`
  async function call(actor, method, url, payload, contentType) {
    return app.inject({ method, url, payload, headers: { ...actor.headers, ...(contentType ? { 'content-type': contentType } : {}) } })
  }
  async function grant() {
    const response = await call(staff, 'PUT', `/api/v1/admin/customers/${client.tenantId}/service-access`, { byokEnabled: true })
    assert.equal(response.statusCode, 200, response.body)
  }
  return { db, app, staff, client, other, room, second, base, admin, call, grant, modelCalls, ttsCalls }
}

function multipart(bytes, filename, mime) {
  const boundary = `RoomFlow-${randomUUID()}`
  return { type: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) }
}

test('stationary MP3 is room scoped and bypasses model/TTS; tour route stays independent', async t => {
  const x = await setup(t)
  const initial = (await x.call(x.client, 'GET', x.base + '/program')).json().program
  assert.equal(initial.activeFlow, 'stationary')
  assert.equal(initial.stationarySpeech.route, 'tts')
  assert.equal(initial.tourTransitSpeech.route, 'tts')
  const upload = multipart(mp3, 'intro.mp3', 'audio/mpeg')
  const created = await x.call(x.client, 'POST', x.base + '/assets', upload.body, upload.type)
  assert.equal(created.statusCode, 201, created.body)
  const asset = created.json().asset
  assert.equal((await x.call(x.other, 'GET', x.base + '/assets')).statusCode, 404)
  assert.deepEqual((await x.call(x.client, 'GET', `/api/v1/rooms/${x.second.id}/assets`)).json().assets, [])
  const speech = { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [asset.id] }
  assert.equal((await x.call(x.client, 'PUT', `/api/v1/rooms/${x.second.id}/program`, { revision: 0, stationarySpeech: speech })).statusCode, 404)
  const saved = await x.call(x.client, 'PUT', x.base + '/program', { revision: initial.revision, stationarySpeech: speech })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().program.tourTransitSpeech.route, 'tts')
  assert.equal((await x.call(x.client, 'DELETE', `/api/v1/assets/${asset.id}`)).statusCode, 409)
  const preview = await x.call(x.client, 'POST', x.base + '/function-tests', { simulation: true, workflow: 'stationary' })
  assert.equal(preview.statusCode, 200, preview.body)
  assert.equal(preview.json().route, 'mp3')
  assert.deepEqual(Buffer.from(preview.json().audio.base64, 'base64'), mp3)
  assert.equal(x.modelCalls.length, 0)
  assert.equal(x.ttsCalls.length, 0)
  const beforeTour = saved.json().program
  const tour = await x.call(x.staff, 'PUT', x.admin + '/program', { revision: beforeTour.revision, tourTransitSpeech: speech })
  assert.equal(tour.statusCode, 200, tour.body)
  assert.equal(tour.json().program.stationarySpeech.route, 'mp3')
  assert.equal(tour.json().program.tourTransitSpeech.route, 'mp3')
  assert.equal((await x.call(x.other, 'DELETE', x.base + `/assets/${asset.id}`, {})).statusCode, 404)
  assert.equal((await x.call(x.client, 'DELETE', x.base + `/assets/${asset.id}`, {})).statusCode, 200)
  const after = (await x.call(x.client, 'GET', x.base + '/program')).json().program
  assert.deepEqual(after.stationarySpeech.audioAssetIds, [])
  assert.equal(after.stationarySpeech.route, 'mp3')
  assert.equal((await x.call(x.client, 'POST', x.base + '/function-tests', { simulation: true, workflow: 'stationary' })).statusCode, 409)
})

test('an MP3 without measurable pauses is reported as non-insertable and blocks interrupt mode', async t => {
  const x = await setup(t)
  const initial = (await x.call(x.client, 'GET', x.base + '/program')).json().program
  const upload = multipart(mp3, 'flat.mp3', 'audio/mpeg')
  const created = await x.call(x.client, 'POST', x.base + '/assets', upload.body, upload.type)
  assert.equal(created.statusCode, 201, created.body)
  const asset = created.json().asset
  // The fixture is a continuous tone: no pause means nowhere to cut in.
  assert.equal(asset.insertable, false)
  const saved = await x.call(x.client, 'PUT', x.base + '/program', { revision: initial.revision,
    stationarySpeech: { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: [asset.id] } })
  assert.equal(saved.statusCode, 200, saved.body)
  const program = saved.json().program
  assert.deepEqual(program.stationarySpeech.nonInsertable.map(item => item.name), ['flat.mp3'])
  const blocked = await x.call(x.client, 'PUT', x.base + '/program', { revision: program.revision, barragePlaybackMode: 'interrupt' })
  assert.equal(blocked.statusCode, 409)
  assert.match(blocked.body, /没有可插入位置/)
  const sequential = await x.call(x.client, 'PUT', x.base + '/program', { revision: program.revision, barragePlaybackMode: 'sequential' })
  assert.equal(sequential.statusCode, 200, sequential.body)
})

test('stationary shuffle admits whole rounds and uploads, and historical sentences remain accessible', async t => {
  const x = await setup(t)
  const tenantId = x.client.tenantId, roomId = x.room.id
  const legacy = randomUUID(), upload = randomUUID(), round = randomUUID()
  const legacyName = '定点讲解-历史-第12轮-第3句.mp3'
  await x.db.withTenant(tenantId, async tx => {
    for (const [id, name, key] of [[legacy, legacyName, 'a'.repeat(64)], [upload, legacyName, null],
      [round, '定点讲解-新-第12轮.mp3', 'b'.repeat(64)]]) {
      await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes,stationary_tts_key,stationary_room_id)
        VALUES($1,$2,$3,'audio/mpeg',16000,1,396,$4,$5,$6)`, [id, tenantId, name, mp3, key, key ? roomId : null])
      await tx.query('INSERT INTO room_audio_assets(tenant_id,room_id,asset_id) VALUES($1,$2,$3)', [tenantId, roomId, id])
    }
  })
  const save = async (playbackMode, audioAssetIds) => {
    const { revision } = (await x.call(x.client, 'GET', x.base + '/program')).json().program
    const response = await x.call(x.client, 'PUT', x.base + '/program', { revision, stationarySpeech: { route: 'mp3', playbackMode, audioAssetIds } })
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json().program.stationarySpeech.audioAssetIds, audioAssetIds)
  }
  const preview = (actor, base) => x.call(actor, 'POST', base + '/function-tests', { simulation: true, workflow: 'stationary' })
  await save('shuffle', [legacy, upload, round])
  const pool = await x.db.withTenant(tenantId, tx => readStationaryPlaylist(tx, tenantId, roomId, 'shuffle'))
  assert.deepEqual(pool.map(asset => asset.id), [upload, round])
  for (const [actor, base] of [[x.client, x.base], [x.staff, x.admin]]) {
    const assets = (await x.call(actor, 'GET', base + '/assets')).json().assets
    assert.deepEqual(assets.filter(asset => asset.legacySentence).map(asset => asset.id), [legacy])
    const response = await preview(actor, base)
    assert.equal(response.statusCode, 200, response.body)
    assert.ok([upload, round].includes(response.json().audio.assetId))
  }
  await save('shuffle', [legacy])
  const unavailable = await preview(x.client, x.base)
  assert.equal(unavailable.statusCode, 409, unavailable.body)
  assert.match(unavailable.body, /请勾选整轮录音/)
  assert.equal((await x.call(x.client, 'PUT', x.base + '/output', { target: 'browser' })).statusCode, 200)
  assert.equal((await x.call(x.client, 'POST', x.base + '/browser/claim', {})).statusCode, 200)
  const start = await x.call(x.client, 'POST', x.base + '/playback', { source: 'stationary', loop: true })
  assert.equal(start.statusCode, 409, start.body)
  assert.match(start.body, /旧版分句/)
  await save('repeat-one', [legacy, upload])
  const single = await preview(x.client, x.base)
  assert.equal(single.statusCode, 200, single.body)
  assert.equal(single.json().audio.assetId, legacy)
  assert.equal((await x.call(x.client, 'GET', x.base + `/assets/${legacy}/download`)).statusCode, 200)
  assert.equal(x.modelCalls.length, 0)
  assert.equal(x.ttsCalls.length, 0)
})

test('stationary MP3 saves and clears a full room pool while tour retains its limits', async t => {
  const x = await setup(t)
  const ids = Array.from({ length: 100 }, () => randomUUID())
  await x.db.withTenant(x.client.tenantId, async tx => {
    await tx.query(`INSERT INTO audio_assets(id,tenant_id,name,mime,sample_rate,channels,duration_ms,bytes)
      SELECT id,$2,'track.mp3','audio/mpeg',16000,1,100,$3 FROM unnest($1::uuid[]) AS tracks(id)`, [ids, x.client.tenantId, mp3])
    await tx.query(`INSERT INTO room_audio_assets(tenant_id,room_id,asset_id)
      SELECT $2,$3,id FROM unnest($1::uuid[]) AS tracks(id)`, [ids, x.client.tenantId, x.room.id])
  })
  const all = { route: 'mp3', playbackMode: 'repeat-one', audioAssetIds: ids }
  const empty = { ...all, audioAssetIds: [] }
  const save = payload => x.call(x.client, 'PUT', x.base + '/program', payload)
  for (const tourTransitSpeech of [all, empty]) {
    assert.equal((await save({ revision: 0, tourTransitSpeech })).statusCode, 400)
  }
  const full = await save({ revision: 0, stationarySpeech: all })
  assert.equal(full.statusCode, 200, full.body)
  const fullSpeech = full.json().program.stationarySpeech
  assert.deepEqual({ route: fullSpeech.route, playbackMode: fullSpeech.playbackMode, audioAssetIds: fullSpeech.audioAssetIds }, all)
  // These rows were inserted without boundaries, so none of them can be interrupted.
  assert.equal(fullSpeech.nonInsertable.length, 100)
  const cleared = await save({ revision: full.json().program.revision, stationarySpeech: empty })
  assert.equal(cleared.statusCode, 200, cleared.body)
  const clearedSpeech = cleared.json().program.stationarySpeech
  assert.deepEqual({ route: clearedSpeech.route, playbackMode: clearedSpeech.playbackMode, audioAssetIds: clearedSpeech.audioAssetIds }, empty)
  assert.deepEqual(clearedSpeech.nonInsertable, [])
  const preview = await x.call(x.client, 'POST', x.base + '/function-tests', { simulation: true, workflow: 'stationary' })
  assert.equal(preview.statusCode, 409)
})

test('barrage files are room scoped, keep legacy text inert after removal, and never appear in normal program JSON', async t => {
  const x = await setup(t)
  const legacy = await x.call(x.client, 'PUT', x.base + '/program', { revision: 0, barrageKnowledge: '旧版事实资料' })
  assert.equal(legacy.statusCode, 200, legacy.body)
  assert.equal(legacy.json().program.barrageKnowledgeSource, 'legacy')
  assert.equal(legacy.json().program.barrageKnowledge, undefined)
  const upload = multipart(docx, 'facts.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  const result = await x.call(x.client, 'POST', x.base + `/barrage-knowledge?revision=${legacy.json().program.revision}`, upload.body, upload.type)
  assert.equal(result.statusCode, 201, result.body)
  assert.equal(result.json().program.barrageKnowledgeSource, 'file')
  assert.equal(result.json().program.barrageKnowledgeFile.name, 'facts.docx')
  assert.equal(result.json().program.barrageKnowledge, undefined)
  assert.equal((await x.call(x.other, 'GET', x.base + '/barrage-knowledge/content')).statusCode, 404)
  assert.equal((await x.call(x.client, 'GET', `/api/v1/rooms/${x.second.id}/barrage-knowledge/content`)).statusCode, 404)
  const downloaded = await x.call(x.client, 'GET', x.base + '/barrage-knowledge/content')
  assert.equal(downloaded.statusCode, 200)
  assert.deepEqual(downloaded.rawPayload, docx)
  const active = await x.db.withTenant(x.client.tenantId, tx => getProgram(tx, x.client.tenantId, x.room.id))
  assert.ok(active.barrageKnowledge.includes('DOCX 测试事实'))
  assert.ok(!active.barrageKnowledge.includes('旧版事实资料'))
  const removed = await x.call(x.client, 'DELETE', x.base + '/barrage-knowledge', { revision: result.json().program.revision })
  assert.equal(removed.statusCode, 200, removed.body)
  assert.equal(removed.json().program.barrageKnowledgeSource, 'none')
  const now = await x.db.withTenant(x.client.tenantId, tx => getProgram(tx, x.client.tenantId, x.room.id))
  assert.equal(now.barrageKnowledge, '')
  assert.equal((await x.db.withTenant(x.client.tenantId, tx => tx.query('SELECT barrage_knowledge FROM room_programs WHERE room_id=$1', [x.room.id]))).rows[0].barrage_knowledge, '旧版事实资料')
})

test('a room change stops only the playback path it actually affects', async t => {
  const x = await setup(t)
  const expected = { tenantId: x.client.tenantId, roomId: x.room.id }
  const robotStops = [], barrageStops = []
  const originalRobotStop = x.app.robotRuntime.stop
  const originalBarrageStop = x.app.barrageRuntime.stopRoom
  x.app.robotRuntime.stop = async input => { robotStops.push(input); return { status: 'idle' } }
  x.app.barrageRuntime.stopRoom = async input => { barrageStops.push(input); return {} }
  t.after(() => {
    x.app.robotRuntime.stop = originalRobotStop
    x.app.barrageRuntime.stopRoom = originalBarrageStop
  })
  const change = affects => x.app.onRoomProgramChanged({ ...expected, affects })

  change('barrage')
  assert.deepEqual(robotStops.at(-1), { ...expected, source: 'barrage' })
  assert.equal(barrageStops.length, 1)

  robotStops.length = 0; barrageStops.length = 0
  change('stationary')
  assert.deepEqual(robotStops.at(-1), { ...expected, source: 'stationary' })
  assert.equal(barrageStops.length, 0)

  robotStops.length = 0; barrageStops.length = 0
  change('all')
  assert.deepEqual(robotStops.at(-1), { ...expected, preserveShortcut: true })
  assert.equal(barrageStops.length, 1)

  robotStops.length = 0; barrageStops.length = 0
  change('none')
  assert.equal(robotStops.length, 0)
  assert.equal(barrageStops.length, 0)

  // An unknown scope must stay conservative rather than silently skipping a stop.
  robotStops.length = 0; barrageStops.length = 0
  change('unexpected')
  assert.deepEqual(robotStops.at(-1), { ...expected, preserveShortcut: true })
  assert.equal(barrageStops.length, 1)
})

test('barrage document uploads and program saves report their real change scope', async t => {
  const x = await setup(t)
  const changes = []
  const original = x.app.onRoomProgramChanged
  x.app.onRoomProgramChanged = change => { changes.push(change); return original(change) }
  t.after(() => { x.app.onRoomProgramChanged = original })
  const current = async () => (await x.call(x.client, 'GET', x.base + '/program')).json().program

  const initial = await current()
  const upload = multipart(Buffer.from('弹幕回答资料'), 'facts.txt', 'text/plain')
  const uploaded = await x.call(x.client, 'POST', x.base + `/barrage-knowledge?revision=${initial.revision}`, upload.body, upload.type)
  assert.equal(uploaded.statusCode, 201, uploaded.body)
  assert.equal(changes.at(-1).affects, 'barrage')

  const namedBase = await current()
  const named = await x.call(x.client, 'PUT', x.base + '/program', { revision: namedBase.revision, barrageNamed: false })
  assert.equal(named.statusCode, 200, named.body)
  assert.equal(changes.at(-1).affects, 'barrage')

  const stationaryBase = await current()
  const stationary = await x.call(x.client, 'PUT', x.base + '/program', { revision: stationaryBase.revision, stationaryText: '更新后的定点资料' })
  assert.equal(stationary.statusCode, 200, stationary.body)
  assert.equal(changes.at(-1).affects, 'stationary')

  const bothBase = await current()
  const both = await x.call(x.client, 'PUT', x.base + '/program', { revision: bothBase.revision, barrageNamed: true, stationaryText: '再次更新的定点资料' })
  assert.equal(both.statusCode, 200, both.body)
  assert.equal(changes.at(-1).affects, 'all')
})

test('a room accepts 12 stationary groups and keeps larger legacy rooms editable without additions', async t => {
  const x = await setup(t)
  const read = async () => (await x.call(x.client, 'GET', x.base + '/program')).json().program
  const initial = await read()
  const makeGroup = number => ({ id: randomUUID(), name: '定点' + number, text: '' })
  const groups = [...initial.stationaryGroups, ...Array.from({ length: 11 }, (_, i) => makeGroup(i + 2))]
  const activeId = groups[11].id
  const full = await x.call(x.client, 'PUT', x.base + '/program', {
    revision: initial.revision, stationaryGroups: groups, activeStationaryGroupId: activeId,
  })
  assert.equal(full.statusCode, 200, full.body)
  const program = full.json().program
  const extra = makeGroup(13)
  for (const [actor, base] of [[x.client, x.base], [x.staff, x.admin]]) {
    const rejected = await x.call(actor, 'PUT', base + '/program', {
      revision: program.revision, stationaryGroups: [...groups, extra], activeStationaryGroupId: extra.id,
    })
    assert.equal(rejected.statusCode, 400)
    assert.match(rejected.body, /12/)
  }
  assert.deepEqual(await read(), program)

  await x.db.withTenant(x.client.tenantId, tx => tx.query(
    'INSERT INTO room_stationary_groups(tenant_id,room_id,id,name,position) VALUES($1,$2,$3,$4,12)',
    [x.client.tenantId, x.room.id, extra.id, extra.name]))
  const legacy = await read()
  const edited = legacy.stationaryGroups.map(group => group.id === extra.id ? { ...group, name: '备选定点', text: '保留原有资料。' } : group)
  const save = (revision, stationaryGroups) => x.call(x.staff, 'PUT', x.admin + '/program', {
    revision, stationaryGroups, activeStationaryGroupId: extra.id,
  })
  const updated = await save(legacy.revision, edited)
  assert.equal(updated.statusCode, 200, updated.body)
  const after = updated.json().program
  assert.deepEqual(after.stationaryGroups, edited)
  assert.equal(after.stationaryText, edited[12].text)
  assert.equal((await save(after.revision, [...edited, makeGroup(14)])).statusCode, 400)
  assert.equal((await save(after.revision, [makeGroup(14), ...edited.slice(1)])).statusCode, 400)
  assert.deepEqual(await read(), after)
})

test('renaming a stationary group preserves its archived MP3 and active text across admin and customer views', async t => {
  const x = await setup(t)
  const { saveStationaryAudio } = await import('../server/assets.js')
  const read = async (actor, base) => (await x.call(actor, 'GET', base + '/program')).json().program
  const initial = await read(x.client, x.base)
  const first = initial.stationaryGroups[0]
  assert.equal(first.name, '定点1')
  const next = { id: randomUUID(), name: '定点2', text: '欢迎品尝卤肉。' }
  const save = await x.call(x.staff, 'PUT', x.admin + '/program', {
    revision: initial.revision, stationaryGroups: [first, next], activeStationaryGroupId: next.id,
  })
  assert.equal(save.statusCode, 200, save.body)
  const recording = await saveStationaryAudio(x.db, { tenantId: x.client.tenantId, roomId: x.room.id,
    stationaryGroupId: next.id, planId: randomUUID(), sentenceIndex: 0, iteration: 1, bytes: mp3, durationMs: 1100 })
  const current = await read(x.client, x.base)
  assert.equal(current.stationaryText, next.text)
  const renamed = await x.call(x.client, 'PUT', x.base + '/program', {
    revision: current.revision, stationaryGroups: [first, { ...next, name: '试吃区' }], activeStationaryGroupId: first.id,
  })
  assert.equal(renamed.statusCode, 200, renamed.body)
  const managed = await read(x.staff, x.admin)
  assert.equal(managed.stationaryGroups.find(group => group.id === next.id).name, '试吃区')
  assert.equal(managed.activeStationaryGroupId, first.id)
  for (const [actor, base] of [[x.client, x.base], [x.staff, x.admin]]) {
    const { assets } = (await x.call(actor, 'GET', base + '/assets')).json()
    assert.equal(assets.find(asset => asset.id === recording.assetId).stationaryGroupId, next.id)
  }
  assert.equal((await x.call(x.other, 'GET', x.base + '/assets')).statusCode, 404)
})
