import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { WebSocket } from 'ws'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerRobotDevices } from '../server/robot-devices.js'
import { deviceCode } from '../server/runtime/robot-gateway.js'
import { registerAssets, saveStationaryAudio } from '../server/assets.js'
import { nextShortcutRecording } from '../server/stationary-shortcut.js'
import { playBarrageReply } from '../server/runtime/barrage-reply-window.js'

const origin='http://127.0.0.1:4173', password='robot-devices-password'
const deviceId='AABBCCDDEEFF', token='Robot-device-test-token-012345678901234567890'
const tenantA='11111111-1111-4111-8111-111111111111'
const tokenHash=createHash('sha256').update(token).digest('hex')
async function setup(t,{withAssets=false,robotSentenceInsertEnabled=false,prepareAudio=async()=>({url:'https://audio.example/robot.mp3',durationMs:9000})}={}){
  const db=await createDatabase(); await db.migrate()
  let app=await buildApp({database:db,origin})
  async function user(name){const r=await app.inject({method:'POST',url:'/api/v1/auth/register',payload:{name,email:`${name}@test.local`,password},headers:{origin,'x-livecast-request':'1'}});assert.equal(r.statusCode,201,r.body);const d=r.json();return{id:d.user.id,tenantId:d.user.tenantId,headers:{origin,'x-livecast-request':'1',cookie:r.headers['set-cookie'].split(';')[0],'x-csrf-token':d.csrfToken}}}
  const a=await user('robot-owner'),b=await user('robot-other')
  await app.close()
  const inventory=[{deviceId,tenantId:a.tenantId,name:'Test Robot',deviceCode:deviceCode(deviceId),tokenHash}]
  app=await buildApp({database:db,origin,extensionRoutes:async server=>{
    if(withAssets)await registerAssets(server,{signingKey:Buffer.alloc(32,1),origin})
    await registerRobotDevices(server,{inventory,prepareAudio,robotSentenceInsertEnabled})
  }})
  t.after(async()=>{await app.close();await db.close()})
  const room1=(await app.inject({method:'POST',url:'/api/v1/rooms',headers:a.headers,payload:{name:'Robot room one'}})).json().room
  const room2=(await app.inject({method:'POST',url:'/api/v1/rooms',headers:a.headers,payload:{name:'Robot room two'}})).json().room
  return{db,app,a,b,room1,room2}
}
function waitMessage(ws,predicate,timeoutMs=1500){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('device message timeout')),timeoutMs);const fn=raw=>{let m;try{m=JSON.parse(raw)}catch{return}if(predicate(m)){clearTimeout(timer);ws.off('message',fn);resolve(m)}};ws.on('message',fn)})}
async function deviceSession(app, features=[]){
  await app.listen({host:'127.0.0.1',port:0})
  const address=app.server.address(), clientId=randomUUID()
  const ws=new WebSocket(`ws://127.0.0.1:${address.port}/ws/livecast`,{headers:{'device-id':deviceId,'device-code':deviceCode(deviceId),authorization:`Bearer ${token}`,'client-id':clientId,'protocol-version':'1'}})
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)})
  const ack=waitMessage(ws,m=>m.type==='points_sync')
  ws.send(JSON.stringify({type:'hello',version:1,device_id:deviceId,device_code:deviceCode(deviceId),client_id:clientId,features}))
  await ack
  return ws
}
test('device binding is tenant scoped, one-to-one reassignment is explicit, play receipt and stop use the live robot',async t=>{
  const deviceUrl='https://audio.example/robot-media/xf7f7xUgYPh31WPqn5Zno3m9DEaome5Z.mp3'
  const x=await setup(t,{prepareAudio:async()=>({url:'https://audio.example/robot-media/test?signature=test',
    deviceUrl,durationMs:9000})}), ws=await deviceSession(x.app)
  const headers=x.a.headers
  let response=await x.app.inject({method:'PUT',url:`/api/v1/rooms/${x.room1.id}/device`,headers,payload:{deviceCode:deviceCode(deviceId)}})
  assert.equal(response.statusCode,200,response.body)
  const firstBinding=waitMessage(ws,m=>m.type==='points_sync'&&m.room_id===x.room1.id)
  // Binding sync is emitted immediately after the transaction.
  await firstBinding
  response=await x.app.inject({method:'PUT',url:`/api/v1/rooms/${x.room2.id}/device`,headers,payload:{deviceCode:deviceCode(deviceId)}})
  assert.equal(response.statusCode,409)
  const secondBinding=waitMessage(ws,m=>m.type==='points_sync'&&m.room_id===x.room2.id)
  response=await x.app.inject({method:'PUT',url:`/api/v1/rooms/${x.room2.id}/device`,headers,payload:{deviceCode:deviceCode(deviceId),rebind:true}})
  assert.equal(response.statusCode,200,response.body)
  await secondBinding
  assert.equal((await x.app.inject({method:'PUT',url:`/api/v1/rooms/${x.room1.id}/device`,headers:x.b.headers,payload:{deviceCode:deviceCode(deviceId)}})).statusCode,404)
  assert.equal((await x.app.inject({method:'GET',url:`/api/v1/rooms/${x.room2.id}/playback`,headers:x.b.headers})).statusCode,404)
  const points=await x.app.inject({method:'POST',url:`/api/v1/rooms/${x.room2.id}/points`,headers,payload:{name:'Welcome',body:'Welcome to this room.'}})
  assert.equal(points.statusCode,201,points.body)
  const pointId=points.json().point.id
  const play=waitMessage(ws,m=>m.type==='play_audio')
  const result=await x.app.robotRuntime.play({tenantId:x.a.tenantId,roomId:x.room2.id,pointId,source:'point'})
  assert.equal(result.status,'dispatched',JSON.stringify(result))
  const sent=await play
  assert.equal(sent.url,deviceUrl);assert.equal(sent.source,'url')
  ws.send(JSON.stringify({type:'audio_started',stream_id:sent.stream_id}))
  ws.send(JSON.stringify({type:'audio_finished',stream_id:sent.stream_id,reason:'completed',played_ms:9000}))
  await new Promise(resolve=>setTimeout(resolve,15))
  const status=await x.app.robotRuntime.status({tenantId:x.a.tenantId,roomId:x.room2.id})
  assert.equal(status.playback.status,'completed')
  await x.app.robotRuntime.stop({tenantId:x.a.tenantId,roomId:x.room2.id})
  assert.equal((await x.app.robotRuntime.status({tenantId:x.a.tenantId,roomId:x.room2.id})).playback.status,'idle')
  ws.close();await once(ws,'close')
})

