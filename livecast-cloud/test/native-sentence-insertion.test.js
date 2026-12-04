import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaybackCoordinator } from '../server/runtime/playback-coordinator.js'
import { playBarrageReply } from '../server/runtime/barrage-reply-window.js'

const scope = { tenantId: 'tenant', roomId: 'room', deviceId: 'robot', sessionId: 'session', transport: 'native' }
const mainAudio = { url: 'https://audio.example/main.mp3', durationMs: 10000, sentenceEndMs: [2000, 6000, 9000] }
const replyAudio = { url: 'https://audio.example/reply.mp3', durationMs: 1000 }
const tick = () => new Promise(resolve => setImmediate(resolve))

async function setup(t, options = {}) {
  const calls = [], meters = [], advanced = [], events = []
  let now = 0
  const c = new PlaybackCoordinator({
    robotSentenceInsertEnabled: options.enabled ?? true, insertCancelTimeoutMs: options.cancelTimeoutMs ?? 3000,
    // Lifecycle tests keep a short lead so their fixtures stay readable; the
    // production default (8s preload lead) has its own test below.
    minInsertLeadMs: options.minLeadMs ?? 1000, insertDefaultLeadMs: options.defaultLeadMs ?? 0,
    now: () => now, prepareAudio: input => input.source === 'barrage' ? replyAudio : mainAudio,
    billing: options.billing === false ? undefined : {
      assertCanPlay: async () => {},
      begin: async input => ({ allowedDurationMs: options.allowedDurationMs ?? input.durationMs }),
      progress: async input => { meters.push(input); return options.progress?.(input) || { terminal: input.terminal } },
    },
    gateway: {
      play: input => calls.push(input.message), stop: input => calls.push(input.message),
      supportsSentenceInsert: () => options.supported !== false,
      ...(options.supportsSentenceBoundaries ? { supportsSentenceBoundaries: () => true } : {}),
      insert: input => options.insert ? options.insert(input, calls) : calls.push(input.message), stopInsert: input => calls.push(input.message),
    },
    emit: event => events.push(event), onAdvance: state => advanced.push(state),
  })
  const main = await c.select({ ...scope, pointId: 'stationary', source: 'stationary' })
  await c.receiptAsync({ ...scope, streamId: main.streamId, type: 'audio_started' })
  t.after(() => c.stop(scope))
  const insert = () => c.nativeInsert.insert({ ...scope, source: 'barrage', pointId: 'barrage' })
  const receipt = (streamId, type, fields = {}) => c.nativeInsert.receipt({ ...scope, streamId, type, ...fields })
  return { c, main, calls, meters, advanced, events, insert, receipt, setNow: value => { now = value } }
}

test('native lifecycle preserves main stream, meters only actual boundary/reply, and advances only main completion', async t => {
  const x = await setup(t, { allowedDurationMs: 7000 })
  const mainState = x.c.devices.values().next().value
  const deadline = mainState.receiptDeadline
  const reply = await x.insert()
  assert.equal(reply.nativeInsertion, true)
  assert.equal(x.calls.at(-1).type, 'insert_audio')
  assert.equal(x.calls.at(-1).sentence_end_ms, 2000)
  assert.equal(x.calls.at(-1).url, replyAudio.url)
  // The firmware sample is exactly these five fields; extra keys risk a strict
  // parser rejecting the message before it ever fetches the clip.
  assert.deepEqual(Object.keys(x.calls.at(-1)).sort(), ['interrupt', 'sentence_end_ms', 'stream_id', 'type', 'url'])
  assert.ok(x.calls.at(-1).url.endsWith('.mp3'))
  assert.equal((await x.insert()).status, 'unavailable')
  const initialMeterCount = x.meters.length
  await x.receipt(reply.streamId, 'insert_ready', { ready: true })
  assert.equal(x.meters.length, initialMeterCount)
  assert.equal(mainState.nativePaused, undefined)
  assert.ok(mainState.budgetTimer)
  x.setNow(2000)
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 1996 })
  assert.equal(mainState.nativePaused, true)
  assert.equal(mainState.budgetTimer, null)
  const startedMeters = x.meters.length
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 1996 })
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_progress', playedMs: 5000 })
  assert.equal(x.meters.length, startedMeters)
  x.setNow(3000)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'completed', playedMs: 983 })
  assert.equal(mainState.nativePaused, false)
  assert.ok(mainState.budgetTimer)
  assert.equal(mainState.receiptDeadline, deadline + 1000)
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
  assert.equal(x.advanced.length, 0)
  const terminalCount = x.meters.length
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'completed', playedMs: 983 })
  assert.equal(x.meters.length, terminalCount)
  assert.deepEqual(x.meters.filter(row => row.streamId === reply.streamId).map(row => [row.playedMs, row.terminal]), [[0, false], [983, true]])
  assert.equal(x.c.nativeInsert.cue(scope), 6000)
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_finished', reason: 'completed', playedMs: 7000 })
  await tick()
  assert.equal(x.advanced.length, 1)
})

