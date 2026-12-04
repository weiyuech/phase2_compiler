import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerRobotDevices } from '../server/robot-devices.js'
import { deviceCode } from '../server/runtime/robot-gateway.js'

const origin = 'http://127.0.0.1:4173'
const deviceId = 'AABBCCDDEEFF'
const token = 'Robot-priority-test-token-012345678901234567890'
const inventoryFor = tenantId => [{ deviceId, tenantId, name: 'Test robot', deviceCode: deviceCode(deviceId), tokenHash: createHash('sha256').update(token).digest('hex') }]

async function next(ws, predicate = () => true, ms = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error('Timed out waiting for robot command')) }, ms)
    const onMessage = raw => {
      let value
      try { value = JSON.parse(raw) } catch { return }
      if (!predicate(value)) return
      clearTimeout(timer); ws.off('message', onMessage); resolve(value)
    }
    ws.on('message', onMessage)
  })
}

async function fixture(t, route = 'tts', probeService, { holdLookahead = false, roundText = '第一句。第二句。第三句。', waitForReply } = {}) {
  const database = await createDatabase(); await database.migrate()
  let app = await buildApp({ database, origin })
  const registered = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { name: 'priority-owner', email: `${randomUUID()}@example.test`, password: 'robot-priority-password' }, headers: { origin, 'x-livecast-request': '1' } })
  assert.equal(registered.statusCode, 201, registered.body)
  const tenantId = registered.json().user.tenantId
  const headers = { origin, 'x-livecast-request': '1', cookie: registered.headers['set-cookie'].split(';')[0], 'x-csrf-token': registered.json().csrfToken }
  const room = (await app.inject({ method: 'POST', url: '/api/v1/rooms', headers, payload: { name: 'Priority room' } })).json().room
  const program = (await app.inject({ method: 'GET', url: `/api/v1/rooms/${room.id}/program`, headers })).json().program
  const saved = await app.inject({ method: 'PUT', url: `/api/v1/rooms/${room.id}/program`, headers,
    payload: { revision: program.revision, stationaryText: '第一句。第二句。第三句。' } })
  assert.equal(saved.statusCode, 200, saved.body)
  await app.close()
  const prepared = []
  let lookaheadSignal
  let releaseReply
  const replyGate = new Promise(resolve => { releaseReply = resolve })
  const prepareAudio = async input => {
    prepared.push({ source: input.source, text: input.text, iteration: input.iteration, previousText: input.previousText, signal: input.signal })
    if (holdLookahead && input.source === 'stationary' && input.iteration === 2) {
      lookaheadSignal = input.signal
      await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }))
      throw new Error('lookahead cancelled')
    }
    if (input.source === 'barrage') await (waitForReply ? waitForReply(input.text) : replyGate)
    const plan = route === 'tts' ? input.stationaryPlan || { fingerprint: 'test-fingerprint', text: roundText, sentences: [roundText] } : null
    return { url: `https://audio.example/${input.source}-${input.iteration ?? input.text}.mp3`, durationMs: 1000,
      ...(input.source === 'stationary' ? { route, stationaryPlan: plan } : {}) }
  }
  app = await buildApp({ database, origin, extensionRoutes: server => registerRobotDevices(server,
    { inventory: inventoryFor(tenantId), prepareAudio, probeService, production: false }) })
  t.after(async () => { await app.close(); await database.close() })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const clientId = randomUUID()
  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws/livecast`, { headers: {
    'device-id': deviceId, 'device-code': deviceCode(deviceId), authorization: `Bearer ${token}`,
    'client-id': clientId, 'protocol-version': '1',
  } })
  await once(ws, 'open')
  const synced = next(ws, message => message.type === 'points_sync')
  ws.send(JSON.stringify({ type: 'hello', version: 1, device_id: deviceId, device_code: deviceCode(deviceId), client_id: clientId }))
  await synced
  const rebound = next(ws, message => message.type === 'points_sync' && message.room_id === room.id)
  const bound = await app.inject({ method: 'PUT', url: `/api/v1/rooms/${room.id}/device`, headers, payload: { deviceCode: deviceCode(deviceId) } })
  assert.equal(bound.statusCode, 200, bound.body)
  await rebound
  t.after(async () => { if (ws.readyState === WebSocket.OPEN) { ws.close(); await once(ws, 'close') } })
  const play = input => app.robotRuntime.play({ tenantId, roomId: room.id, ...input })
  const stop = source => app.robotRuntime.stop({ tenantId, roomId: room.id, source })
  const receipt = message => ws.send(JSON.stringify(message))
  const status = () => app.robotRuntime.status({ tenantId, roomId: room.id })
  return { ws, play, stop, receipt, status, prepared, releaseReply, getLookaheadSignal: () => lookaheadSignal }
}

test('prepared replies drain in order at whole-round boundaries, and unfinished work yields to ready commentary', async t => {
  let unblockLast
  const lastGate = new Promise(resolve => { unblockLast = resolve })
  const x = await fixture(t, 'tts', undefined, { waitForReply: text => text === 'third' ? lastGate : undefined })
  const first = next(x.ws, message => message.type === 'play_audio')
  await x.play({ source: 'stationary', loop: true })
  const current = await first
  const preparedReply = text => {
    let onPrepared
    const ready = new Promise(resolve => { onPrepared = resolve })
    const dispatch = x.play({ source: 'barrage', text, onPrepared })
    return { ready, dispatch }
  }
  const one = preparedReply('first')
  await one.ready
  const two = preparedReply('second')
  await two.ready
  const three = preparedReply('third')
  assert.equal((await x.status()).playback.streamId, current.stream_id)
  assert.deepEqual(x.prepared.filter(item => item.source === 'stationary').map(item => [item.iteration, item.previousText]),
    [[1, ''], [2, '第一句。第二句。第三句。']])

  const finish = command => {
    const nextPlay = next(x.ws, message => message.type === 'play_audio' && message.stream_id !== command.stream_id)
    x.receipt({ type: 'audio_finished', stream_id: command.stream_id, reason: 'completed' })
    return nextPlay
  }
  const firstReply = await finish(current)
  assert.match(firstReply.url, /barrage-first\.mp3$/)
  assert.equal((await one.dispatch).streamId, firstReply.stream_id)
  const secondReply = await finish(firstReply)
  assert.match(secondReply.url, /barrage-second\.mp3$/)
  assert.equal((await two.dispatch).streamId, secondReply.stream_id)
  const secondRound = await finish(secondReply)
  assert.match(secondRound.url, /stationary-2\.mp3$/)
  unblockLast()
  await three.ready
  assert.equal((await x.status()).playback.streamId, secondRound.stream_id)
  const lastReply = await finish(secondRound)
  assert.match(lastReply.url, /barrage-third\.mp3$/)
  assert.equal((await three.dispatch).streamId, lastReply.stream_id)
  const thirdRound = await finish(lastReply)
  assert.match(thirdRound.url, /stationary-3\.mp3$/)
  assert.equal(x.prepared.filter(item => item.source === 'stationary' && item.iteration === 2).length, 1)
})

test('whole rounds prepare one iteration ahead and stop cancels the prepared round', async t => {
  const x = await fixture(t, 'tts', undefined, { roundText: '一句。' })
  const first = next(x.ws, message => message.type === 'play_audio')
  await x.play({ source: 'stationary', loop: true })
  const command = await first
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(x.prepared.map(item => [item.iteration, item.previousText]), [[1, ''], [2, '一句。']])
  assert.equal((await x.status()).playback.streamId, command.stream_id)
  await x.stop('stationary')
  assert.ok(x.prepared.every(item => item.signal.aborted))
  assert.equal((await x.status()).stationaryEnabled, false)
})

test('turning off one feature does not clear the other and MP3 waits until track end', async t => {
  const x = await fixture(t, 'mp3')
  const first = next(x.ws, message => message.type === 'play_audio')
  await x.play({ source: 'stationary', loop: true })
  const a = await first
  const reply = x.play({ source: 'barrage', text: '介绍一下体验区' })
  x.releaseReply()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await x.status()).stationary.resumeMode, 'track-boundary')
  assert.equal((await x.status()).playback.streamId, a.stream_id)
  const barrage = next(x.ws, message => message.type === 'play_audio' && message.stream_id !== a.stream_id)
  x.receipt({ type: 'audio_finished', stream_id: a.stream_id, reason: 'completed' })
  const b = await barrage
  assert.equal(b.point_id, 'barrage')
  await reply
  await x.stop('stationary')
  assert.equal((await x.status()).stationaryEnabled, false)
  assert.equal((await x.status()).playback.streamId, b.stream_id)
  await x.stop('barrage')
  assert.equal((await x.status()).playback.status, 'idle')
})

test('turning barrage off clears prepared and in-progress replies and preserves the next ready round', async t => {
  let unblock
  const gate = new Promise(resolve => { unblock = resolve })
  const x = await fixture(t, 'tts', undefined, {
    waitForReply: text => text === 'unfinished' ? gate : undefined,
  })
  const first = next(x.ws, command => command.type === 'play_audio')
  await x.play({ source: 'stationary', loop: true })
  const command = await first
  let ready
  const prepared = new Promise(resolve => { ready = resolve })
  const queued = x.play({ source: 'barrage', text: 'ready', onPrepared: ready })
  await prepared
  const unfinished = x.play({ source: 'barrage', text: 'unfinished', onPrepared() {} })
  for (let i = 0; i < 80 && !x.prepared.some(item => item.text === 'unfinished'); i++) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.ok(x.prepared.some(item => item.text === 'unfinished'))
  await x.stop('barrage')
  unblock()
  assert.deepEqual((await Promise.all([queued, unfinished])).map(item => item.status), ['abandoned', 'abandoned'])
  assert.ok(x.prepared.filter(item => item.source === 'barrage').every(item => item.signal.aborted))
  assert.equal((await x.status()).playback.streamId, command.stream_id)
  const resumed = next(x.ws, message => message.type === 'play_audio')
  x.receipt({ type: 'audio_finished', stream_id: command.stream_id, reason: 'completed' })
  assert.match((await resumed).url, /stationary-2\.mp3$/)
})

test('a failed provider preflight leaves stationary off and sends nothing to the device', async t => {
  const x = await fixture(t, 'tts', async () => { throw Object.assign(new Error('定点模型检查失败'), { statusCode: 422 }) })
  await assert.rejects(x.play({ source: 'stationary', loop: true }), /定点模型检查失败/)
  assert.equal((await x.status()).stationaryEnabled, false)
  assert.equal(x.prepared.length, 0)
})

test('stopping stationary cancels its one pending lookahead and a late receipt cannot restart it', async t => {
  const x = await fixture(t, 'tts', undefined, { holdLookahead: true })
  const first = next(x.ws, message => message.type === 'play_audio')
  await x.play({ source: 'stationary', loop: true })
  const command = await first
  for (let i = 0; i < 20 && !x.getLookaheadSignal(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(x.getLookaheadSignal(), 'lookahead started while the first round was playing')
  await x.stop('stationary')
  assert.equal(x.getLookaheadSignal().aborted, true)
  x.receipt({ type: 'audio_finished', stream_id: command.stream_id, reason: 'completed' })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await x.status()).stationaryEnabled, false)
  assert.equal(x.prepared.filter(item => item.source === 'stationary').length, 2)
})
