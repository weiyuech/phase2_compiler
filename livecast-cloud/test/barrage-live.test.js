import test from 'node:test'
import assert from 'node:assert/strict'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerBarrageLive } from '../server/barrage-live.js'

const origin = 'http://127.0.0.1:4173'
const password = 'barrage-live-password'

async function setup(t, { maxWorkers = 4, maxPerTenant = 2, probeService, monitorIntervalMs = 60000 } = {}) {
  const database = await createDatabase()
  await database.migrate()
  const collectors = [], plays = [], subscribers = new Set()
  let now = Date.now()
  const timers = new Set()
  const batchOptions = { now: () => now, schedule: fn => { timers.add(fn); return fn }, cancel: fn => timers.delete(fn) }
  async function nextWindow(minutes = 3) {
    now += minutes * 60000
    for (const timer of [...timers]) { timers.delete(timer); timer() }
    await new Promise(resolve => setImmediate(resolve))
  }
  const robotRuntime = {
    capabilities: { barrage: true },
    status: async () => ({ device: { online: true } }),
    play: async (input) => { plays.push(input); return { status: 'played' } },
    subscribe: fn => { subscribers.add(fn); return () => subscribers.delete(fn) },
  }
  const app = await buildApp({ database, origin, extensionRoutes: async server => {
    server.decorate('robotRuntime', robotRuntime)
    await registerBarrageLive(server, { enabled: true, maxWorkers, maxPerTenant, probeService, batchOptions, monitorIntervalMs,
      collectorFactory: options => {
        const source = options.pipeline.startSource(options.scope)
        const collector = { options, source, started: [], stopped: 0,
          async start(url) { this.started.push(url); return { status: 'watching' } },
          async stop() { this.stopped++; options.pipeline.stopSource(source) },
          getDiagnostics() { return {} },
          comment(raw) { return options.pipeline.ingest(source, raw) },
        }
        collectors.push(collector)
        return collector
      } })
  } })
  t.after(async () => { await app.close(); await database.close() })
  async function user(name) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      payload: { name, email: `${name}@example.test`, password },
      headers: { origin, 'x-livecast-request': '1' } })
    assert.equal(res.statusCode, 201, res.body)
    const data = res.json()
    return { tenantId: data.user.tenantId, headers: { origin, 'x-livecast-request': '1',
      cookie: res.headers['set-cookie'].split(';')[0], 'x-csrf-token': data.csrfToken } }
  }
  const call = (actor, method, url, payload) => app.inject({ method, url, payload,
    headers: { ...actor.headers, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) } })
  async function room(actor, name, number, liveUrl = `https://live.douyin.com/${number}`) {
    const res = await call(actor, 'POST', '/api/v1/rooms', { name, liveUrl })
    assert.equal(res.statusCode, 201, res.body)
    return res.json().room
  }
  return { app, database, robotRuntime, collectors, plays, subscribers, user, call, room, nextWindow }
}

test('start, status and stop are tenant-room scoped and start uses only the saved room URL', async t => {
  const x = await setup(t)
  const a = await x.user('barrage-a'), b = await x.user('barrage-b')
  const roomA = await x.room(a, 'A room', '123456')
  const roomB = await x.room(b, 'B room', '654321')
  const pathA = `/api/v1/rooms/${roomA.id}/barrage`
  const pathB = `/api/v1/rooms/${roomB.id}/barrage`
  const active = (actor, room) => x.app.barrageRuntime.isActive({ tenantId: actor.tenantId, roomId: room.id })
  assert.equal(active(a, roomA), false)
  assert.equal((await x.call(b, 'GET', pathA)).statusCode, 404)
  const started = await x.call(a, 'POST', `${pathA}/start?liveUrl=https://live.douyin.com/999999`, {})
  assert.equal(started.statusCode, 200, started.body)
  assert.equal(started.json().status, 'connecting')
  assert.equal(active(a, roomA), true)
  assert.equal(active(b, roomA), false)
  assert.equal(active(a, roomB), false)
  assert.deepEqual(x.collectors[0].started, ['https://live.douyin.com/123456'])
  assert.equal((await x.call(a, 'GET', pathA)).json().status, 'connecting')
  assert.equal(started.json().schemaVerified, false)
  x.collectors[0].getDiagnostics = () => ({ decodedFrames: 1 })
  const decoded = (await x.call(a, 'GET', pathA)).json()
  assert.equal(decoded.schemaVerified, true)
  assert.equal(decoded.ready, false)
  x.collectors[0].options.onStatus({ status: 'watching' })
  assert.equal((await x.call(a, 'GET', pathA)).json().ready, true)
  assert.equal((await x.call(b, 'GET', pathB)).json().status, 'stopped')
  assert.equal((await x.call(b, 'POST', `${pathA}/stop`, {})).statusCode, 404)
  const stopped = await x.call(a, 'POST', `${pathA}/stop`, {})
  assert.equal(stopped.statusCode, 200, stopped.body)
  assert.equal(stopped.json().status, 'stopped')
  assert.equal(active(a, roomA), false)
  assert.equal((await x.call(a, 'GET', pathA)).json().status, 'stopped')
})