for (const type of ['insert_failed', 'insert_skipped']) test(`${type} leaves main playing and never retries the insertion`, async t => {
  const x = await setup(t)
  const reply = await x.insert()
  await x.receipt(reply.streamId, type, { errorCode: -1, sentenceEndMs: 2000, currentMs: 2500 })
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  assert.equal(x.calls.filter(call => call.type === 'insert_audio').length, 1)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
  assert.equal(x.advanced.length, 0)
  assert.equal(x.meters.at(-1).playedMs, 0)
  assert.equal(x.meters.at(-1).terminal, true)
})

for (const prepared of [false, true]) for (const terminal of ['insert_finished', 'insert_failed']) {
  test(`pending cancellation ${prepared ? 'ready' : 'downloading'} accepts ${terminal} without stopping main`, async t => {
    const x = await setup(t)
    const reply = await x.insert()
    if (prepared) await x.receipt(reply.streamId, 'insert_ready', { ready: true })
    await x.c.nativeInsert.cancel(scope)
    // The board never confirmed it paused the narration, so the insertion is
    // retired at once and the round keeps playing.
    assert.equal(x.calls.at(-1).type, 'stop_insert')
    assert.equal(x.c.nativeInsert.get(scope), undefined)
    assert.equal(x.c.snapshot(scope).status, 'playing')
    await x.receipt(reply.streamId, terminal, terminal === 'insert_finished' ? { reason: 'stopped', playedMs: 0 } : {})
    assert.equal(x.c.snapshot(scope).status, 'playing')
    assert.equal(x.c.nativeInsert.get(scope), undefined)
    assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
    assert.equal(x.meters.at(-1).playedMs, 0)
    assert.equal(x.advanced.length, 0)
  })
}

test('cancel/start race freezes main once and resumes only after stopped receipt', async t => {
  const x = await setup(t)
  const reply = await x.insert()
  await x.c.nativeInsert.cancel(scope)
  // Cancelled before the board started it: the insertion is retired, yet a late
  // start really does pause the narration and must resume from its receipt.
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  x.setNow(2100)
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2010 })
  assert.equal(x.c.devices.values().next().value.nativePaused, true)
  x.setNow(2200)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 100 })
  assert.equal(x.c.devices.values().next().value.nativePaused, false)
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.meters.at(-1).playedMs, 100)
})

test('a cancelled insertion that never started never stops the round', async t => {
  const x = await setup(t, { cancelTimeoutMs: 10 })
  const reply = await x.insert()
  await x.c.nativeInsert.cancel(scope)
  await new Promise(resolve => setTimeout(resolve, 40))
  // Every cancel deadline passed without a stop_insert acknowledgement. The board
  // never paused the narration, so the round must survive (2026-11-16 09:08).
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
  assert.ok(!x.events.some(event => event.error === 'ROBOT_INSERT_CANCEL_UNCONFIRMED'))
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 0 })
  assert.equal(x.advanced.length, 0)
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
})

