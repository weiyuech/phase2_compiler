import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaybackCoordinator } from '../server/runtime/playback-coordinator.js'

const scope = { tenantId: 'a', roomId: 'room', deviceId: 'dev', pointId: 'p1' }
const audio = { url: 'https://audio.example/asset.mp3' }
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b }); return { promise, resolve, reject } }

for (const failOld of [false, true]) test(`superseded preparation ${failOld ? 'failure' : 'success'} is silent`, async () => {
  const first = deferred(), calls = [], events = []
  const coordinator = new PlaybackCoordinator({ prepareAudio: request => request.pointId === 'p1' ? first.promise : audio,
    gateway: { play: value => calls.push(value) }, emit: event => events.push(event) })
  const a = coordinator.select(scope)
  const b = await coordinator.select({ ...scope, pointId: 'p2' })
  const count = events.length
  failOld ? first.reject(new Error('late private error')) : first.resolve(audio)
  assert.equal((await a).status, 'abandoned')
  assert.equal(events.length, count)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].message.point_id, 'p2')
  assert.equal(b.status, 'dispatched')
})

test('stationary failure stage survives polling without exposing the provider error', async () => {
  for (const stage of ['prepare_audio', 'dispatch']) {
    const fail = () => { throw new Error('private upstream response') }
    const coordinator = new PlaybackCoordinator({ prepareAudio: stage === 'prepare_audio' ? fail : () => audio,
      gateway: { play: fail } })
    const result = await coordinator.select({ ...scope, source: 'stationary' })
    const snapshot = coordinator.snapshot(scope)
    assert.equal(snapshot.status, 'failed')
    assert.equal(snapshot.failureStage, stage)
    assert.equal(result.failureStage, stage)
    assert.doesNotMatch(JSON.stringify([result, snapshot]), /private upstream response/)
  }
})

test('stream ids allocated only after preparation; duplicate window device scoped', async () => {
  const work = deferred(), calls = []
  let now = 1000
  const coordinator = new PlaybackCoordinator({ now: () => now, prepareAudio: () => work.promise, gateway: { play: v => calls.push(v) } })
  const first = coordinator.select(scope)
  assert.equal(coordinator.snapshot(scope).streamId, null)
  assert.equal((await coordinator.select(scope)).status, 'duplicate')
  const other = coordinator.select({ ...scope, deviceId: 'other' })
  const tenant = coordinator.select({ ...scope, tenantId: 'b' })
  work.resolve(audio)
  await Promise.all([first, other, tenant])
  assert.equal(calls.length, 3)
  assert.equal(new Set(calls.map(c => c.message.stream_id)).size, 3)
  now += 2000
  assert.equal((await coordinator.select(scope)).status, 'dispatched')
})

test('receipts require tenant/device/stream ownership; replay never advances; live completion once', async () => {
  const advanced = []
  const c = new PlaybackCoordinator({ prepareAudio: () => audio, gateway: { play() {} }, onAdvance: s => advanced.push(s) })
  const result = await c.select(scope)
  const receipt = { ...scope, streamId: result.streamId, type: 'audio_finished', reason: 'completed' }
  assert.equal(c.receipt({ ...receipt, tenantId: 'b' }).status, 'archived')
  assert.equal(c.receipt({ ...receipt, deviceId: 'other' }).status, 'archived')
  assert.equal(c.receipt({ ...receipt, replay: true }).status, 'archived')
  assert.equal(advanced.length, 0)
  assert.equal(c.snapshot(scope).status, 'dispatched')
  assert.equal(c.receipt(receipt).status, 'completed')
  assert.equal(c.receipt(receipt).status, 'archived')
  assert.equal(advanced.length, 1)
})

test('late receipt cannot replace newer stream and archives are bounded', async () => {
  const c = new PlaybackCoordinator({ maxArchive: 3, prepareAudio: () => audio, gateway: { play() {} } })
  const a = await c.select(scope)
  const b = await c.select({ ...scope, pointId: 'p2' })
  for (let i=0; i<8; i++) c.receipt({ ...scope, streamId: a.streamId, type: 'audio_finished', reason: 'completed' })
  assert.equal(c.snapshot(scope).streamId, b.streamId)
  assert.equal(c.archive.length, 3)
})