test('worker limits enforce two per tenant and four globally', async t => {
  const x = await setup(t)
  const tenants = await Promise.all(['cap-a', 'cap-b', 'cap-c'].map(name => x.user(name)))
  const rooms = await Promise.all(tenants.map(async (actor, i) => [
    await x.room(actor, `room-${i}-1`, String(200000 + i * 10 + 1)),
    await x.room(actor, `room-${i}-2`, String(200000 + i * 10 + 2)),
    await x.room(actor, `room-${i}-3`, String(200000 + i * 10 + 3)),
  ]))
  const start = (actor, r) => x.call(actor, 'POST', `/api/v1/rooms/${r.id}/barrage/start`, {})
  assert.equal((await start(tenants[0], rooms[0][0])).statusCode, 200)
  assert.equal((await start(tenants[0], rooms[0][1])).statusCode, 200)
  assert.equal((await start(tenants[0], rooms[0][2])).statusCode, 429)
  assert.equal((await start(tenants[1], rooms[1][0])).statusCode, 200)
  assert.equal((await start(tenants[1], rooms[1][1])).statusCode, 200)
  assert.equal((await start(tenants[2], rooms[2][0])).statusCode, 429)
  assert.equal(x.collectors.length, 4)
})

test('stopped sessions reject late comments and robot playback is bound to the source room', async t => {
  const x = await setup(t)
  const actor = await x.user('barrage-route')
  const one = await x.room(actor, 'first', '301001'), two = await x.room(actor, 'second', '301002')
  const path = room => `/api/v1/rooms/${room.id}/barrage`
  await x.call(actor, 'POST', `${path(one)}/start`, {})
  await x.call(actor, 'POST', `${path(two)}/start`, {})
  const [first, second] = x.collectors
  assert.equal((await first.comment({ eventId: 'one', text: 'for first' })).status, 'collected')
  await x.nextWindow()
  assert.equal(x.plays.length, 1)
  assert.deepEqual([x.plays[0].tenantId, x.plays[0].roomId, x.plays[0].text], [actor.tenantId, one.id, 'for first'])
  await x.call(actor, 'POST', `${path(one)}/stop`, {})
  assert.equal((await first.comment({ eventId: 'late', text: 'must not play' })).status, 'stale-source')
  assert.equal((await second.comment({ eventId: 'two', text: 'for second' })).status, 'collected')
  await x.nextWindow()
  assert.deepEqual([x.plays[1].tenantId, x.plays[1].roomId, x.plays[1].text], [actor.tenantId, two.id, 'for second'])
})

test('a robot reply failure is reported without stopping the barrage listener', async t => {
  const x = await setup(t)
  const actor = await x.user('barrage-reply-failure')
  const room = await x.room(actor, 'reply room', '302001')
  const path = `/api/v1/rooms/${room.id}/barrage`
  assert.equal((await x.call(actor, 'POST', `${path}/start`, {})).statusCode, 200)
  for (const listener of x.subscribers) listener({ type: 'playback', tenantId: actor.tenantId,
    roomId: room.id, source: 'barrage', status: 'failed' })
  const state = (await x.call(actor, 'GET', path)).json()
  assert.equal(state.status, 'connecting')
  assert.equal(state.lastPlaybackStatus, 'failed')
  assert.equal(x.collectors[0].stopped, 0)
})