test('receipt timeout cancels only insertion and confirmed terminal preserves the main stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  assert.equal(x.c.nativeInsert.snapshot(scope).cancelReason, 'ROBOT_INSERT_RECEIPT_TIMEOUT')
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 500 })
  t.mock.timers.tick(100)
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.devices.values().next().value.nativePaused, false)
  assert.equal(x.c.lastStop(scope), null)
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
})

test('receipt timeout before the board ever started leaves the round playing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  await x.insert()
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  await tick()
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  for (const step of [100, 100, 100, 100]) { t.mock.timers.tick(step); await tick() }
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.lastStop(scope), null)
  assert.equal(x.events.filter(event => event.source === 'stationary' && event.status === 'stopped').length, 0)
})

test('a started insertion that never confirms its end still stops the round with a reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  await tick()
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  // Retries are spaced by the cancel timeout, so each deadline needs its own turn.
  for (const step of [100, 100, 100, 100]) { t.mock.timers.tick(step); await tick() }
  assert.equal(x.c.snapshot(scope).status, 'idle')
  const stop = x.c.lastStop(scope)
  assert.equal(stop.streamId, x.main.streamId)
  assert.equal(stop.error, 'ROBOT_INSERT_CANCEL_UNCONFIRMED')
  assert.ok(stop.detail)
  assert.equal(x.c.lastStop({ ...scope, roomId: 'other-room' }), null)
  assert.equal(x.c.lastStop({ ...scope, tenantId: 'other-tenant' }), null)
})

test('round end drops a clip the board never started and starts the next round at once', async t => {
  const x = await setup(t)
  await x.insert()
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_finished', reason: 'completed', playedMs: 10000 })
  await tick()
  // The boundary belonged to the stream that just ended. Nothing is paused on the
  // device, so the slot is released immediately instead of waiting for a receipt.
  assert.equal(x.advanced.length, 1)
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  assert.equal(x.calls.filter(call => call.type === 'stop_insert').length, 0)
})

test('round end waits for a clip the board is already playing', async t => {
  const x = await setup(t)
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_finished', reason: 'completed', playedMs: 10000 })
  await tick()
  // This wait is playback, not an idle gap: the clip is running on the device.
  assert.equal(x.advanced.length, 0)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'completed', playedMs: 1000 })
  assert.equal(x.advanced.length, 1)
})

test('a started clip that never reports back is bounded so the next round can start', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t)
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_finished', reason: 'completed', playedMs: 10000 })
  await tick()
  assert.equal(x.advanced.length, 0)
  t.mock.timers.tick(6000)
  await tick()
  assert.equal(x.advanced.length, 1)
})

test('a cancelled insertion that never started never stops the round', async t => {
  const x = await setup(t, { cancelTimeoutMs: 10 })
  const reply = await x.insert()
  await x.c.nativeInsert.cancel(scope)
  await new Promise(resolve => setTimeout(resolve, 40))
  // Every cancel deadline passed without a stop_insert acknowledgement. The board
  // never paused the narration, so the round must survive (2026-11-16 09:08).
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
  assert.ok(!x.events.some(event => event.error === 'ROBOT_INSERT_CANCEL_UNCONFIRMED'))
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 0 })
  assert.equal(x.advanced.length, 0)
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
})

test('receipt timeout cancels only insertion and confirmed terminal preserves the main stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  assert.equal(x.c.nativeInsert.snapshot(scope).cancelReason, 'ROBOT_INSERT_RECEIPT_TIMEOUT')
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 500 })
  t.mock.timers.tick(100)
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.devices.values().next().value.nativePaused, false)
  assert.equal(x.c.lastStop(scope), null)
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
})