test('zero-played completion is terminal for positive-duration robot audio, including receipts during dispatch', async () => {
  const mediaAccess = { head: false, get: false }, events = [], advances = []
  const c = new PlaybackCoordinator({
    prepareAudio: () => ({ ...audio, durationMs: 1200, mediaAccess }),
    emit: event => events.push(event), onAdvance: state => advances.push(state),
    gateway: { play({ message }) {
      mediaAccess.head = true
      c.receipt({ ...scope, streamId: message.stream_id, type: 'audio_finished', reason: 'completed', playedMs: 0 })
    } },
  })
  const result = await c.select(scope)
  assert.equal(result.status, 'failed')
  assert.equal(result.error, 'ROBOT_ZERO_PLAYED')
  assert.deepEqual(result.diagnostics, { durationMs: 1200, playedMs: 0, audioStarted: false, mediaAccess: { head: true, get: false } })
  assert.doesNotMatch(JSON.stringify(result), /audio\.example/)
  assert.equal(events.filter(event => event.status === 'failed').length, 1)
  assert.equal(c.receipt({ ...scope, streamId: result.streamId, type: 'audio_finished', reason: 'completed', playedMs: 800 }).status, 'archived')
  assert.deepEqual(advances, [])
})

test('zero-played guard preserves browser, older, replay and stopped receipts', async () => {
  for (const [deviceId, durationMs, reason, playedMs, replay, expected] of [
    ['browser:room', 1200, 'completed', 0, false, 'completed'],
    ['dev', undefined, 'completed', 0, false, 'completed'],
    ['dev', 0, 'completed', 0, false, 'completed'],
    ['dev', 1200, 'completed', undefined, false, 'completed'],
    ['dev', 1200, 'completed', 900, false, 'completed'],
    ['dev', 1200, 'stopped', 0, false, 'stopped'],
    ['dev', 1200, 'completed', 0, true, 'completed'],
  ]) {
    const advances = []
    const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs }), gateway: { play() {} },
      onAdvance: state => advances.push(state) })
    const selected = { ...scope, deviceId }
    const { streamId } = await c.select(selected)
    if (replay) c.disconnect(selected)
    const result = c.receipt({ ...selected, streamId, type: 'audio_finished', reason, playedMs, replay })
    assert.equal(result.status, expected)
    assert.equal(result.error, undefined)
    assert.equal(advances.length, !replay && expected === 'completed' ? 1 : 0)
  }
})

test('a late first robot start gets a full receipt window and duplicate starts cannot prolong it', async () => {
  let now = 0
  const c = new PlaybackCoordinator({ now: () => now, prepareAudio: () => ({ ...audio, durationMs: 60000 }), gateway: { play() {} } })
  const { streamId } = await c.select(scope)
  const start = { ...scope, streamId, type: 'audio_started' }
  now = 45000
  c.receipt(start)
  now = 91000
  c.expire()
  assert.equal(c.snapshot(scope).status, 'playing')
  c.receipt(start)
  now = 135001
  c.expire()
  assert.equal(c.snapshot(scope).status, 'unknown')
  assert.equal(c.receipt(start).status, 'archived')
})

test('robot failure captures only measured receipt and media access fields', async () => {
  const mediaAccess = { head: true, get: true, signature: 'private-token' }
  const events = [], advances = []
  const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, mediaAccess, durationMs: 12000 }),
    gateway: { play() {} }, emit: event => events.push(event), onAdvance: state => advances.push(state) })
  const { streamId } = await c.select(scope)
  c.receipt({ ...scope, streamId, type: 'audio_started' })
  const failed = c.receipt({ ...scope, streamId, type: 'audio_finished', reason: 'failed', playedMs: 6500 })
  assert.deepEqual(failed.diagnostics, { playedMs: 6500, durationMs: 12000, audioStarted: true, mediaAccess: { head: true, get: true } })
  assert.equal(failed.error, 'ROBOT_PLAYBACK_FAILED')
  assert.match(failed.detail, /6500 毫秒/)
  assert.match(failed.detail, /12000 毫秒/)
  assert.deepEqual(events.at(-1), { type: 'playback', ...failed })
  assert.deepEqual(c.snapshot(scope), failed)
  assert.doesNotMatch(JSON.stringify([failed, c.archive, events]), /audio\.example|private-token/)
  assert.equal(c.receipt({ ...scope, streamId, type: 'audio_finished', reason: 'completed' }).status, 'archived')
  assert.deepEqual(advances, [])
})