test('unexpected collector disconnect preserves a bounded reason code for diagnosis', async t => {
  const x = await setup(t)
  const actor = await x.user('barrage-disconnect-reason')
  const room = await x.room(actor, 'diagnostic room', '302002')
  const path = `/api/v1/rooms/${room.id}/barrage`
  assert.equal((await x.call(actor, 'POST', `${path}/start`, {})).statusCode, 200)
  x.collectors[0].options.onStatus({ status: 'disconnected', detail: 'page-crashed' })
  await new Promise(resolve => setImmediate(resolve))
  const state = (await x.call(actor, 'GET', path)).json()
  assert.equal(state.status, 'disconnected')
  assert.equal(state.reasonCode, 'page-crashed')
  assert.equal(state.ready, false)
})

test('room source changes and robot disconnect cancel the matching active collectors', async t => {
  const x = await setup(t)
  const actor = await x.user('barrage-cancel')
  const one = await x.room(actor, 'edited room', '401001'), two = await x.room(actor, 'connected room', '401002')
  const path = room => `/api/v1/rooms/${room.id}/barrage`
  await x.call(actor, 'POST', `${path(one)}/start`, {})
  await x.call(actor, 'POST', `${path(two)}/start`, {})
  const [edited, disconnected] = x.collectors
  assert.equal((await x.call(actor, 'PATCH', `/api/v1/rooms/${one.id}`, { liveUrl: 'https://live.douyin.com/401003' })).statusCode, 200)
  assert.equal((await x.call(actor, 'GET', path(one))).json().status, 'stopped')
  assert.equal((await edited.comment({ eventId: 'late-edit', text: 'late' })).status, 'stale-source')
  for (const listener of x.subscribers) listener({ type: 'disconnected', tenantId: actor.tenantId })
  await new Promise(resolve => setImmediate(resolve))
  const disconnectedStatus = (await x.call(actor, 'GET', path(two))).json()
  assert.equal(disconnectedStatus.status, 'stopped')
  assert.match(disconnectedStatus.detail, /机器人已断开/)
  assert.equal((await disconnected.comment({ eventId: 'late-disconnect', text: 'late' })).status, 'stale-source')
})

test('customer and admin metadata saves preserve the listener until its actual live URL changes', async t => {
  const x = await setup(t, { monitorIntervalMs: 5 })
  const customer = await x.user('metadata-customer'), admin = await x.user('metadata-admin')
  const appUser = (await x.call(admin, 'GET', '/api/v1/auth/me')).json().user
  await x.database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [appUser.id])
  })
  const room = await x.room(customer, 'metadata room', '401004')
  const own = `/api/v1/rooms/${room.id}`
  const managed = `/api/v1/admin/customers/${customer.tenantId}/sets/${room.id}`
  await x.call(customer, 'POST', own + '/barrage/start', {})
  const collector = x.collectors[0]
  for (const [actor, path] of [[customer, own], [admin, managed]]) {
    for (const body of [{ name: 'renamed' }, { name: 'renamed again', liveUrl: room.liveUrl }]) {
      assert.equal((await x.call(actor, 'PATCH', path, body)).statusCode, 200)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(collector.stopped, 0)
      assert.equal((await x.call(customer, 'GET', own + '/barrage')).json().status, 'connecting')
    }
  }
  assert.equal((await x.call(admin, 'PATCH', managed, { liveUrl: 'https://live.douyin.com/401005' })).statusCode, 200)
  assert.ok(collector.stopped > 0, 'changing the source stops the collector')
  assert.equal((await x.call(customer, 'GET', own + '/barrage')).json().status, 'stopped')
})