test('receipt timeout before the board ever started leaves the round playing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  await x.insert()
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  await tick()
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  for (const step of [100, 100, 100, 100]) { t.mock.timers.tick(step); await tick() }
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.lastStop(scope), null)
  assert.equal(x.events.filter(event => event.source === 'stationary' && event.status === 'stopped').length, 0)
})

test('a started insertion that never confirms its end still stops the round with a reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const x = await setup(t, { cancelTimeoutMs: 100 })
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  x.c.nativeInsert.armDeadline(x.c.nativeInsert.get(scope), 10)
  t.mock.timers.tick(10)
  await tick()
  assert.equal(x.calls.at(-1).type, 'stop_insert')
  // Retries are spaced by the cancel timeout, so each deadline needs its own turn.
  for (const step of [100, 100, 100, 100]) { t.mock.timers.tick(step); await tick() }
  assert.equal(x.c.snapshot(scope).status, 'idle')
  const stop = x.c.lastStop(scope)
  assert.equal(stop.streamId, x.main.streamId)
  assert.equal(stop.error, 'ROBOT_INSERT_CANCEL_UNCONFIRMED')
  assert.ok(stop.detail)
  assert.equal(x.c.lastStop({ ...scope, roomId: 'other-room' }), null)
  assert.equal(x.c.lastStop({ ...scope, tenantId: 'other-tenant' }), null)
})

for (const action of ['stop', 'disconnect']) test(`${action} aborts insertion and late terminal only settles its own meter`, async t => {
  const x = await setup(t)
  const reply = await x.insert()
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  await x.c[action](scope)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'stopped', playedMs: 300 })
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  assert.equal(x.advanced.length, 0)
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
  assert.equal(x.meters.at(-1).streamId, reply.streamId)
  assert.equal(x.meters.at(-1).playedMs, 300)
})

test('receipt scope includes tenant, room, device, session, stream, transport and replay', async t => {
  const x = await setup(t)
  const reply = await x.insert()
  const baseline = x.meters.length
  for (const extra of [{ tenantId: 'other' }, { roomId: 'other' }, { deviceId: 'other' }, { sessionId: 'old' },
    { streamId: 'other' }, { transport: 'browser' }, { replay: true }]) {
    const result = await x.c.nativeInsert.receipt({ ...scope, streamId: reply.streamId,
      type: 'insert_started', actualEndMs: 2000, ...extra })
    assert.equal(result.status, 'stale')
  }
  assert.equal(x.meters.length, baseline)
  assert.equal(x.c.nativeInsert.snapshot(scope).status, 'dispatched')
})

test('default-off, old firmware and missing future cues cannot send insertion commands', async t => {
  for (const options of [{ enabled: false }, { supported: false }, {}]) {
    const x = await setup(t, options)
    if (options.enabled !== false && options.supported !== false) x.setNow(8500)
    assert.equal((await x.insert()).status, 'unavailable')
    assert.equal(x.calls.filter(call => call.type === 'insert_audio').length, 0)
    assert.equal(x.c.snapshot(scope).status, 'playing')
  }
})

test('billing rejection during insertion stops whole main without replaying it', async t => {
  let exhaust = false
  const x = await setup(t, { progress: input => exhaust && !input.terminal ? { terminal: true, exhausted: true } : undefined })
  const reply = await x.insert()
  exhaust = true
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 2000 })
  assert.equal(x.c.snapshot(scope).status, 'idle')
  assert.ok(x.calls.some(call => call.type === 'stop_audio' && call.stream_id === x.main.streamId))
  assert.equal(x.calls.filter(call => call.type === 'play_audio').length, 1)
  assert.equal(x.advanced.length, 0)
})

