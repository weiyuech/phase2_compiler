import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createRobotGateway, deviceCode, parseRobotSentenceInsertTrialScope } from '../server/runtime/robot-gateway.js'

const deviceId='AABBCCDDEEFF', tenantId='11111111-1111-4111-8111-111111111111'
const token='A'.repeat(48), tokenHash=createHash('sha256').update(token).digest('hex')
const identity={deviceId,tenantId,name:'Robot',deviceCode:deviceCode(deviceId),tokenHash}
async function setup(t,{production=false,tlsProxyAddresses=[],roomId='room-1',robotSentenceInsertEnabled=false,robotSentenceInsertTrialScope=null}={}) {
  const server=createServer(); const events=[]
  const gateway=createRobotGateway({server,inventory:[identity],production,tlsProxyAddresses,
    robotSentenceInsertEnabled,robotSentenceInsertTrialScope,
    onHello:i=>{events.push(['hello',i.deviceId]); gateway.sync(i,{room_id:roomId,name:'Room One'},[{id:'point-1',name:'Point'}])},
    onSelect:v=>events.push(['select',v]),onReceipt:v=>events.push(['receipt',v]),onInsertReceipt:v=>events.push(['insertReceipt',v]),onDisconnect:v=>events.push(['disconnect',v.deviceId])})
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  const address=server.address(),url=`ws://127.0.0.1:${address.port}/ws/livecast`
  t.after(async()=>{gateway.close(); await new Promise(resolve=>server.close(resolve))})
  return {server,gateway,events,url}
}
function connect(url,{headers={},clientId=randomUUID()}={}) {
  const ws=new WebSocket(url,{headers:{'device-id':deviceId,'device-code':identity.deviceCode,authorization:`Bearer ${token}`,'client-id':clientId,'protocol-version':'1',...headers}})
  ws._clientId=clientId
  return ws
}
function opened(ws){return new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)})}
function nextJson(ws,predicate=()=>true){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('message timeout')),1500);ws.on('message',function handler(raw){let value;try{value=JSON.parse(raw)}catch{return}if(predicate(value)){clearTimeout(timer);ws.off('message',handler);resolve(value)}})})}
async function hello(ws,features){await opened(ws);const sync=nextJson(ws,m=>m.type==='points_sync');ws.send(JSON.stringify({type:'hello',version:1,device_id:deviceId,device_code:identity.deviceCode,client_id:ws._clientId,features}));return sync}

test('WSS gateway denies forwarded HTTPS alone and invalid credentials, accepts local authenticated hello and sync',async t=>{
  const x=await setup(t,{production:true,tlsProxyAddresses:['127.0.0.1']})
  await assert.rejects(opened(connect(x.url)),/Unexpected server response: 403/)
  const secure=connect(x.url,{headers:{'x-forwarded-proto':'https'}})
  await hello(secure)
  secure.close(); await once(secure,'close')
  const ws=connect(x.url,{headers:{authorization:'Bearer wrong','x-forwarded-proto':'https'}})
  await assert.rejects(opened(ws))
  const local=connect(x.url,{headers:{'x-forwarded-proto':'https'}})
  const sync=await hello(local)
  assert.equal(sync.room_id,'room-1'); assert.equal(sync.points[0].id,'point-1')
  assert.equal(x.gateway.online(deviceId),true)
  local.close(); await once(local,'close')
})

test('hello, point selection, tenant scoped play URL, receipt, wrong tenant denial and stop',async t=>{
  const x=await setup(t)
  const ws=connect(x.url); await hello(ws)
  const playPromise=nextJson(ws,m=>m.type==='play_audio')
  assert.equal(await x.gateway.play({tenantId,roomId:'room-1',deviceId,signal:new AbortController().signal,isCurrent:()=>true,
    message:{type:'play_audio',stream_id:'stream-1',point_id:'point-1',source:'url',url:'https://audio.example/real.mp3',codec:'mp3',sample_rate:16000,channels:1,bits:16,interrupt:true}}),undefined)
  const play=await playPromise
  assert.equal(play.url,'https://audio.example/real.mp3')
  await assert.rejects(x.gateway.play({tenantId:'22222222-2222-4222-8222-222222222222',roomId:'room-1',deviceId,signal:new AbortController().signal,isCurrent:()=>true,message:play}),/OFFLINE_OR_UNBOUND/)
  ws.send(JSON.stringify({type:'point_selected',point_id:'22222222-2222-4222-8222-222222222222'}))
  await new Promise(resolve=>setTimeout(resolve,10)); assert.equal(x.events.some(e=>e[0]==='select'),true)
  ws.send(JSON.stringify({type:'audio_finished',stream_id:'stream-1',reason:'completed',played_ms:1200}))
  await new Promise(resolve=>setTimeout(resolve,10))
  const receipt=x.events.find(e=>e[0]==='receipt')[1]
  assert.equal(receipt.replay,false); assert.equal(receipt.playedMs,1200)
  const stopMessage=nextJson(ws,m=>m.type==='stop_audio')
  await x.gateway.stop({tenantId,deviceId,message:{type:'stop_audio',stream_id:'stream-1',reason:'user_cancel'}})
  assert.equal((await stopMessage).stream_id,'stream-1')
  ws.close(); await once(ws,'close')
})