test('turning barrage off during startup prevents a late collector from starting', async t => {
  let entered
  const probing = new Promise(resolve => { entered = resolve })
  let release
  const blocked = new Promise(resolve => { release = resolve })
  const x = await setup(t, { probeService: async () => { entered(); await blocked } })
  const actor = await x.user('barrage-start-cancel')
  const room = await x.room(actor, 'startup room', '501001')
  const path = `/api/v1/rooms/${room.id}/barrage`
  const starting = x.call(actor, 'POST', `${path}/start`, {})
  await probing
  assert.equal((await x.call(actor, 'POST', `${path}/stop`, {})).statusCode, 200)
  release()
  assert.equal((await starting).statusCode, 409)
  assert.equal(x.collectors.length, 0)
  assert.equal((await x.call(actor, 'GET', path)).json().status, 'stopped')
})

test('concurrent startup checks cannot exceed the collector capacity', async t => {
  let entered = 0, release, notifyBoth
  const bothProbing = new Promise(resolve => { notifyBoth = resolve })
  const blocked = new Promise(resolve => { release = resolve })
  const x = await setup(t, { maxWorkers: 1, maxPerTenant: 1,
    probeService: async () => { if (++entered === 2) notifyBoth(); await blocked } })
  const a = await x.user('barrage-capacity-a'), b = await x.user('barrage-capacity-b')
  const ra = await x.room(a, 'one', '601001'), rb = await x.room(b, 'two', '601002')
  const first = x.call(a, 'POST', `/api/v1/rooms/${ra.id}/barrage/start`, {})
  const second = x.call(b, 'POST', `/api/v1/rooms/${rb.id}/barrage/start`, {})
  await bothProbing
  release()
  const statuses = [(await first).statusCode, (await second).statusCode].sort()
  assert.deepEqual(statuses, [200, 429])
  assert.equal(x.collectors.length, 1)
})

test('reply wording follows the room setting: named by default, general after switching off', async t => {
  const x = await setup(t)
  const a = await x.user('barrage-wording')
  const namedRoom = await x.room(a, '带称呼间', '111222')
  const plainRoom = await x.room(a, '不带称呼间', '333444')
  assert.equal((await x.call(a, 'GET', `/api/v1/rooms/${namedRoom.id}/program`)).json().program.barrageNamed, true)
  assert.equal((await x.call(a, 'POST', `/api/v1/rooms/${namedRoom.id}/barrage/start`, {})).statusCode, 200)
  await x.collectors.at(-1).comment({ eventId: 'n1', text: '多少钱', nickname: '小明', source: 'websocket' })
  await x.nextWindow()
  assert.equal(x.plays.at(-1).named, true)
  assert.equal(x.plays.at(-1).nickname, '小明')
  const revision = (await x.call(a, 'GET', `/api/v1/rooms/${plainRoom.id}/program`)).json().program.revision
  const saved = await x.call(a, 'PUT', `/api/v1/rooms/${plainRoom.id}/program`, { revision, barrageNamed: false })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.equal(saved.json().program.barrageNamed, false)
  assert.equal((await x.call(a, 'POST', `/api/v1/rooms/${plainRoom.id}/barrage/start`, {})).statusCode, 200)
  await x.collectors.at(-1).comment({ eventId: 'p1', text: '多少钱', nickname: '小明', source: 'websocket' })
  await x.nextWindow()
  assert.equal(x.plays.at(-1).named, false)
})

test('status reports how many comments arrived and why the rest were skipped', async t => {
  const x = await setup(t)
  const a = await x.user('barrage-counts')
  const room = await x.room(a, '计数间', '555666')
  assert.equal((await x.call(a, 'POST', `/api/v1/rooms/${room.id}/barrage/start`, {})).statusCode, 200)
  const collector = x.collectors.at(-1)
  // Hold the first reply open so the second comment arrives while the room is busy.
  let release
  x.robotRuntime.play = input => { x.plays.push(input); return new Promise(resolve => { release = () => resolve({ status: 'played' }) }) }
  await collector.comment({ eventId: 'c1', text: '多少钱', nickname: '小明', source: 'websocket' })
  assert.equal((await collector.comment({ eventId: 'c1', text: '多少钱', nickname: '小明', source: 'websocket' })).status, 'duplicate')
  await x.nextWindow()
  assert.equal((await collector.comment({ eventId: 'c2', text: '有货吗', nickname: '小红', source: 'websocket' })).status, 'collected')
  const during = (await x.call(a, 'GET', `/api/v1/rooms/${room.id}/barrage`)).json()
  assert.equal(during.activity.received, 2)
  assert.equal(during.activity.skippedWindow, 0)
  assert.equal(during.activity.duplicate, 1)
  assert.equal(during.activity.handled, 0)
  release()
  await new Promise(resolve => setImmediate(resolve))
  const after = (await x.call(a, 'GET', `/api/v1/rooms/${room.id}/barrage`)).json()
  assert.equal(after.activity.handled, 1)
  assert.equal(after.activity.received, 2)
})