test('future cue uses fresh board progress and excludes previous insertion pause from its elapsed hint', async t => {
  const x = await setup(t, { billing: false })
  x.setNow(1000)
  await x.c.receiptAsync({ ...scope, streamId: x.main.streamId, type: 'audio_progress', playedMs: 3000 })
  const reply = await x.insert()
  assert.equal(x.calls.at(-1).sentence_end_ms, 6000)
  x.setNow(4000)
  await x.receipt(reply.streamId, 'insert_started', { actualEndMs: 6000 })
  x.setNow(9000)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'completed', playedMs: 1000 })
  assert.equal(x.c.nativeInsert.cue(scope), 9000)
})

test('barrage delivery waits for a distant native cue and resets its receipt window on actual start', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  let listener, done = false
  const runtime = {
    subscribe(callback) { listener = callback; return () => { listener = null } },
    async play() { return { streamId: 'ins_long', status: 'dispatched', durationMs: 1000, startWaitMs: 60000, nativeInsertion: true } },
  }
  const delivery = playBarrageReply(runtime, { ...scope, signal: new AbortController().signal }).then(result => { done = true; return result })
  await Promise.resolve()
  t.mock.timers.tick(50000)
  await Promise.resolve()
  assert.equal(done, false)
  t.mock.timers.tick(10000)
  listener({ type: 'playback', ...scope, source: 'barrage', streamId: 'ins_long', nativeInsertion: true, status: 'playing' })
  t.mock.timers.tick(1000)
  listener({ type: 'playback', ...scope, source: 'barrage', streamId: 'ins_long', nativeInsertion: true, status: 'completed' })
  assert.equal((await delivery).status, 'completed')
})

for (const notSent of ['error', 'false']) test(`cancellation at prewrite gate (${notSent}) keeps narration playing and settles reply at zero`, async t => {
  let entered, release
  const waiting = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const x = await setup(t, { insert: async (input, calls) => {
    entered()
    await gate
    if (input.signal.aborted || !input.isCurrent()) {
      if (notSent === 'false') return false
      throw Object.assign(new Error('ROBOT_INSERT_NOT_SENT'), { code: 'ROBOT_INSERT_NOT_SENT' })
    }
    calls.push(input.message)
    return true
  } })
  const pending = x.insert()
  await waiting
  await x.c.nativeInsert.cancel(scope)
  release()
  assert.equal((await pending).status, 'skipped')
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.snapshot(scope).streamId, x.main.streamId)
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  assert.equal(x.calls.filter(call => ['insert_audio', 'stop_insert', 'stop_audio'].includes(call.type)).length, 0)
  assert.equal(x.meters.at(-1).playedMs, 0)
  assert.equal(x.meters.at(-1).terminal, true)
  assert.equal(x.advanced.length, 0)
})

test('ambiguous insertion transport failure no longer ends a healthy round', async t => {
  const x = await setup(t, { insert: async () => { throw new Error('socket failed after write') } })
  const result = await x.insert()
  assert.equal(result.error, 'ROBOT_INSERT_DISPATCH_UNCONFIRMED')
  // The board never reported insert_started, so nothing is paused on the device.
  // A write we cannot confirm must not kill a broadcast that is still playing.
  assert.equal(x.c.snapshot(scope).status, 'playing')
  assert.equal(x.c.nativeInsert.get(scope), undefined)
  assert.equal(x.calls.filter(call => call.type === 'stop_audio').length, 0)
})

test('a failed preload re-cues the same reply at the next sentence instead of giving up', async t => {
  const x = await setup(t)
  const reply = await x.insert()
  const first = x.calls.filter(call => call.type === 'insert_audio')
  assert.equal(first.length, 1)
  x.setNow(2500)
  await x.receipt(reply.streamId, 'insert_failed', { errorCode: -5 })
  await new Promise(resolve => setTimeout(resolve, 20))
  const all = x.calls.filter(call => call.type === 'insert_audio')
  assert.equal(all.length, 2, 'a failed preload must be retried at the next boundary')
  assert.ok(all[1].sentence_end_ms > all[0].sentence_end_ms)
  assert.equal(x.c.snapshot(scope).status, 'playing')
})