test('recovered robot failure preserves unknown measurements and settles the original stream', async () => {
  const advances = []
  const c = new PlaybackCoordinator({ prepareAudio: () => audio, gateway: { play() {} }, onAdvance: state => advances.push(state) })
  const { streamId } = await c.select(scope)
  c.disconnect(scope)
  const failed = c.receipt({ ...scope, streamId, replay: true, type: 'audio_finished', reason: 'failed' })
  assert.equal(failed.status, 'failed')
  assert.deepEqual(failed.diagnostics, { audioStarted: false, mediaAccess: null })
  assert.match(failed.detail, /未回报已播放时长/)
  assert.deepEqual(advances, [])
})

test('stop cancels preparing job without device write, frees bounded device capacity', async () => {
  const prep = deferred(), calls = []
  const c = new PlaybackCoordinator({ maxDevices: 1, prepareAudio: () => prep.promise, gateway: { play: x => calls.push(x) } })
  const pending = c.select(scope)
  await assert.rejects(c.select({ ...scope, deviceId: 'second' }), /CAPACITY/)
  await c.stop(scope)
  prep.resolve(audio)
  assert.equal((await pending).status, 'abandoned')
  assert.equal(calls.length, 0)
  assert.equal((await c.select({ ...scope, deviceId: 'second' })).status, 'dispatched')
})

test('gateway guard prevents delayed superseded transport write', async () => {
  const gate = deferred(), sent = []
  const c = new PlaybackCoordinator({ prepareAudio: () => audio, gateway: { async play(request) {
    if (request.message.point_id === 'p1') await gate.promise
    if (request.isCurrent() && !request.signal.aborted) sent.push(request.message)
  } } })
  const a = c.select(scope)
  await Promise.resolve()
  const b = await c.select({ ...scope, pointId: 'p2' })
  gate.resolve()
  assert.equal((await a).status, 'abandoned')
  assert.equal(b.status, 'dispatched')
  assert.deepEqual(sent.map(x => x.point_id), ['p2'])
})

test('late stop completion cannot publish stopped state over a new selection', async () => {
  const stopped=deferred(), events=[]
  const c=new PlaybackCoordinator({prepareAudio:()=>audio,emit:e=>events.push(e),gateway:{play(){},stop:()=>stopped.promise}})
  await c.select(scope)
  const stop=c.stop(scope)
  await c.select({...scope,pointId:'p2'})
  const count=events.length
  stopped.resolve()
  await stop
  assert.equal(events.length,count)
  assert.equal(c.snapshot(scope).pointId,'p2')
})

test('billing is reserved before dispatch and settled before continuous advancement', async () => {
  const settlement = deferred(), order = []
  const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000, route: 'mp3' }),
    billing: { begin: async input => { order.push(['begin', input.category]); return { allowedDurationMs: 1000 } },
      progress: async input => { order.push(['meter', input.playedMs]); if (input.terminal) await settlement.promise } },
    gateway: { play: () => order.push(['dispatch']) }, onAdvance: () => order.push(['advance']) })
  const { streamId } = await c.select(scope)
  assert.deepEqual(order, [['begin', 'mp3'], ['dispatch']])
  await c.receiptAsync({ ...scope, streamId, type: 'audio_started' })
  const done = c.receiptAsync({ ...scope, streamId, type: 'audio_finished', reason: 'completed', playedMs: 800 })
  await Promise.resolve()
  assert.equal(order.some(([type]) => type === 'advance'), false)
  settlement.resolve()
  await done
  assert.deepEqual(order.slice(-2), [['meter', 800], ['advance']])
  await c.receiptAsync({ ...scope, streamId, type: 'audio_finished', reason: 'completed', playedMs: 1000 })
  assert.equal(order.filter(([type]) => type === 'advance').length, 1)
  assert.equal(order.filter(([type]) => type === 'meter').length, 2)
})

test('billing categories follow actual live source and route, including archived TTS MP3', async () => {
  for (const [source, route, expected] of [['stationary', 'mp3', 'mp3'], ['stationary', 'tts', 'tts'],
    ['shortcut', 'tts', 'mp3'], ['point', 'mp3', 'mp3'], ['point', 'tts', 'tts'], ['barrage', 'mp3', 'barrage']]) {
    let category
    const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000, route }),
      billing: { begin: async input => { category = input.category; return { allowedDurationMs: 1000 } }, progress: async () => ({}) },
      gateway: { play() {} } })
    await c.select({ ...scope, source })
    assert.equal(category, expected)
  }
})