test('reconnection replaces prior session and application shutdown closes the gateway',async t=>{
  const x=await setup(t), first=await deviceSession(x.app)
  const url=x.app.server.listening?x.app.server.address():null
  assert.ok(url)
  const clientId=randomUUID()
  const second=new WebSocket(`ws://127.0.0.1:${url.port}/ws/livecast`,{headers:{'device-id':deviceId,'device-code':deviceCode(deviceId),authorization:`Bearer ${token}`,'client-id':clientId,'protocol-version':'1'}})
  const replaced=once(first,'close')
  await new Promise((resolve,reject)=>{second.once('open',resolve);second.once('error',reject)})
  second.send(JSON.stringify({type:'hello',version:1,device_id:deviceId,device_code:deviceCode(deviceId),client_id:clientId}))
  const [code]=await replaced;assert.equal(code,4004)
  assert.equal((await x.app.robotRuntime.status({tenantId:x.a.tenantId,roomId:x.room1.id})).enabled,true)
  const closed=once(second,'close');await x.app.close();await closed
})

test('online board follows room groups, rename, ordering and last archived MP3 removal', async t => {
  const x = await setup(t, { withAssets: true })
  const roomId = x.room1.id, tenantId = x.a.tenantId
  const base = '/api/v1/rooms/' + roomId
  const request = (method, url, payload) => x.app.inject({ method, url, headers: x.a.headers, payload })
  assert.equal((await request('POST', base + '/points', { name: '巡游点', body: '旧点位' })).statusCode, 201)
  const ws = await deviceSession(x.app)
  const bound = waitMessage(ws, m => m.type === 'points_sync' && m.room_id === roomId)
  assert.equal((await request('PUT', base + '/device', { deviceCode: deviceCode(deviceId) })).statusCode, 200)
  const initial = await bound
  assert.deepEqual(initial.points, [{ id: roomId, name: '定点1', sort: 1, enabled: false }])
  const archived = await saveStationaryAudio(x.db, { tenantId, roomId, planId: randomUUID(),
    iteration: 1, bytes: await readFile(new URL('./fixtures/tone.mp3', import.meta.url)), durationMs: 396 })
  const enabled = waitMessage(ws, m => m.type === 'points_sync' && m.points.some(p => p.enabled))
  await x.app.robotRuntime.refreshBoardPoints({ tenantId, roomId })
  const available = await enabled
  assert.deepEqual(available.points, [{ ...initial.points[0], enabled: true }])
  const secondId = randomUUID()
  const renamed = waitMessage(ws, m => m.type === 'points_sync' && m.points[1]?.name === '入口')
  await x.db.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [x.b.id])
  })
  const saved = await x.app.inject({ method: 'PUT', headers: x.b.headers,
    url: `/api/v1/admin/customers/${tenantId}/sets/${roomId}/program`, payload: { revision: 0, stationaryGroups: [
    { id: secondId, name: '试吃区', text: '' }, { id: roomId, name: '入口', text: '' },
  ] } })
  assert.equal(saved.statusCode, 200, saved.body)
  const updated = await renamed
  assert.deepEqual(updated.points, [{ id: secondId, name: '试吃区', sort: 1, enabled: false },
    { id: roomId, name: '入口', sort: 2, enabled: true }])
  const removed = waitMessage(ws, m => m.type === 'points_sync' && m.points[1]?.enabled === false)
  const deletion = await request('DELETE', base + '/assets/' + archived.assetId)
  assert.equal(deletion.statusCode, 200, deletion.body)
  const disabled = await removed
  assert.deepEqual(disabled.points, [updated.points[0], { ...updated.points[1], enabled: false }])
  assert.ok(initial.seq < available.seq && available.seq < updated.seq && updated.seq < disabled.seq)
  ws.close()
  await once(ws, 'close')
})