test('duplicate device connection replaces old session with 4004 and only current connection remains online',async t=>{
  const x=await setup(t)
  const first=connect(x.url); await hello(first)
  const closed=once(first,'close')
  const second=connect(x.url); await hello(second)
  const [code]=await closed
  assert.equal(code,4004); assert.equal(x.gateway.online(deviceId),true)
  const oldCount=x.events.filter(e=>e[0]==='disconnect').length
  first.close(); await new Promise(resolve=>setTimeout(resolve,10))
  assert.equal(x.events.filter(e=>e[0]==='disconnect').length,oldCount)
  second.close(); await once(second,'close')
})

test('unbound sync never permits play and close terminates reconnect session',async t=>{
  const x=await setup(t); const ws=connect(x.url); await opened(ws)
  const firstAck=nextJson(ws,m=>m.type==='hello_ack')
  ws.send(JSON.stringify({type:'hello',version:1,device_id:deviceId,device_code:identity.deviceCode,client_id:ws._clientId}))
  // The fixture sync binds in onHello; explicitly overwrite with an unbound state.
  await firstAck
  const noBinding=nextJson(ws,m=>m.type==='hello_ack')
  x.gateway.sync(identity,null,[])
  // sync sends an acknowledgement followed by an empty points list.
  assert.equal((await noBinding).bound,false)
  await assert.rejects(x.gateway.play({tenantId,roomId:'room-1',deviceId,signal:new AbortController().signal,isCurrent:()=>true,message:{type:'play_audio'}}),/OFFLINE_OR_UNBOUND/)
  x.gateway.close()
  await once(ws,'close')
})

test('same-room catalog updates and forced recovery send full snapshots without repeating hello', async t => {
  const x = await setup(t), ws = connect(x.url)
  const initial = await hello(ws), pair = { room_id: initial.room_id, name: 'Room One' }
  const points = [{ id: randomUUID(), name: '入口', sort: 1, enabled: true }]
  const messages = []
  ws.on('message', raw => messages.push(JSON.parse(raw)))
  const updated = nextJson(ws, message => message.type === 'points_sync')
  assert.equal(x.gateway.sync(identity, pair, points), true)
  assert.deepEqual((await updated).points, points)
  const recovered = nextJson(ws, message => message.type === 'points_sync')
  assert.equal(x.gateway.sync(identity, pair, points), true)
  assert.equal(x.gateway.sync(identity, pair, points, { force: true }), true)
  assert.equal((await recovered).seq, initial.seq + 2)
  assert.deepEqual(messages.map(message => message.type), ['points_sync', 'points_sync'])
  ws.close()
  await once(ws, 'close')
})

const insertScope = gateway => ({ tenantId, deviceId, roomId: 'room-1', sessionId: gateway.sessionId(deviceId) })
const insertMessage = (streamId = 'ins_1') => ({ stream_id: streamId, url: 'https://audio.example/reply.mp3', sentence_end_ms: 1200 })
const insertReceipts = x => x.events.filter(event => event[0] === 'insertReceipt').map(event => event[1])
async function receiptBarrier(ws) {
  const response = nextJson(ws, message => message.type === 'error' && message.code === 4003)
  ws.send(JSON.stringify({ type: 'test_barrier' }))
  await response
}
async function dispatchInsert(x, ws, streamId = 'ins_1') {
  const delivered = nextJson(ws, message => message.type === 'insert_audio')
  assert.equal(await x.gateway.insert({ ...insertScope(x.gateway), message: insertMessage(streamId) }), true)
  return delivered
}