test('the required lead is measured from the board instead of assumed', async t => {
  const x = await setup(t, { minLeadMs: 0 })
  const reply = await x.insert()
  assert.equal(x.c.nativeInsert.leadMs(), 0)
  x.setNow(3000)
  await x.receipt(reply.streamId, 'insert_ready', { ready: true })
  // The board took 3s to preload this clip, so 3s becomes the floor for the next one.
  assert.equal(x.c.nativeInsert.leadMs(), 3000)
  await x.receipt(reply.streamId, 'insert_finished', { reason: 'completed', playedMs: 0 })
  x.setNow(4000)
  const next = await x.c.nativeInsert.insert({ ...scope, source: 'barrage', pointId: 'barrage' })
  assert.equal(next.nativeInsertion, true)
  // At 4s the 2000ms and 6000ms boundaries are 2s away, under the measured 3s
  // floor, so the next usable one is 9000ms.
  assert.equal(x.calls.filter(call => call.type === 'insert_audio').at(-1).sentence_end_ms, 9000)
})

test('a preload failure raises the lead for the next attempt', async t => {
  const x = await setup(t, { minLeadMs: 0 })
  const reply = await x.insert()
  x.setNow(2500)
  await x.receipt(reply.streamId, 'insert_failed', { errorCode: -7 })
  // The failed cue was 2000ms out from the send position, so 3000ms is the new floor.
  assert.equal(x.c.nativeInsert.leadMs(), 3000)
})

test('a board that picks its own boundary gets an insert without a cue', async t => {
  const x = await setup(t, { supportsSentenceBoundaries: true, minLeadMs: 0 })
  // Past every boundary of the current round: only a board that chooses for
  // itself can still place the clip.
  x.setNow(9500)
  const result = await x.c.nativeInsert.insert({ ...scope, source: 'barrage', pointId: 'barrage' })
  assert.equal(result.nativeInsertion, true)
  const sent = x.calls.filter(call => call.type === 'insert_audio').at(-1)
  assert.equal(sent.sentence_end_ms, undefined)
  assert.ok(sent.url.endsWith('.mp3'))
})

test('without that capability a passed boundary still yields no insertion', async t => {
  const x = await setup(t, { minLeadMs: 0 })
  x.setNow(9500)
  assert.equal((await x.c.nativeInsert.insert({ ...scope, source: 'barrage', pointId: 'barrage' })).status, 'unavailable')
})

test('a board that could choose still receives the server boundary when one exists', async t => {
  const x = await setup(t, { supportsSentenceBoundaries: true, minLeadMs: 0 })
  const reply = await x.c.nativeInsert.insert({ ...scope, source: 'barrage', pointId: 'barrage' })
  assert.equal(reply.nativeInsertion, true)
  // Measured from the audio and reproduced within ~20ms by the board: keep it.
  assert.equal(x.calls.filter(call => call.type === 'insert_audio').at(-1).sentence_end_ms, 2000)
})

test('a skipped insertion raises the lead from the board position', async t => {
  const x = await setup(t, { minLeadMs: 0 })
  const reply = await x.insert()
  x.setNow(2500)
  await x.receipt(reply.streamId, 'insert_skipped', { currentMs: 2600 })
  // The cue was 2000 and the board was already at 2600: look further ahead next time.
  assert.equal(x.c.nativeInsert.leadMs(), 1400)
})

test('without a measured or default lead a boundary can be taken immediately', async t => {
  const x = await setup(t, { minLeadMs: 0, defaultLeadMs: 0 })
  assert.equal(x.c.nativeInsert.leadMs(), 0)
})

test('the default lead applies until the board reports a preload time', async t => {
  const x = await setup(t, { minLeadMs: 0, defaultLeadMs: 3000 })
  assert.equal(x.c.nativeInsert.leadMs(), 3000)
})