test('touch selects the bound group, honors button ordering and continues after actual completion', async t => {
  let release, announce
  const preparing = new Promise(resolve => { announce = resolve })
  const blocked = new Promise(resolve => { release = resolve })
  let calls = 0
  const x = await setup(t, { prepareAudio: async input => {
    if (input.source === 'shortcut' && ++calls === 1) { announce(); await blocked }
    return { url: 'https://audio.example/' + input.shortcutAssetId, durationMs: 500 }
  } })
  const tenantId = x.a.tenantId, roomId = x.room1.id, pointB = randomUUID()
  await x.db.withTenant(tenantId, tx => tx.query(
    "INSERT INTO room_stationary_groups(tenant_id,room_id,id,name,position) VALUES($1,$2,$3,'B',1)", [tenantId, roomId, pointB]))
  const record = (roomId, stationaryGroupId) => saveStationaryAudio(x.db, { tenantId, roomId, stationaryGroupId,
    planId: randomUUID(), iteration: 1, bytes: Buffer.from('fixture'), durationMs: 500 })
  const a = await record(roomId, roomId), b = await record(roomId, pointB)
  await record(x.room2.id, x.room2.id)
  const api = (method, path, payload) => x.app.inject({ method, url: '/api/v1/rooms/' + roomId + path, headers: x.a.headers, payload })
  assert.equal((await api('PUT', '/device', { deviceId })).statusCode, 200)
  assert.equal((await api('PUT', '/output', { target: 'browser' })).statusCode, 200)
  assert.equal((await api('POST', '/browser/claim', {})).statusCode, 200)
  const browser = await x.app.robotRuntime.play({ tenantId, roomId, source: 'stationary', loop: false })
  assert.equal(browser.status, 'dispatched')
  const ws = await deviceSession(x.app)
  const received = []
  ws.on('message', data => received.push(JSON.parse(data)))
  const press = (type, point_id, ts, extra = {}) => ws.send(JSON.stringify({ type, device_id: deviceId, point_id, ts, ...extra }))
  const finish = (track, reason) => ws.send(JSON.stringify({ type: 'audio_finished', stream_id: track.stream_id, reason, played_ms: 500 }))
  const wait = type => waitMessage(ws, m => m.type === type)

  press('point_selected', roomId, 1)
  await preparing
  const busy = wait('error')
  press('point_selected', pointB, 2)
  assert.equal((await busy).code, 4002)
  const first = wait('play_audio')
  press('stop_requested', roomId, 3)
  press('point_selected', pointB, 4)
  const track = await first
  release()
  assert.equal(track.point_id, pointB)
  assert.equal(track.url, 'https://audio.example/' + b.assetId)

  const next = wait('play_audio')
  finish(track, 'completed')
  const repeat = await next
  assert.equal(repeat.url, track.url)
  assert.notEqual(repeat.stream_id, track.stream_id)
  const switched = wait('play_audio')
  finish(repeat, 'stopped')
  press('stop_requested', pointB, 5, { stream_id: repeat.stream_id })
  press('point_selected', roomId, 6)
  press('point_selected', roomId, 6)
  press('stop_requested', roomId, 3)
  finish(track, 'completed')
  const switchTrack = await switched
  assert.equal(switchTrack.url, 'https://audio.example/' + a.assetId)
  const continued = wait('play_audio')
  finish(switchTrack, 'completed')
  const last = await continued
  assert.equal(last.point_id, roomId)
  assert.equal(received.filter(m => m.type === 'play_audio').length, 4)
  const targeted = wait('stop_audio')
  press('stop_requested', roomId, 7, { stream_id: switchTrack.stream_id })
  assert.equal((await targeted).stream_id, last.stream_id)
  const stale = wait('error'), resync = wait('points_sync')
  press('point_selected', x.room2.id, 8)
  assert.equal((await stale).code, 4006)
  assert.equal((await resync).room_id, roomId)
  assert.equal((await x.app.robotRuntime.status({ tenantId, roomId })).playback.streamId, browser.streamId)
  ws.close(); await once(ws, 'close')
})