test('sentence insertion requires advertised capability on the current authenticated session', async t => {
  const x = await setup(t), first = connect(x.url)
  await hello(first)
  const firstScope = insertScope(x.gateway)
  assert.equal(x.gateway.supportsSentenceInsert(firstScope), false)
  await assert.rejects(x.gateway.insert({ ...firstScope, message: insertMessage() }), {
    code: 'ROBOT_INSERT_NOT_SENT', message: 'ROBOT_SENTENCE_INSERT_UNSUPPORTED',
  })
  await assert.rejects(x.gateway.stopInsert({ ...firstScope, message: { stream_id: 'ins_1' } }), /UNSUPPORTED/)
  const second = connect(x.url)
  await hello(second, ['touch', 'sentence_insert_v1'])
  assert.equal(x.gateway.supportsSentenceInsert(firstScope), false)
  assert.equal(x.gateway.supportsSentenceInsert(insertScope(x.gateway)), true)
  assert.equal(x.gateway.supportsSentenceInsert({ ...insertScope(x.gateway), sessionId: undefined }), false)
  const third = connect(x.url)
  await hello(third, ['touch'])
  assert.equal(x.gateway.supportsSentenceInsert(insertScope(x.gateway)), false)
})

test('operator trial config rejects malformed or broad scopes', () => {
  assert.equal(parseRobotSentenceInsertTrialScope(undefined), null)
  assert.equal(parseRobotSentenceInsertTrialScope(''), null)
  const scope = { deviceId, tenantId, roomId: randomUUID() }
  assert.deepEqual(parseRobotSentenceInsertTrialScope(JSON.stringify(scope)), scope)
  for (const raw of [' ', '{', 'null', '[]', '{}', ...[
    { ...scope, deviceId: '*' }, { ...scope, tenantId: '*' }, { ...scope, roomId: '*' },
    { ...scope, roomId: null }, { ...scope, extra: true }, { deviceId, tenantId },
  ].map(value => JSON.stringify(value))]) {
    assert.throws(() => parseRobotSentenceInsertTrialScope(raw), /Invalid ROBOT_SENTENCE_INSERT_TRIAL_SCOPE/)
  }
})

test('operator trial permits exact scope insert, stop and receipts without changing advertised features', async t => {
  const roomId = randomUUID(), trial = { deviceId, tenantId, roomId }
  const x = await setup(t, { roomId, robotSentenceInsertEnabled: true, robotSentenceInsertTrialScope: trial })
  const ws = connect(x.url)
  await hello(ws, ['touch'])
  const scope = { ...trial, sessionId: x.gateway.sessionId(deviceId) }
  assert.equal(x.gateway.supportsSentenceInsert(scope), true)
  assert.equal(x.gateway.sentenceInsertTrialOverride(scope), true)
  for (const wrong of [{ deviceId: '112233445566' }, { tenantId: randomUUID() }, { roomId: randomUUID() }, { sessionId: 'stale' }]) {
    assert.equal(x.gateway.supportsSentenceInsert({ ...scope, ...wrong }), false)
    assert.equal(x.gateway.sentenceInsertTrialOverride({ ...scope, ...wrong }), false)
    await assert.rejects(x.gateway.insert({ ...scope, ...wrong, message: insertMessage() }), /OFFLINE_OR_UNBOUND/)
    await assert.rejects(x.gateway.stopInsert({ ...scope, ...wrong, message: { stream_id: 'ins_1' } }), /OFFLINE_OR_UNBOUND/)
  }
  const sent = nextJson(ws, message => message.type === 'insert_audio')
  await x.gateway.insert({ ...scope, message: insertMessage() })
  await sent
  ws.send(JSON.stringify({ type: 'insert_ready', stream_id: 'ins_1', ready: true }))
  await receiptBarrier(ws)
  assert.equal(insertReceipts(x)[0].type, 'insert_ready')
  const stopped = nextJson(ws, message => message.type === 'stop_insert')
  await x.gateway.stopInsert({ ...scope, message: { stream_id: 'ins_1' } })
  await stopped
  const reboundRoom = randomUUID()
  x.gateway.sync(identity, { room_id: reboundRoom, name: 'Other room' }, [])
  const rebound = { ...scope, roomId: reboundRoom }
  assert.equal(x.gateway.supportsSentenceInsert(rebound), false)
  await assert.rejects(x.gateway.insert({ ...rebound, message: insertMessage('ins_2') }), /UNSUPPORTED/)
  await assert.rejects(x.gateway.stopInsert({ ...rebound, message: { stream_id: 'ins_1' } }), /UNSUPPORTED/)
  ws.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_1', reason: 'stopped', played_ms: 0 }))
  await receiptBarrier(ws)
  assert.equal(insertReceipts(x).length, 1)
})