test('live activity distinguishes noise, repeated text, reply slots, content filtering and playback outcomes', async t => {
  const x = await setup(t)
  const actor = await x.user('reply-outcomes')
  const room = await x.room(actor, '状态间', '555667')
  const path = `/api/v1/rooms/${room.id}/barrage`
  assert.equal((await x.call(actor, 'POST', path + '/start', {})).statusCode, 200)
  const collector = x.collectors.at(-1)
  const results = ['skipped', 'busy', 'stopped', 'abandoned', 'completed']
  x.robotRuntime.play = async input => {
    x.plays.push(input.text)
    return { status: results.shift() }
  }
  const batches = [
    ['你好', '何时发货', '何时发货？', '多大尺寸', '可以开票吗', '怎么保存'],
    ['可以冷冻吗', '有现货吗'],
  ]
  for (const batch of batches) {
    for (const text of batch) await collector.comment({ eventId: text, text })
    await x.nextWindow()
  }
  const { activity } = (await x.call(actor, 'GET', path)).json()
  assert.deepEqual(x.plays, ['何时发货', '多大尺寸', '可以开票吗', '可以冷冻吗', '有现货吗'])
  assert.equal(activity.received, 8)
  for (const key of ['noise', 'duplicateText', 'notSelected', 'filtered', 'skippedBusy', 'stopped', 'abandoned', 'handled']) {
    assert.equal(activity[key], 1, key)
  }
  assert.equal(activity.skippedWindow, 0)
  assert.equal(activity.failed, 0)
})

test('separate or combined strict level filters, scoped recap, raw-session cleanup and a fresh round', async t => {
  const x = await setup(t)
  const actor = await x.user('recap-owner'), other = await x.user('other-room')
  const room = await x.room(actor,'卤肉间','510011')
  const program = '/api/v1/rooms/'+room.id+'/program', path = '/api/v1/rooms/'+room.id+'/barrage'
  const items = [
    {honorLevel:20,fanLevel:11}, {honorLevel:21,fanLevel:10},
    {honorLevel:21,fanLevel:11}, {honorLevel:30}, {fanLevel:12},
  ]
  let revision = 0
  for (const [honorAbove,fanAbove,expected] of [[20,10,[2]],[20,null,[1,2,3]],[null,10,[0,2,4]],[null,null,[0,1,2,3,4]]]) {
    const rules = {intervalMinutes:1,limit:5,honorAbove,fanAbove}
    const save = await x.call(actor,'PUT',program,{revision,barrageReplyRules:rules})
    assert.equal(save.statusCode,200,save.body)
    assert.deepEqual(save.json().program.barrageReplyRules,rules)
    revision = save.json().program.revision
    const started = await x.call(actor,'POST',path+'/start',{})
    assert.equal(started.statusCode,200,started.body)
    const {sessionId} = started.json()
    const collector = x.collectors.at(-1), before = x.plays.length
    for (const [i,levels] of items.entries()) await collector.comment({eventId:String(i),text:'问题'+i,...levels})
    assert.equal(x.plays.length,before)
    await x.nextWindow(1)
    assert.deepEqual(x.plays.slice(before).map(p=>p.text),expected.map(i=>'问题'+i))
    const stopped = await x.call(actor,'POST',path+'/stop',{sessionId})
    assert.equal(stopped.json().recap.total,5)
    assert.equal((await x.call(other,'POST',path+'/recap',{sessionId})).statusCode,404)
    const report = await x.call(actor,'POST',path+'/recap',{sessionId})
    assert.equal(report.json().total,5)
    assert.equal(report.json().hasKnowledge,false)
    await x.call(actor,'POST',path+'/recap/discard',{sessionId})
    assert.equal((await x.call(actor,'POST',path+'/recap',{sessionId})).statusCode,410)
  }
})