test('repeat-one fixes the selected group track and shuffle exhausts the group on each pass', () => {
  const tracks = ['new', 'older', 'oldest']
  const repeat = { schedule: { playback_mode: 'repeat-one', selected: 'older' } }
  assert.equal(nextShortcutRecording(repeat, tracks), 'older')
  assert.equal(nextShortcutRecording(repeat, ['new', 'oldest']), null)
  const fallback = { schedule: { playback_mode: 'repeat-one', selected: 'foreign' } }
  assert.equal(nextShortcutRecording(fallback, tracks), 'new')
  assert.equal(nextShortcutRecording(fallback, ['newer', ...tracks]), 'new')
  const shuffle = { schedule: { playback_mode: 'shuffle' }, played: new Set() }
  for (let pass = 0; pass < 3; pass++) {
    assert.deepEqual(new Set(tracks.map(() => nextShortcutRecording(shuffle, tracks))), new Set(tracks))
  }
})

test('server stop unlocks the board during first preparation and targets an already dispatched shortcut', async t => {
  let release, announce, count = 0
  const waiting = new Promise(resolve => { announce = resolve })
  const hold = new Promise(resolve => { release = resolve })
  const x = await setup(t, { prepareAudio: async input => {
    if (input.source === 'shortcut' && ++count === 1) { announce(); await hold }
    return { url: 'https://audio.example/fixture.mp3', durationMs: 500 }
  } })
  const tenantId = x.a.tenantId, roomId = x.room1.id
  const scope = { tenantId, roomId }
  await saveStationaryAudio(x.db, { ...scope, planId: randomUUID(), iteration: 1, bytes: Buffer.from('fixture'), durationMs: 500 })
  const bound = await x.app.inject({ method: 'PUT', url: '/api/v1/rooms/' + roomId + '/device', headers: x.a.headers, payload: { deviceId } })
  assert.equal(bound.statusCode, 200, bound.body)
  const ws = await deviceSession(x.app)
  const tap = ts => ws.send(JSON.stringify({ type: 'point_selected', device_id: deviceId, point_id: roomId, ts }))
  tap(1)
  await waiting
  const preparingStop = waitMessage(ws, m => m.type === 'stop_audio')
  await x.app.robotRuntime.stop(scope)
  const unlock = await preparingStop
  assert.equal(unlock.point_id, roomId)
  assert.equal(unlock.stream_id, undefined)
  release()

  const website = await x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: false })
  assert.equal(website.status, 'dispatched')
  const busy = waitMessage(ws, m => m.type === 'error')
  tap(2)
  assert.equal((await busy).code, 4002)
  assert.equal((await x.app.robotRuntime.status(scope)).playback.streamId, website.streamId)
  const websiteStop = waitMessage(ws, m => m.type === 'stop_audio')
  await x.app.robotRuntime.stop(scope)
  assert.equal((await websiteStop).stream_id, website.streamId)

  const playback = waitMessage(ws, m => m.type === 'play_audio')
  tap(3)
  const started = await playback
  const serverStop = waitMessage(ws, m => m.type === 'stop_audio')
  await x.app.robotRuntime.stop({ ...scope, source: 'stationary' })
  const stop = await serverStop
  assert.equal(stop.point_id, roomId)
  assert.equal(stop.stream_id, started.stream_id)
  ws.close(); await once(ws, 'close')
})