test('operator trial is inactive when disabled or any configured scope field differs', async t => {
  const roomId = randomUUID(), trial = { deviceId, tenantId, roomId }
  for (const options of [
    { robotSentenceInsertEnabled: false, robotSentenceInsertTrialScope: trial },
    ...[{ deviceId: '112233445566' }, { tenantId: randomUUID() }, { roomId: randomUUID() }]
      .map(wrong => ({ robotSentenceInsertEnabled: true, robotSentenceInsertTrialScope: { ...trial, ...wrong } })),
  ]) {
    const x = await setup(t, { roomId, ...options }), ws = connect(x.url)
    await hello(ws)
    const scope = { ...trial, sessionId: x.gateway.sessionId(deviceId) }
    assert.equal(x.gateway.supportsSentenceInsert(scope), false)
    assert.equal(x.gateway.sentenceInsertTrialOverride(scope), false)
    await assert.rejects(x.gateway.insert({ ...scope, message: insertMessage() }), /UNSUPPORTED/)
    await assert.rejects(x.gateway.stopInsert({ ...scope, message: { stream_id: 'ins_1' } }), /UNSUPPORTED/)
  }
})

test('malformed or oversized feature lists cannot complete hello', async t => {
  const x = await setup(t)
  for (const features of ['sentence_insert_v1', null, [4], ['x'.repeat(65)], Array(33).fill('touch'), ['sentence_insert_v1\n']]) {
    const ws = connect(x.url)
    await opened(ws)
    const closed = once(ws, 'close')
    ws.send(JSON.stringify({ type: 'hello', version: 1, device_id: deviceId, device_code: identity.deviceCode,
      client_id: ws._clientId, features }))
    assert.equal((await closed)[0], 4003)
  }
  assert.equal(x.events.some(event => event[0] === 'hello'), false)
})

test('native insert serializes exact fields and accepts ready, started and one terminal receipt', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  const delivered = nextJson(ws, message => message.type === 'insert_audio')
  await x.gateway.insert({ ...insertScope(x.gateway), message: { ...insertMessage(), type: 'play_audio', interrupt: false, point_id: 'ignored' } })
  assert.deepEqual(await delivered, { type: 'insert_audio', ...insertMessage(), interrupt: true })
  for (const message of [
    { type: 'insert_ready', ready: true }, { type: 'insert_ready', ready: true },
    { type: 'insert_started', actual_end_ms: 1196 }, { type: 'insert_started', actual_end_ms: 1196 },
    { type: 'insert_finished', reason: 'completed', played_ms: 1830 },
    { type: 'insert_finished', reason: 'completed', played_ms: 1830 },
    { type: 'insert_ready', ready: true },
  ]) ws.send(JSON.stringify({ stream_id: 'ins_1', ...message }))
  await receiptBarrier(ws)
  const receipts = insertReceipts(x)
  assert.deepEqual(receipts.map(receipt => receipt.type), ['insert_ready', 'insert_started', 'insert_finished'])
  assert.equal(receipts[0].ready, true)
  assert.equal(receipts[1].actualEndMs, 1196)
  assert.equal(receipts[2].playedMs, 1830)
  assert.equal(receipts[2].reason, 'completed')
  for (const receipt of receipts) {
    assert.equal(receipt.tenantId, tenantId)
    assert.equal(receipt.roomId, 'room-1')
    assert.equal(receipt.sessionId, x.gateway.sessionId(deviceId))
    assert.equal(receipt.replay, false)
  }
  await assert.rejects(x.gateway.insert({ ...insertScope(x.gateway), message: insertMessage() }), {
    code: 'ROBOT_INSERT_NOT_SENT', message: 'ROBOT_INSERT_STREAM_REUSED',
  })
})

test('native stop targets only its owned insertion and stopped receipt settles once', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  await dispatchInsert(x, ws)
  const stopped = nextJson(ws, message => message.type === 'stop_insert')
  await x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: 'ins_1', reason: 'ignored' } })
  assert.deepEqual(await stopped, { type: 'stop_insert', stream_id: 'ins_1' })
  await assert.rejects(x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: 'unknown' } }), /UNKNOWN_STREAM/)
  ws.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_1', reason: 'stopped', played_ms: 0 }))
  await receiptBarrier(ws)
  assert.equal(insertReceipts(x)[0].reason, 'stopped')
})