test('admin and customer see the same ended session; an old discard cannot clear the next one',async t=>{
  const x=await setup(t)
  const customer=await x.user('report-customer'), admin=await x.user('report-admin')
  const appUser=(await x.call(admin,'GET','/api/v1/auth/me')).json().user
  await x.database.transaction(async tx=>{
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)',[appUser.id])
  })
  const room=await x.room(customer,'本间','771122')
  const own='/api/v1/rooms/'+room.id+'/barrage', view='/api/v1/admin/customers/'+customer.tenantId+'/sets/'+room.id+'/barrage'
  const first=(await x.call(admin,'POST',view+'/start',{})).json()
  x.collectors.at(-1).options.onStatus({status:'disconnected',detail:'worker-unavailable'})
  await new Promise(done=>setImmediate(done))
  for(const [a,p] of [[admin,view],[customer,own]])assert.equal((await x.call(a,'GET',p)).json().recap.sessionId,first.sessionId)
  const second=(await x.call(customer,'POST',own+'/start',{})).json()
  assert.notEqual(second.sessionId,first.sessionId)
  await x.call(customer,'POST',own+'/stop',{sessionId:second.sessionId})
  assert.equal((await x.call(admin,'POST',view+'/recap/discard',{sessionId:first.sessionId})).statusCode,410)
  assert.equal((await x.call(admin,'POST',view+'/recap',{sessionId:second.sessionId})).json().total,0)
})

test('window prepares the next selected question as soon as its predecessor is ready', async t => {
  const x = await setup(t)
  const actor = await x.user('reply-preparation')
  const room = await x.room(actor, '准备间', '551234')
  const path = `/api/v1/rooms/${room.id}/barrage`
  assert.equal((await x.call(actor, 'POST', path + '/start', {})).statusCode, 200)
  const issued = []
  x.robotRuntime.play = input => new Promise(resolve => { issued.push({ ...input, resolve }) })
  for (const text of ['何时发货', '什么规格', '有货吗']) await x.collectors[0].comment({ eventId: text, text })
  await x.nextWindow()
  assert.equal(issued.length, 1)
  issued[0].onPrepared()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(issued.length, 2)
  issued[1].onPrepared()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(issued.map(item => item.text), ['何时发货', '什么规格', '有货吗'])
  for (const item of issued) item.resolve({ status: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await x.call(actor, 'GET', path)).json().activity.handled, 3)
})