for (const mode of ['sequential', 'interrupt']) test(`capable native robot honors ${mode} preference through real barrage delivery`, async t => {
  let releaseReply, preparingReply
  const replyGate = new Promise(resolve => { releaseReply = resolve })
  const replyPreparing = new Promise(resolve => { preparingReply = resolve })
  const x = await setup(t, { robotSentenceInsertEnabled: true, prepareAudio: async input => {
    if (input.source === 'barrage') { preparingReply(); await replyGate }
    return {
    url: `https://audio.example/${input.source}.mp3`, durationMs: input.source === 'barrage' ? 1000 : 30000,
    ...(input.source === 'stationary' ? { sentenceEndMs: [3000, 9000, 15000, 22000, 28000], route: 'tts' } : {}),
    }
  } })
  const tenantId = x.a.tenantId, roomId = x.room1.id, scope = { tenantId, roomId }
  const base = `/api/v1/rooms/${roomId}`
  const request = (method, suffix, payload) => x.app.inject({ method, url: base + suffix, headers: x.a.headers, payload })
  assert.equal((await request('PUT', '/device', { deviceId })).statusCode, 200)
  const program = (await request('GET', '/program')).json().program
  assert.equal((await request('PUT', '/program', { revision: program.revision, barragePlaybackMode: mode })).statusCode, 200)
  const ws = await deviceSession(x.app, ['sentence_insert_v1'])
  const commands = []
  ws.on('message', raw => commands.push(JSON.parse(raw)))
  const waitEvent = predicate => new Promise(resolve => {
    const unsubscribe = x.app.robotRuntime.subscribe(event => {
      if (predicate(event)) { unsubscribe(); resolve(event) }
    })
  })
  const mainCommand = waitMessage(ws, message => message.type === 'play_audio')
  const main = await x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: mode === 'interrupt' })
  await mainCommand
  const started = waitEvent(event => event.streamId === main.streamId && event.status === 'playing')
  ws.send(JSON.stringify({ type: 'audio_started', stream_id: main.streamId }))
  await started
  const status = await x.app.robotRuntime.status(scope)
  assert.equal(status.capabilities.sentenceInsertion, true)
  assert.equal(status.barragePlaybackMode, mode)
  let prepared
  const ready = new Promise(resolve => { prepared = resolve })
  const signal = new AbortController().signal
  const delivery = playBarrageReply(x.app.robotRuntime, { ...scope, source: 'barrage', text: '第一条问题', signal, onPrepared: prepared })
  await replyPreparing
  const assertMainContinues = async () => {
    const current = await x.app.robotRuntime.status(scope)
    assert.equal(current.stationaryEnabled, true)
    assert.equal(current.playback.streamId, main.streamId)
    assert.equal(current.playback.status, 'playing')
    assert.equal(commands.filter(command => command.type === 'play_audio').length, 1)
    assert.equal(commands.filter(command => command.type === 'stop_audio').length, 0)
  }
  if (mode === 'interrupt') {
    await assertMainContinues()
    assert.equal(commands.filter(command => command.type === 'insert_audio').length, 0)
  }
  releaseReply()
  await ready
  if (mode === 'sequential') {
    assert.equal(commands.filter(command => command.type === 'insert_audio').length, 0)
    assert.equal(commands.filter(command => command.type === 'play_audio').length, 1)
    const replyCommand = waitMessage(ws, message => message.type === 'play_audio')
    ws.send(JSON.stringify({ type: 'audio_finished', stream_id: main.streamId, reason: 'completed', played_ms: 12000 }))
    const reply = await replyCommand
    ws.send(JSON.stringify({ type: 'audio_started', stream_id: reply.stream_id }))
    ws.send(JSON.stringify({ type: 'audio_finished', stream_id: reply.stream_id, reason: 'completed', played_ms: 1000 }))
    assert.equal((await delivery).status, 'completed')
  } else {
    // The preparation callback may precede the final serial transport write.
    const first = commands.find(command => command.type === 'insert_audio') || await waitMessage(ws, message => message.type === 'insert_audio')
    await assertMainContinues()
    const insertionReady = waitEvent(event => event.streamId === first.stream_id && event.status === 'ready')
    ws.send(JSON.stringify({ type: 'insert_ready', stream_id: first.stream_id, ready: true }))
    await insertionReady
    await assertMainContinues()
    const insertionStarted = waitEvent(event => event.streamId === first.stream_id && event.status === 'playing')
    ws.send(JSON.stringify({ type: 'insert_started', stream_id: first.stream_id, actual_end_ms: first.sentence_end_ms }))
    await insertionStarted
    await assertMainContinues()
    ws.send(JSON.stringify({ type: 'insert_finished', stream_id: first.stream_id, reason: 'completed', played_ms: 1000 }))
    assert.equal((await delivery).status, 'completed')
    await assertMainContinues()
    const nextCommand = waitMessage(ws, message => message.type === 'insert_audio')
    const secondDelivery = playBarrageReply(x.app.robotRuntime, { ...scope, source: 'barrage', text: '第二条问题', signal })
    const second = await nextCommand
    assert.notEqual(second.stream_id, first.stream_id)
    assert.ok(second.sentence_end_ms > first.sentence_end_ms)
    ws.send(JSON.stringify({ type: 'insert_started', stream_id: second.stream_id, actual_end_ms: second.sentence_end_ms }))
    ws.send(JSON.stringify({ type: 'insert_finished', stream_id: second.stream_id, reason: 'completed', played_ms: 1000 }))
    assert.equal((await secondDelivery).status, 'completed')
    await assertMainContinues()
    assert.equal(commands.filter(command => command.type === 'play_audio').length, 1)
    assert.equal((await x.app.robotRuntime.status(scope)).playback.streamId, main.streamId)
  }
  await x.app.robotRuntime.stop(scope)
  ws.close()
  await once(ws, 'close')
})