test('pending cancellation accepts bounded failure variants or stopped without played milliseconds', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  const variants = [
    { type: 'insert_failed' },
    { type: 'insert_failed', error_code: -99 },
    { type: 'insert_failed', error_code: 0, error_msg: 'secret cancellation diagnostic' },
    { type: 'insert_finished', reason: 'stopped' },
  ]
  for (const [index, variant] of variants.entries()) {
    const streamId = `ins_cancel_${index}`
    await dispatchInsert(x, ws, streamId)
    const stopped = nextJson(ws, message => message.type === 'stop_insert' && message.stream_id === streamId)
    await x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: streamId } })
    await stopped
    ws.send(JSON.stringify({ stream_id: streamId, ...variant }))
  }
  await receiptBarrier(ws)
  const receipts = insertReceipts(x)
  assert.equal(receipts.length, 4)
  assert.equal('errorCode' in receipts[0], false)
  assert.equal(receipts[1].errorCode, -99)
  assert.equal(receipts[2].errorCode, 0)
  for (const receipt of receipts.slice(0, 3)) assert.equal(receipt.errorMessage, 'Insertion cancelled')
  assert.equal(receipts[3].playedMs, 0)
  assert.equal(receipts[3].reason, 'stopped')
  assert.equal(JSON.stringify(receipts).includes('secret'), false)
})

test('prestart failures cannot settle an active, unknown or replayed insertion', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  await dispatchInsert(x, ws, 'ins_pending')
  await dispatchInsert(x, ws, 'ins_active')
  ws.send(JSON.stringify({ type: 'insert_started', stream_id: 'ins_active', actual_end_ms: 1200 }))
  await receiptBarrier(ws)
  for (const streamId of ['ins_pending', 'ins_active']) {
    const stopped = nextJson(ws, message => message.type === 'stop_insert' && message.stream_id === streamId)
    await x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: streamId } })
    await stopped
  }
  for (const message of [
    { type: 'insert_finished', stream_id: 'ins_pending', reason: 'completed' },
    { type: 'insert_finished', stream_id: 'ins_pending', reason: 'stopped', played_ms: -1 },
    { type: 'insert_finished', stream_id: 'ins_active', reason: 'stopped' },
    { type: 'insert_failed', stream_id: 'ins_active' },
    { type: 'insert_failed', stream_id: 'ins_active', error_code: -99, error_msg: {} },
    { type: 'insert_failed', stream_id: 'ins_pending', replay: true },
    { type: 'insert_failed', stream_id: 'ins_unsolicited' },
    { type: 'insert_failed', stream_id: 'ins_unsolicited', error_code: -99, error_msg: 'cancelled' },
    { type: 'insert_finished', stream_id: 'ins_unsolicited', reason: 'stopped' },
  ]) ws.send(JSON.stringify(message))
  await receiptBarrier(ws)
  assert.deepEqual(insertReceipts(x).map(receipt => receipt.type), ['insert_started'])
  ws.send(JSON.stringify({ type: 'insert_failed', stream_id: 'ins_pending' }))
  ws.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_active', reason: 'stopped', played_ms: 300 }))
  await receiptBarrier(ws)
  assert.deepEqual(insertReceipts(x).map(receipt => receipt.type), ['insert_started', 'insert_failed', 'insert_finished'])
})

test('owned prestart failure settles once regardless of unknown, missing or malformed diagnostic metadata', async t => {
  const variants = [{ error_code: -99, error_msg: 'secret diagnostic' }, {},
    { error_code: 1.5 }, { error_code: 2147483648 }, { error_code: -2147483649 },
    { error_code: null }, { error_code: 'secret code' }, { error_msg: null }, { error_msg: {} },
    { error_code: -1, error_msg: 'secret'.repeat(100) }]
  for (const cancellation of [false, true]) {
    for (const [index, fields] of variants.entries()) {
      await t.test(`${cancellation ? 'cancelled' : 'pending'} metadata variant ${index}`, async child => {
      // Each case has its own authenticated connection so exercising many
      // metadata variants does not exceed the production 40-frame rate cap.
      const x = await setup(child), ws = connect(x.url)
      await hello(ws, ['sentence_insert_v1'])
      const streamId = `ins_metadata_${cancellation}_${index}`
      await dispatchInsert(x, ws, streamId)
      if (cancellation) {
        const stopped = nextJson(ws, message => message.type === 'stop_insert' && message.stream_id === streamId)
        await x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: streamId } })
        await stopped
      }
      ws.send(JSON.stringify({ type: 'insert_failed', stream_id: streamId, ...fields }))
      ws.send(JSON.stringify({ type: 'insert_failed', stream_id: streamId, ...fields }))
      ws.send(JSON.stringify({ type: 'insert_started', stream_id: streamId, actual_end_ms: 1200 }))
      await receiptBarrier(ws)
      const receipts = insertReceipts(x).filter(receipt => receipt.streamId === streamId)
      assert.equal(receipts.length, 1)
      assert.equal(receipts[0].type, 'insert_failed')
      assert.equal(receipts[0].errorCode, index === 0 ? -99 : index === variants.length - 1 ? -1 : undefined)
      assert.equal(receipts[0].errorMessage, cancellation ? 'Insertion cancelled'
        : index === variants.length - 1 ? 'Audio download failed' : 'Insertion preparation failed')
      assert.equal(JSON.stringify(receipts).includes('secret'), false)
      })
    }
  }
})