test('zero balance blocks preparation and dispatch with actionable billing failure', async () => {
  let prepared = false, dispatched = false
  const c = new PlaybackCoordinator({ billing: { assertCanPlay() { throw Object.assign(new Error('insufficient'), { code: 'BILLING_INSUFFICIENT' }) } },
    prepareAudio: () => { prepared = true; return audio }, gateway: { play() { dispatched = true } } })
  const result = await c.select(scope)
  assert.equal(result.error, 'BILLING_INSUFFICIENT')
  assert.match(result.detail, /充值/)
  assert.equal(prepared, false)
  assert.equal(dispatched, false)
})

test('only known authenticated streams settle; manual stop retains final actual position', async () => {
  const usage = []
  const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000 }),
    billing: { begin: async () => ({ allowedDurationMs: 1000 }), progress: async input => usage.push(input) }, gateway: { play() {}, stop() {} } })
  const selected = { ...scope, transport: 'browser', deviceId: 'browser:room', sessionId: 'claim' }
  const { streamId } = await c.select(selected)
  await c.receiptAsync({ ...selected, streamId, type: 'audio_started', playedMs: 0 })
  await c.receiptAsync({ ...selected, streamId: 'future-stream', type: 'audio_finished', reason: 'completed', playedMs: 1000 })
  await c.stop(selected)
  const count = usage.length
  await c.receiptAsync({ ...selected, sessionId: 'other', streamId, type: 'audio_finished', reason: 'stopped', playedMs: 500 })
  assert.equal(usage.length, count)
  await c.receiptAsync({ ...selected, streamId, type: 'audio_finished', reason: 'stopped', playedMs: 500 })
  assert.equal(usage.at(-1).playedMs, 500)
  assert.equal(usage.at(-1).terminal, true)
  assert.equal(c.snapshot(selected).status, 'idle')
})

test('missing robot duration is inferred only for confirmed completed playback', async () => {
  for (const [started, reason, expected] of [[false, 'completed', 0], [true, 'completed', 1000], [true, 'failed', 0]]) {
    const usage = []
    const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000 }),
      billing: { begin: async () => ({ allowedDurationMs: 1000 }), progress: async input => usage.push(input) }, gateway: { play() {} } })
    const { streamId } = await c.select(scope)
    if (started) await c.receiptAsync({ ...scope, streamId, type: 'audio_started' })
    await c.receiptAsync({ ...scope, streamId, type: 'audio_finished', reason })
    assert.equal(usage.at(-1).playedMs, expected)
  }
})

test('robot affordable budget stops transport without inventing consumption', async t => {
  const stops = [], usage = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000 }),
    billing: { begin: async () => ({ allowedDurationMs: 50 }), progress: async input => usage.push(input) },
    gateway: { play() {}, stop: input => stops.push(input) } })
  const { streamId } = await c.select(scope)
  await c.receiptAsync({ ...scope, streamId, type: 'audio_started' })
  t.mock.timers.tick(50)
  assert.equal(stops.length, 1)
  assert.equal(stops[0].message.stream_id, streamId)
  assert.equal(usage.at(-1).playedMs, 0)
  await c.receiptAsync({ ...scope, streamId, type: 'audio_finished', reason: 'stopped', playedMs: 49 })
  assert.equal(usage.at(-1).playedMs, 49)
})

test('paused browser position is cumulative, scoped to its claim, and expired credit cannot resume', async () => {
  const usage = [], stops = []
  let expired = false
  const selected = { ...scope, deviceId: 'browser:room', transport: 'browser', sessionId: 'claim' }
  const c = new PlaybackCoordinator({ prepareAudio: () => ({ ...audio, durationMs: 1000, route: 'mp3' }),
    billing: { begin: async () => ({ allowedDurationMs: 1000 }), progress: async input => { usage.push(input); return { terminal: expired } } },
    gateway: { play() {}, stop: input => stops.push(input) } })
  const { streamId } = await c.select(selected)
  await c.receiptAsync({ ...selected, streamId, type: 'audio_started' })
  const suspended = c.suspend(selected)
  assert.equal((await c.pausedReceipt(suspended, { ...selected, sessionId: 'other', streamId, playedMs: 800 })).status, 'stale')
  await c.pausedReceipt(suspended, { ...selected, streamId, playedMs: 250 })
  await c.pausedReceipt(suspended, { ...selected, streamId, playedMs: 250 })
  assert.deepEqual(usage.map(item => item.playedMs), [0, 250, 250])
  expired = true
  assert.equal(await c.resumeBilling(suspended), false)
  assert.equal(stops.length, 1)
})