test('native preload failure metadata cannot disable narration or block its next round', async t => {
  const x = await setup(t, { robotSentenceInsertEnabled: true, prepareAudio: async input => ({
    url: `https://audio.example/${input.source}.mp3`, durationMs: input.source === 'barrage' ? 1000 : 30000,
    ...(input.source === 'stationary' ? { sentenceEndMs: [3000, 9000, 15000, 22000, 28000], route: 'tts' } : {}),
  }) })
  const scope = { tenantId: x.a.tenantId, roomId: x.room1.id }
  const base = `/api/v1/rooms/${scope.roomId}`
  const request = (method, suffix, payload) => x.app.inject({ method, url: base + suffix, headers: x.a.headers, payload })
  assert.equal((await request('PUT', '/device', { deviceId })).statusCode, 200)
  const program = (await request('GET', '/program')).json().program
  assert.equal((await request('PUT', '/program', { revision: program.revision, barragePlaybackMode: 'interrupt' })).statusCode, 200)
  const ws = await deviceSession(x.app, ['sentence_insert_v1'])
  const commands = []
  ws.on('message', raw => commands.push(JSON.parse(raw)))
  const waitEvent = predicate => new Promise(resolve => {
    const unsubscribe = x.app.robotRuntime.subscribe(event => {
      if (predicate(event)) { unsubscribe(); resolve(event) }
    })
  })
  const mainCommand = waitMessage(ws, message => message.type === 'play_audio')
  const main = await x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
  await mainCommand
  const started = waitEvent(event => event.streamId === main.streamId && event.status === 'playing')
  ws.send(JSON.stringify({ type: 'audio_started', stream_id: main.streamId }))
  await started
  for (const fields of [{ error_code: -99, error_msg: 'secret device diagnostic' }, {},
    { error_code: 'secret-code', error_msg: { secret: 'device diagnostic' } }]) {
    const insertCommand = waitMessage(ws, message => message.type === 'insert_audio')
    const delivery = playBarrageReply(x.app.robotRuntime, { ...scope, source: 'barrage', text: '准备失败的回复',
      signal: new AbortController().signal })
    const insertion = await insertCommand
    ws.send(JSON.stringify({ type: 'insert_failed', stream_id: insertion.stream_id, ...fields }))
    const result = await delivery
    assert.equal(result.status, 'stopped')
    assert.equal(result.insertionStatus, 'skipped')
    const status = await x.app.robotRuntime.status(scope)
    assert.equal(status.stationaryEnabled, true)
    assert.equal(status.playback.status, 'playing')
    assert.equal(status.playback.streamId, main.streamId)
    assert.equal(status.nativeInsertion, null)
    assert.equal(status.lastStop, null)
    assert.equal(commands.filter(command => command.type === 'play_audio').length, 1)
    assert.equal(commands.filter(command => ['stop_audio', 'stop_insert'].includes(command.type)).length, 0)
  }
  const nextRound = waitMessage(ws, message => message.type === 'play_audio' && message.stream_id !== main.streamId, 12000)
  ws.send(JSON.stringify({ type: 'audio_finished', stream_id: main.streamId, reason: 'completed', played_ms: 12000 }))
  const next = await nextRound
  const nextStarted = waitEvent(event => event.streamId === next.stream_id && event.status === 'playing')
  ws.send(JSON.stringify({ type: 'audio_started', stream_id: next.stream_id }))
  await nextStarted
  const status = await x.app.robotRuntime.status(scope)
  assert.equal(status.stationaryEnabled, true)
  assert.equal(status.playback.streamId, next.stream_id)
  assert.equal(status.playback.status, 'playing')
  // A leftover retry of the failed reply may still be dropped when the round
  // ends; what must never happen is stopping the narration itself.
  assert.equal(commands.filter(command => command.type === 'stop_audio').length, 0)
  await x.app.robotRuntime.stop(scope)
  ws.close()
  await once(ws, 'close')
})