test('failed and skipped insertions expose validated bounded fields and safe error text', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  await dispatchInsert(x, ws, 'ins_failed')
  await dispatchInsert(x, ws, 'ins_skipped')
  ws.send(JSON.stringify({ type: 'insert_failed', stream_id: 'ins_failed', error_code: -1,
    error_msg: 'https://secret:credential@example.test/?token=hidden <script>alert(1)</script>' }))
  ws.send(JSON.stringify({ type: 'insert_skipped', stream_id: 'ins_skipped', sentence_end_ms: 1200, current_ms: 2600 }))
  await receiptBarrier(ws)
  const [failed, skipped] = insertReceipts(x)
  assert.equal(failed.errorCode, -1)
  assert.equal(failed.errorMessage, 'Audio download failed')
  assert.equal(JSON.stringify(failed).includes('credential'), false)
  assert.equal(skipped.sentenceEndMs, 1200)
  assert.equal(skipped.currentMs, 2600)
})

test('invalid receipt fields, replay markers and unknown or narration IDs cannot change insertion state', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  const played = nextJson(ws, message => message.type === 'play_audio')
  await x.gateway.play({ ...insertScope(x.gateway), signal: new AbortController().signal, isCurrent: () => true,
    message: { type: 'play_audio', stream_id: 'narration_1' } })
  await played
  await assert.rejects(x.gateway.insert({ ...insertScope(x.gateway), message: insertMessage('narration_1') }), /STREAM_REUSED/)
  await dispatchInsert(x, ws)
  for (const message of [
    { type: 'insert_ready', ready: false },
    { type: 'insert_ready', ready: true, replay: true },
    { type: 'insert_ready', ready: true, stream_id: 'unknown' },
    { type: 'insert_ready', ready: true, stream_id: 'narration_1' },
    ...[-1, 1.5, '1200', null, 86400001, Number.MAX_SAFE_INTEGER + 1].map(actual_end_ms => ({ type: 'insert_started', actual_end_ms })),
    { type: 'insert_finished', reason: 'invalid', played_ms: 1 },
    { type: 'insert_finished', reason: 'completed', played_ms: -1 },
    { type: 'insert_failed', stream_id: 'unknown', error_code: -4 },
    { type: 'insert_failed', stream_id: 'narration_1' },
    { type: 'insert_failed', replay: true },
    { type: 'insert_skipped', sentence_end_ms: 1201, current_ms: 1400 },
    { type: 'insert_skipped', sentence_end_ms: 1200, current_ms: -1 },
  ]) ws.send(JSON.stringify({ stream_id: 'ins_1', ...message }))
  await receiptBarrier(ws)
  assert.deepEqual(insertReceipts(x), [])
  ws.send(JSON.stringify({ type: 'insert_started', stream_id: 'ins_1', actual_end_ms: 1196 }))
  await receiptBarrier(ws)
  assert.equal(insertReceipts(x).length, 1)
})