test('saved zero-minute rules persist and live replies prepare ahead without advancing the window clock', async t => {
  const x = await setup(t)
  const actor = await x.user('immediate-replies')
  const room = await x.room(actor, '即时回复间', '551235')
  const program = `/api/v1/rooms/${room.id}/program`, path = `/api/v1/rooms/${room.id}/barrage`
  const rules = { intervalMinutes: 0, limit: 2, honorAbove: null, fanAbove: null }
  const save = await x.call(actor, 'PUT', program, { revision: 0, barrageReplyRules: rules })
  assert.equal(save.statusCode, 200, save.body)
  assert.deepEqual(save.json().program.barrageReplyRules, rules)
  assert.deepEqual((await x.call(actor, 'GET', program)).json().program.barrageReplyRules, rules)
  assert.equal((await x.call(actor, 'POST', path + '/start', {})).statusCode, 200)
  const issued = []
  x.robotRuntime.play = input => new Promise(resolve => { issued.push({ ...input, resolve }) })
  const collector = x.collectors.at(-1)
  await collector.comment({ eventId: 'first', text: '什么时候发货' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(issued.length, 1)
  await collector.comment({ eventId: 'second', text: '什么时候发货？' })
  await collector.comment({ eventId: 'duplicate', text: '什么时候发货' })
  await collector.comment({ eventId: 'third', text: '每袋多少克' })
  issued[0].onPrepared()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(issued.length, 2, 'next reply synthesizes while previous playback is outstanding')
  issued[1].onPrepared()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(issued.length, 2, 'outstanding deliveries are bounded')
  issued[0].resolve({ status: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(issued.length, 3)
  issued[1].resolve({ status: 'completed' })
  issued[2].resolve({ status: 'completed' })
  await new Promise(resolve => setImmediate(resolve))
  const { activity } = (await x.call(actor, 'GET', path)).json()
  assert.equal(activity.handled, 3)
  assert.equal(activity.duplicateText, 1)
  assert.equal((await x.call(actor, 'POST', path + '/stop', {})).statusCode, 200)
  for (const intervalMinutes of [-1, 61, 0.5]) {
    const invalid = await x.call(actor, 'PUT', program, { revision: save.json().program.revision,
      barrageReplyRules: { ...rules, intervalMinutes } })
    assert.equal(invalid.statusCode, 400, invalid.body)
  }
})

test('a level threshold saved for a Douyin room never silences a Kuaishou room', async t => {
  const x = await setup(t)
  const actor = await x.user('kuaishou-levels')
  const room = await x.room(actor, '快手间', null, 'https://live.kuaishou.com/u/PLX213015')
  const program = `/api/v1/rooms/${room.id}/program`, path = `/api/v1/rooms/${room.id}/barrage`

  // The room was on Douyin when this was saved, so the value is legitimate history.
  const saved = await x.call(actor, 'PUT', program, { revision: 0,
    barrageReplyRules: { intervalMinutes: 1, limit: 5, honorAbove: 20, fanAbove: 10 } })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json().program.levels, { honor: false, fan: false })
  assert.equal(saved.json().program.platformLabel, '快手')
  // Kept, not silently erased: switching the link back restores it.
  assert.equal(saved.json().program.barrageReplyRules.honorAbove, 20)

  // Before any session exists the status must still describe this room's platform.
  const idle = (await x.call(actor, 'GET', path)).json()
  assert.equal(idle.transport, 'dom')
  assert.deepEqual(idle.levels, { honor: false, fan: false })

  assert.equal((await x.call(actor, 'POST', path + '/start', {})).statusCode, 200)
  const collector = x.collectors.at(-1), before = x.plays.length
  // Kuaishou comments carry no level at all. A threshold that can never be met
  // would discard every one of them as missing-level.
  assert.equal((await collector.comment({ eventId: 'k1', text: '能发货吗', nickname: '小快', source: 'dom' })).status, 'collected')
  // One interval, not the default three: a comment only waits one window.
  await x.nextWindow(1)
  assert.equal(x.plays.length, before + 1)

  const live = (await x.call(actor, 'GET', path)).json()
  assert.equal(live.transport, 'dom')
  assert.deepEqual(live.levels, { honor: false, fan: false })
  assert.equal(live.activity.missingLevel, 0)
  assert.equal(live.activity.skippedLevel, 0)
})

test('a Douyin room still applies both level thresholds', async t => {
  const x = await setup(t)
  const actor = await x.user('douyin-levels')
  const room = await x.room(actor, '抖音间', '555668')
  const program = `/api/v1/rooms/${room.id}/program`, path = `/api/v1/rooms/${room.id}/barrage`
  const saved = await x.call(actor, 'PUT', program, { revision: 0,
    barrageReplyRules: { intervalMinutes: 1, limit: 5, honorAbove: 20, fanAbove: 10 } })
  assert.deepEqual(saved.json().program.levels, { honor: true, fan: true })
  assert.equal((await x.call(actor, 'POST', path + '/start', {})).statusCode, 200)
  const collector = x.collectors.at(-1), before = x.plays.length
  assert.equal((await collector.comment({ eventId: 'd1', text: '多少钱', honorLevel: 20, fanLevel: 11 })).status, 'level')
  assert.equal((await collector.comment({ eventId: 'd2', text: '有货吗', honorLevel: 21, fanLevel: 11 })).status, 'collected')
  await x.nextWindow(1)
  assert.equal(x.plays.length, before + 1)
  assert.equal((await x.call(actor, 'GET', path)).json().transport, 'websocket')
})