test('customer and admin room metadata preserve native preparation and the prefetched next round', async t => {
  let firstEntered, nextEntered, releaseFirst, releaseNext
  const firstPreparing = new Promise(resolve => { firstEntered = resolve })
  const nextPreparing = new Promise(resolve => { nextEntered = resolve })
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const nextGate = new Promise(resolve => { releaseNext = resolve })
  const signals = []
  const x = await setup(t, { prepareAudio: async input => {
    signals.push(input.signal)
    if (input.speculative) { nextEntered(); await nextGate }
    else { firstEntered(); await firstGate }
    return { url: 'https://audio.example/main.mp3', durationMs: 12000, route: 'tts' }
  } })
  const scope = { tenantId: x.a.tenantId, roomId: x.room1.id }
  const own = `/api/v1/rooms/${scope.roomId}`
  const managed = `/api/v1/admin/customers/${scope.tenantId}/sets/${scope.roomId}`
  const call = (actor, method, url, payload) => x.app.inject({ method, url, headers: actor.headers, payload })
  await x.db.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [x.b.id])
  })
  assert.equal((await call(x.a, 'PUT', own + '/device', { deviceId })).statusCode, 200)
  const ws = await deviceSession(x.app)
  const commands = []
  ws.on('message', raw => commands.push(JSON.parse(raw)))
  const mainCommand = waitMessage(ws, message => message.type === 'play_audio')
  const pending = x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
  await firstPreparing
  assert.equal((await call(x.a, 'PATCH', own, { name: 'Customer rename', liveUrl: 'https://live.douyin.com/401006' })).statusCode, 200)
  assert.equal((await x.app.robotRuntime.status(scope)).stationaryEnabled, true)
  assert.equal(signals.some(signal => signal.aborted), false)
  releaseFirst()
  const main = await pending
  await mainCommand
  ws.send(JSON.stringify({ type: 'audio_started', stream_id: main.streamId }))
  await nextPreparing
  assert.equal((await call(x.b, 'PATCH', managed, { name: 'Admin rename', liveUrl: 'https://live.douyin.com/401007' })).statusCode, 200)
  const status = await x.app.robotRuntime.status(scope)
  assert.equal(status.stationaryEnabled, true)
  assert.equal(status.playback.streamId, main.streamId)
  assert.equal(signals.some(signal => signal.aborted), false)
  const nextCommand = waitMessage(ws, message => message.type === 'play_audio' && message.stream_id !== main.streamId)
  ws.send(JSON.stringify({ type: 'audio_finished', stream_id: main.streamId, reason: 'completed', played_ms: 12000 }))
  releaseNext()
  await nextCommand
  assert.equal((await x.app.robotRuntime.status(scope)).stationaryEnabled, true)
  assert.equal(commands.some(command => command.type === 'stop_audio'), false)
  await x.app.robotRuntime.stop(scope)
  ws.close()
  await once(ws, 'close')
})