test('native commands reject wrong scope and invalid payloads before dispatch', async t => {
  const x = await setup(t), ws = connect(x.url)
  await hello(ws, ['sentence_insert_v1'])
  const scope = insertScope(x.gateway)
  for (const wrong of [{ tenantId: randomUUID() }, { roomId: 'another-room' }, { sessionId: 'stale-session' }, { deviceId: '112233445566' }]) {
    assert.equal(x.gateway.supportsSentenceInsert({ ...scope, ...wrong }), false)
    await assert.rejects(x.gateway.insert({ ...scope, ...wrong, message: insertMessage() }), {
      code: 'ROBOT_INSERT_NOT_SENT', message: 'ROBOT_OFFLINE_OR_UNBOUND',
    })
    await assert.rejects(x.gateway.stopInsert({ ...scope, ...wrong, message: { stream_id: 'ins_1' } }), /OFFLINE_OR_UNBOUND/)
  }
  for (const invalid of [{ sentence_end_ms: -1 }, { sentence_end_ms: 1.5 }, { sentence_end_ms: 86400001 },
    { stream_id: '' }, { stream_id: 'x'.repeat(129) }, { url: 'file:///tmp/audio.mp3' }, { url: 'https://user:password@example.test/' }]) {
    await assert.rejects(x.gateway.insert({ ...scope, message: { ...insertMessage(), ...invalid } }), {
      code: 'ROBOT_INSERT_NOT_SENT', message: 'ROBOT_INSERT_INVALID',
    })
  }
  const controller = new AbortController()
  controller.abort()
  assert.equal(await x.gateway.insert({ ...scope, signal: controller.signal, message: insertMessage() }), false)
  assert.equal(await x.gateway.insert({ ...scope, isCurrent: () => false, message: insertMessage() }), false)
  // Neither canceled attempt may reserve ownership of this ID.
  await dispatchInsert(x, ws)
})

test('rebound rooms and replacement connections cannot acknowledge or stop old insertions', async t => {
  const x = await setup(t), first = connect(x.url)
  await hello(first, ['sentence_insert_v1'])
  await dispatchInsert(x, first)
  const oldScope = insertScope(x.gateway)
  x.gateway.sync(identity, { room_id: 'room-2', name: 'Room Two' }, [])
  first.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_1', reason: 'completed', played_ms: 50 }))
  await receiptBarrier(first)
  assert.deepEqual(insertReceipts(x), [])
  await assert.rejects(x.gateway.stopInsert({ ...oldScope, roomId: 'room-2', message: { stream_id: 'ins_1' } }), /UNKNOWN_STREAM/)
  x.gateway.sync(identity, { room_id: 'room-1', name: 'Room One' }, [])
  first.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_1', reason: 'completed', played_ms: 50 }))
  await receiptBarrier(first)
  assert.deepEqual(insertReceipts(x), [])
  const second = connect(x.url)
  await hello(second, ['sentence_insert_v1'])
  second.send(JSON.stringify({ type: 'insert_finished', stream_id: 'ins_1', reason: 'completed', played_ms: 50 }))
  await receiptBarrier(second)
  assert.deepEqual(insertReceipts(x), [])
  await assert.rejects(x.gateway.insert({ ...oldScope, message: insertMessage('ins_2') }), /OFFLINE_OR_UNBOUND/)
  await assert.rejects(x.gateway.stopInsert({ ...insertScope(x.gateway), message: { stream_id: 'ins_1' } }), /UNKNOWN_STREAM/)
})

test('an unknown insert failure keeps the board reason, sanitised and bounded', async t => {
  const x = await setup(t, { production: true, tlsProxyAddresses: ['127.0.0.1'], robotSentenceInsertEnabled: true })
  const ws = connect(x.url, { headers: { 'x-forwarded-proto': 'https' } })
  await hello(ws, ['sentence_insert_v1'])
  await dispatchInsert(x, ws, 'ins_diag')
  const lines = []
  const original = console.info
  console.info = value => { lines.push(String(value)) }
  try {
    ws.send(JSON.stringify({ type: 'insert_failed', stream_id: 'ins_diag', error_code: -5,
      error_msg: 'GET https://livecast.miaofei.cc/robot-media/abc?signature=SECRET failed token=' + 'Z'.repeat(48) }))
    await receiptBarrier(ws)
  } finally { console.info = original }
  const diagnostic = lines.map(line => JSON.parse(line)).find(entry => entry.type === 'insert_failure_diagnostic')
  assert.equal(diagnostic.errorCode, -5)
  assert.equal(diagnostic.knownErrorCode, false)
  assert.ok(diagnostic.deviceMessage.length <= 120, 'device message must stay bounded')
  assert.ok(!diagnostic.deviceMessage.includes('https://'), 'URLs must be stripped')
  assert.ok(!diagnostic.deviceMessage.includes('Z'.repeat(32)), 'long tokens must be stripped')
})