for (const [label, features, expected] of [
  ['without the feature', ['sentence_insert_v1'], undefined],
  ['with the feature', ['sentence_insert_v1', 'sentence_boundaries_v1'], [3000, 9000]],
]) {
  test(`sentence boundaries reach the board ${label}`, async t => {
    const x = await setup(t, { robotSentenceInsertEnabled: true, prepareAudio: async input => ({
      url: `https://audio.example/${input.source}.mp3`, durationMs: 30000,
      ...(input.source === 'stationary' ? { sentenceEndMs: [3000, 9000], route: 'tts' } : {}),
    }) })
    const scope = { tenantId: x.a.tenantId, roomId: x.room1.id }
    const request = (method, suffix, payload) => x.app.inject({ method, url: `/api/v1/rooms/${scope.roomId}${suffix}`, headers: x.a.headers, payload })
    assert.equal((await request('PUT', '/device', { deviceId })).statusCode, 200)
    const ws = await deviceSession(x.app, features)
    const mainCommand = waitMessage(ws, message => message.type === 'play_audio')
    await x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
    const main = await mainCommand
    // A board that can choose its own boundary gets the whole array; older firmware
    // keeps receiving exactly the message it already understands.
    assert.deepEqual(main.sentence_end_ms, expected)
    await x.app.robotRuntime.stop(scope)
    ws.close()
    await once(ws, 'close')
  })
}

test('stopping the barrage path leaves a running stationary loop untouched', async t => {
  const x = await setup(t, { prepareAudio: async input => ({
    url: `https://audio.example/${input.source}.mp3`, durationMs: 12000, route: 'tts',
  }) })
  const scope = { tenantId: x.a.tenantId, roomId: x.room1.id }
  const request = (method, suffix, payload) => x.app.inject({ method, url: `/api/v1/rooms/${scope.roomId}${suffix}`, headers: x.a.headers, payload })
  assert.equal((await request('PUT', '/device', { deviceId })).statusCode, 200)
  const ws = await deviceSession(x.app)
  const commands = []
  ws.on('message', raw => commands.push(JSON.parse(raw)))
  const mainCommand = waitMessage(ws, message => message.type === 'play_audio')
  await x.app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
  const main = await mainCommand
  ws.send(JSON.stringify({ type: 'audio_started', stream_id: main.stream_id }))
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal((await x.app.robotRuntime.status(scope)).stationaryEnabled, true)

  await x.app.robotRuntime.stop({ ...scope, source: 'barrage' })

  assert.equal((await x.app.robotRuntime.status(scope)).stationaryEnabled, true)
  assert.equal(commands.some(command => command.type === 'stop_audio'), false)
  await x.app.robotRuntime.stop(scope)
  ws.close()
  await once(ws, 'close')
})