async function legacyGatewaySetup(t) {
  const server = createServer(), legacyEvents = [], receipts = []
  const gateway = createRobotGateway({ server, inventory: [identity],
    onHello: current => gateway.sync(current, { room_id: 'room-1', name: 'Room One' }, []),
    onLegacyEvent: event => legacyEvents.push(event), onReceipt: receipt => receipts.push(receipt) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `ws://127.0.0.1:${server.address().port}/ws/livecast`
  t.after(async () => { gateway.close(); await new Promise(resolve => server.close(resolve)) })
  return { gateway, legacyEvents, receipts, url }
}

test('legacy events require hello feature and binding, use server identity, and leave native receipts intact', async t => {
  const x = await legacyGatewaySetup(t)
  const plain = connect(x.url)
  await hello(plain)
  const denied = nextJson(plain, message => message.type === 'error' && message.code === 4006)
  plain.send(JSON.stringify({ type: 'legacy_event', event: { type: 'robot_state', ts: 1, state: 'READY' } }))
  await denied
  assert.equal(x.legacyEvents.length, 0)
  plain.close()
  await once(plain, 'close')

  const ws = connect(x.url)
  await hello(ws, ['legacy_ws_v1'])
  ws.send(JSON.stringify({ type: 'legacy_event', device_id: deviceId,
    event: { type: 'robot_state', ts: 2, state: 'READY', map_name: 'map-a', map_status: 'ready' } }))
  await receiptBarrier(ws)
  assert.equal(x.legacyEvents.length, 1)
  assert.equal(x.legacyEvents[0].tenantId, tenantId)
  assert.equal(x.legacyEvents[0].roomId, 'room-1')
  assert.equal(x.legacyEvents[0].sessionId, x.gateway.sessionId(deviceId))
  assert.equal(x.legacyEvents[0].event.map_name, 'map-a')
  for (const event of [
    { type: 'unknown_event', command_id: 'x' },
    { type: 'robot_state', ts: 3, state: 'READY', tenantId: 'forged' },
    { type: 'error', code: 'X', message: 'bad', command_id: 'x'.repeat(129) },
  ]) ws.send(JSON.stringify({ type: 'legacy_event', event }))
  ws.send(JSON.stringify({ type: 'audio_finished', stream_id: 'native-still-works', reason: 'completed',
    played_ms: 40, completion_basis: 'estimated' }))
  await receiptBarrier(ws)
  assert.equal(x.legacyEvents.length, 1)
  assert.equal(x.receipts.at(-1).streamId, 'native-still-works')
  assert.equal(x.receipts.at(-1).completionBasis, 'estimated')

  x.gateway.sync(identity, null, [])
  const unbound = nextJson(ws, message => message.type === 'error' && message.code === 4006)
  ws.send(JSON.stringify({ type: 'legacy_event', event: { type: 'robot_state', ts: 4, state: 'READY' } }))
  await unbound
  assert.equal(x.legacyEvents.length, 1)
  ws.close()
  await once(ws, 'close')
})

test('legacyCommand enforces exact tenant room device session feature and command schema', async t => {
  const x = await legacyGatewaySetup(t), ws = connect(x.url)
  await hello(ws, ['legacy_ws_v1'])
  const scope = { tenantId, roomId: 'room-1', deviceId, sessionId: x.gateway.sessionId(deviceId) }
  const command = { command_id: 'cmd-1', action: 'set_goal', map_name: 'map-a',
    path_name: 'path-a', goal_id: 4, goal_object: 'car' }
  for (const wrong of [{ tenantId: randomUUID() }, { roomId: 'room-2' },
    { deviceId: '112233445566' }, { sessionId: 'stale' }, { sessionId: undefined }]) {
    await assert.rejects(x.gateway.legacyCommand({ ...scope, ...wrong, message: command }), /ROBOT_OFFLINE_OR_UNBOUND/)
  }
  for (const message of [{ ...command, action: 'emergency_stop' }, { ...command, command_id: '' },
    { ...command, goal_id: 1.5 }, { ...command, command_id: undefined },
    { command_id: 'bad-map', action: 'switch_map', map_name: 'map-a', tenantId }]) {
    await assert.rejects(x.gateway.legacyCommand({ ...scope, message }), /ROBOT_LEGACY_INVALID/)
  }
  const delivered = nextJson(ws, message => message.type === 'legacy_command')
  assert.equal(await x.gateway.legacyCommand({ ...scope, message: command }), true)
  assert.deepEqual(await delivered, { type: 'legacy_command', ...command })

  x.gateway.sync(identity, null, [])
  await assert.rejects(x.gateway.legacyCommand({ ...scope, message: command }), /ROBOT_OFFLINE_OR_UNBOUND/)
  const replacement = connect(x.url)
  await hello(replacement, ['touch'])
  await assert.rejects(x.gateway.legacyCommand({ tenantId, roomId: 'room-1', deviceId,
    sessionId: x.gateway.sessionId(deviceId), message: command }), /ROBOT_LEGACY_UNSUPPORTED/)
  replacement.close()
  await once(replacement, 'close')
})
