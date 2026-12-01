import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { registerRobotDevices } from '../server/robot-devices.js'
import { registerBarrageLive } from '../server/barrage-live.js'
import { browserId, createBrowserOutput } from '../server/runtime/browser-output.js'

const origin = 'https://livecast.example.test'
const password = 'browser-output-test-password'
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

test('a waiting browser receives play, stop, and paused-stream cancellation on change', async t => {
  const browser = createBrowserOutput(() => {})
  t.after(() => browser.close())
  const scope = { tenantId: 'tenant', roomId: 'room' }
  const { claimId } = browser.claim(scope, 'owner')
  const claim = browser.authenticate(scope, 'owner', claimId)
  const input = { ...scope, deviceId: browserId(scope.roomId), sessionId: claimId, isCurrent: () => true,
    message: { type: 'play_audio', stream_id: 's1' } }
  const initial = await browser.poll(claim)
  const playing = browser.poll(claim, initial.revision)
  browser.play(input)
  const play = await playing
  assert.deepEqual(play.command, input.message)
  assert.ok(play.revision > initial.revision)
  browser.setInsertion(claim, { id: 'insert-1', target_stream_id: 's1', url: 'https://example.test/reply.mp3' })
  const armed = await browser.poll(claim, play.revision)
  assert.equal(armed.command.stream_id, 's1', 'arming never replaces the playing narration')
  assert.equal(armed.pendingInsertion.id, 'insert-1')
  const stopping = browser.poll(claim, armed.revision)
  browser.stop({ ...input, message: { type: 'stop_audio', stream_id: 's1' } })
  const stop = await stopping
  assert.equal(stop.command.type, 'stop_audio')
  assert.equal(stop.pendingInsertion, null, 'stop clears an armed insertion')
  const cancelling = browser.poll(claim, stop.revision)
  browser.cancelPaused(claim, 'paused-stream')
  const cancelled = await cancelling
  assert.deepEqual(cancelled.cancelPausedStreamIds, ['paused-stream'])
  const retired = browser.poll(claim, cancelled.revision)
  browser.drop(claim)
  await assert.rejects(retired, { statusCode: 409 })
})

test('administrator and customer share room live controls, while browser claims and output stay tenant scoped', async t => {
  const database = await createDatabase()
  await database.migrate()
  let app = await buildApp({ database, origin })
  async function register(name) {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
      headers: { origin, 'x-livecast-request': '1' },
      payload: { name, email: `${randomUUID()}@example.test`, password } })
    assert.equal(response.statusCode, 201, response.body)
    const body = response.json()
    return { id: body.user.id, tenantId: body.user.tenantId,
      headers: { origin, 'x-livecast-request': '1', cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }
  const admin = await register('staff')
  const customer = await register('customer')
  const other = await register('other')
  await database.transaction(async tx => {
    await tx.query('RESET ROLE')
    await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id])
  })
  const call = (actor, method, url, payload) => app.inject({ method, url, headers: actor.headers, payload })
  const ownRoom = (await call(admin, 'POST', '/api/v1/rooms', { name: 'Internal room' })).json().room
  const room = (await call(customer, 'POST', '/api/v1/rooms', { name: 'Customer room' })).json().room
  await app.close()
  const prepared = []
  let stationaryRoute = 'mp3'
  let prepareBarrage = async () => {}
  app = await buildApp({ database, origin, extensionRoutes: async server => {
    await registerRobotDevices(server, {
      prepareAudio: async input => {
        prepared.push(input)
        if (input.source === 'barrage') await prepareBarrage(input)
        return { url: `${origin}/robot-media/fake?signature=test`, deviceUrl: `${origin}/robot-media/fake.mp3`, durationMs: 1000,
          ...(input.source === 'stationary' ? { route: stationaryRoute, sentenceEndMs: stationaryRoute === 'tts' ? [400, 800] : [],
            ...(input.speculative ? { archive: { warning: 'ROOM_AUDIO_POOL_FULL' } } : {}),
            stationaryPlan: stationaryRoute === 'tts'
              ? input.stationaryPlan || { fingerprint: 'test-fingerprint', text: '甲。乙。', sentences: ['甲。乙。'] }
              : null } : {}) }
      },
    })
    await registerBarrageLive(server, { enabled: false })
  } })
  t.after(async () => { await app.close(); await database.close() })

  const own = `/api/v1/rooms/${ownRoom.id}`
  const customerOwn = `/api/v1/rooms/${room.id}`
  const managed = `/api/v1/admin/customers/${customer.tenantId}/sets/${room.id}`
  assert.equal((await call(admin, 'GET', `${own}/output`)).json().target, 'robot')
  assert.equal((await call(admin, 'GET', `${customerOwn}/output`)).statusCode, 404)
  assert.equal((await call(other, 'GET', `${managed}/output`)).statusCode, 403)
  assert.equal((await call(admin, 'GET', `${managed}/output`)).json().target, 'robot')
  // The room speed lives with the output, because it applies to both outputs.
  assert.equal((await call(admin, 'GET', `${managed}/output`)).json().speechSpeed, 100)
  assert.deepEqual((await call(admin, 'PUT', `${managed}/speech-speed`, { speechSpeed: 85 })).json(), { speechSpeed: 85 })
  assert.equal((await call(customer, 'GET', `${customerOwn}/output`)).json().speechSpeed, 85)
  assert.equal((await call(admin, 'PUT', `${managed}/speech-speed`, { speechSpeed: 121 })).statusCode, 400)
  assert.equal((await call(admin, 'PUT', `${managed}/speech-speed`, { speechSpeed: 90.5 })).statusCode, 400)
  assert.equal((await call(admin, 'PUT', `${managed}/speech-speed`, {})).statusCode, 400)
  assert.equal((await call(other, 'PUT', `${managed}/speech-speed`, { speechSpeed: 90 })).statusCode, 403)
  assert.equal((await call(admin, 'GET', `${managed}/playback`)).statusCode, 200)
  assert.equal((await call(admin, 'GET', `${managed}/barrage`)).statusCode, 200)

  assert.equal((await call(admin, 'PUT', `${own}/output`, { target: 'browser' })).statusCode, 200)
  assert.equal((await call(admin, 'PUT', `${managed}/output`, { target: 'browser' })).statusCode, 200)
  assert.equal((await call(customer, 'GET', `${customerOwn}/output`)).json().target, 'browser')
  assert.equal((await call(other, 'GET', `${customerOwn}/output`)).statusCode, 404)
  const internalClaim = await call(admin, 'POST', `${own}/browser/claim`, {})
  assert.equal(internalClaim.statusCode, 200, internalClaim.body)
  const claimed = await call(customer, 'POST', `${customerOwn}/browser/claim`, {})
  assert.equal(claimed.statusCode, 200, claimed.body)
  const claimId = claimed.json().claimId
  assert.equal((await call(admin, 'POST', `${managed}/browser/claim`, {})).statusCode, 409)
  assert.equal((await call(admin, 'POST', `${managed}/browser/poll`, { claimId })).statusCode, 409)
  assert.equal((await call(other, 'POST', `${customerOwn}/browser/poll`, { claimId })).statusCode, 404)

  const play = await app.robotRuntime.play({ tenantId: customer.tenantId, roomId: room.id, source: 'barrage', text: '请介绍展厅' })
  assert.equal(play.status, 'dispatched', JSON.stringify(play))
  const poll = await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })
  assert.equal(poll.json().command.type, 'play_audio')
  assert.equal(poll.json().command.url, `${origin}/robot-media/fake?signature=test`)
  assert.equal(poll.json().command.stream_id, play.streamId)
  assert.equal(prepared.length, 1)
  const ack = await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId: play.streamId, type: 'started' })
  assert.equal(ack.statusCode, 200, ack.body)
  assert.equal((await call(admin, 'GET', `${managed}/playback`)).json().playback.status, 'playing')
  const done = await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId: play.streamId, type: 'finished', reason: 'completed' })
  assert.equal(done.statusCode, 200, done.body)
  assert.equal((await call(admin, 'POST', `${managed}/browser/poll`, { claimId })).statusCode, 409)
  assert.equal((await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json().command, null)

  const scope = { tenantId: customer.tenantId, roomId: room.id }
  const command = async () => (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json().command
  const finish = streamId => call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId, type: 'finished', reason: 'completed' })
  const waitCommand = async predicate => {
    for (let i = 0; i < 40; i++) {
      const value = await command()
      if (predicate(value)) return value
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.fail('Expected browser command was not delivered')
  }
  const setBarrageMode = async barragePlaybackMode => {
    const { revision } = (await call(customer, 'GET', `${customerOwn}/program`)).json().program
    const saved = await call(customer, 'PUT', `${customerOwn}/program`, { revision, barragePlaybackMode })
    assert.equal(saved.statusCode, 200, saved.body)
  }
  assert.equal((await call(customer, 'GET', `${customerOwn}/program`)).json().program.barragePlaybackMode, 'sequential')
  for (const route of ['mp3', 'tts']) {
    stationaryRoute = route
    const narration = await app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
    for (const [actor, path] of [[customer, customerOwn], [admin, managed]]) {
      const metadata = await call(actor, 'PATCH', path, { name: `Renamed ${route}`, liveUrl: 'https://live.douyin.com/771133' })
      assert.equal(metadata.statusCode, 200, metadata.body)
      const status = await app.robotRuntime.status(scope)
      assert.equal(status.stationaryEnabled, true)
      assert.equal(status.playback.streamId, narration.streamId)
      assert.equal((await command()).stream_id, narration.streamId)
    }
    const ready = deferred()
    const pending = app.robotRuntime.play({ ...scope, source: 'barrage', text: '顺序回答', onPrepared: ready.resolve })
    await ready.promise
    assert.equal((await command()).stream_id, narration.streamId, `${route} continues until its boundary in sequential mode`)
    assert.equal((await app.robotRuntime.status(scope)).pendingBarrage, 'waiting-for-boundary')
    await finish(narration.streamId)
    const answer = await pending
    assert.equal(answer.status, 'dispatched')
    assert.equal((await command()).pause_stream_id, undefined)
    await finish(answer.streamId)
    const next = await waitCommand(value => value?.type === 'play_audio' && value.stream_id !== answer.streamId)
    assert.notEqual(next.stream_id, narration.streamId, 'completed narration is never replayed')
    assert.equal(next.resume, undefined)
    await app.robotRuntime.stop(scope)
  }
  await setBarrageMode('interrupt')
  // An uploaded MP3 without reliable cues stays whole-track sequential.
  stationaryRoute = 'mp3'
  const uncued = await app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
  const uncuedReady = deferred()
  const uncuedReply = app.robotRuntime.play({ ...scope, source: 'barrage', text: '无时间点', onPrepared: uncuedReady.resolve })
  await uncuedReady.promise
  const uncuedPoll = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json()
  assert.equal(uncuedPoll.command.stream_id, uncued.streamId)
  assert.equal(uncuedPoll.pendingInsertion, null)
  await finish(uncued.streamId)
  await uncuedReply
  await app.robotRuntime.stop(scope)
  const pauseAtBoundary = async (streamId, playedMs = 400) => {
    let snapshot
    for (let i = 0; i < 40; i++) {
      snapshot = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json()
      if (snapshot.pendingInsertion) break
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(snapshot.command.stream_id, streamId, 'narration remains selected until the real pause receipt')
    assert.equal(snapshot.pendingInsertion.target_stream_id, streamId)
    await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId, type: 'started' })
    const receipt = await call(customer, 'POST', `${customerOwn}/browser/ack`, {
      claimId, streamId, type: 'paused', playedMs, insertionId: snapshot.pendingInsertion.id,
    })
    assert.equal(receipt.json().status, 'paused', receipt.body)
  }
  stationaryRoute = 'tts'
  const cancelTrack = await app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
  const cancelReady = deferred()
  const cancelReply = app.robotRuntime.play({ ...scope, source: 'barrage', text: '等待句末时取消', onPrepared: cancelReady.resolve })
  await cancelReady.promise
  const armedCancel = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json()
  assert.equal(armedCancel.command.stream_id, cancelTrack.streamId)
  await app.robotRuntime.stop({ ...scope, source: 'barrage' })
  assert.equal((await cancelReply).status, 'abandoned')
  const cancelledBoundary = await call(customer, 'POST', `${customerOwn}/browser/ack`, {
    claimId, streamId: cancelTrack.streamId, type: 'paused', playedMs: 400, insertionId: armedCancel.pendingInsertion.id,
  })
  assert.equal(cancelledBoundary.json().status, 'stale')
  assert.equal(cancelledBoundary.json().resume, true, 'a cancelled reply leaves valid narration resumable')
  await app.robotRuntime.stop(scope)
  const stoppedBoundary = await call(customer, 'POST', `${customerOwn}/browser/ack`, {
    claimId, streamId: cancelTrack.streamId, type: 'paused', playedMs: 400, insertionId: armedCancel.pendingInsertion.id,
  })
  assert.equal(stoppedBoundary.json().resume, false, 'a stopped narration cannot resume from a late boundary')
  const track = await app.robotRuntime.play({ tenantId: customer.tenantId, roomId: room.id, source: 'stationary', loop: true })
  assert.equal(track.status, 'dispatched')
  assert.equal((await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json().command.stream_id, track.streamId)
  await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId: track.streamId, type: 'started' })
  const pendingReply = app.robotRuntime.play({ tenantId: customer.tenantId, roomId: room.id, source: 'barrage', text: '参观时间？' })
  await pauseAtBoundary(track.streamId)
  const reply = await pendingReply
  assert.equal(reply.status, 'dispatched', JSON.stringify(reply))
  const interrupted = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json().command
  assert.equal(interrupted.stream_id, reply.streamId)
  assert.equal(interrupted.pause_stream_id, track.streamId)
  await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId: reply.streamId, type: 'finished', reason: 'completed' })
  for (let i = 0; i < 10; i++) {
    const resumed = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json().command
    if (resumed?.resume) {
      assert.equal(resumed.stream_id, track.streamId)
      break
    }
    if (i === 9) assert.fail('Paused MP3 did not resume after the barrage reply')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await call(admin, 'POST', `${managed}/playback/stop`, { source: 'stationary' })

  stationaryRoute = 'tts'
  const nextCount = prepared.length
  const firstRound = await app.robotRuntime.play({ tenantId: customer.tenantId, roomId: room.id, source: 'stationary', loop: true })
  assert.equal(firstRound.status, 'dispatched')
  for (let i = 0; i < 20 && prepared.length < nextCount + 2; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(prepared.length, nextCount + 2, 'browser target prepares its next full round during the current round')
  const warning = (await call(customer, 'GET', customerOwn + '/playback')).json().stationary.archiveWarning
  assert.equal(warning.code, 'ROOM_AUDIO_POOL_FULL')
  assert.equal(warning.skipped, 1)
  assert.equal((await call(admin, 'GET', own + '/playback')).json().stationary.archiveWarning, null)
  const generating = deferred(), generated = deferred()
  prepareBarrage = async () => { generating.resolve(); await generated.promise }
  const firstReply = app.robotRuntime.play({ ...scope, source: 'barrage', text: '第一条优先回复', onPrepared: () => {} })
  await generating.promise
  assert.equal((await command()).stream_id, firstRound.streamId, 'TTS narration keeps playing while the answer is generated')
  generated.resolve()
  await pauseAtBoundary(firstRound.streamId)
  const firstAnswer = await firstReply
  assert.equal((await command()).pause_stream_id, firstRound.streamId)
  prepareBarrage = async () => {}
  const secondReady = deferred()
  const secondReply = app.robotRuntime.play({ ...scope, source: 'barrage', text: '第二条优先回复', onPrepared: secondReady.resolve })
  await secondReady.promise
  assert.equal((await command()).stream_id, firstAnswer.streamId)
  await finish(firstAnswer.streamId)
  const secondAnswer = await secondReply
  assert.equal((await command()).stream_id, secondAnswer.streamId, 'ready replies retain priority over paused narration')
  await finish(secondAnswer.streamId)
  const resumedRound = await waitCommand(value => value?.resume)
  assert.equal(resumedRound.stream_id, firstRound.streamId, 'full TTS MP3 resumes the same browser audio element')
  assert.equal(prepared.filter(input => input.source === 'stationary').length,
    prepared.slice(0, nextCount + 2).filter(input => input.source === 'stationary').length, 'interruptions preserve the prefetched round')
  const { revision } = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json()
  assert.ok(Number.isSafeInteger(revision))
  const nextPoll = call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId, afterRevision: revision }).then(reply => reply.json())
  await call(customer, 'POST', `${customerOwn}/browser/ack`, { claimId, streamId: firstRound.streamId, type: 'finished', reason: 'completed' })
  const next = await nextPoll
  assert.ok(next.revision > revision)
  assert.equal(next.command.type, 'play_audio')
  assert.notEqual(next.command.stream_id, firstRound.streamId)
  await call(admin, 'POST', `${managed}/playback/stop`, { source: 'stationary' })
  for (const route of ['tts']) {
    stationaryRoute = route
    const narration = await app.robotRuntime.play({ ...scope, source: 'stationary', loop: true })
    const entered = deferred(), ready = deferred()
    prepareBarrage = async () => { entered.resolve(); await ready.promise }
    const cancelled = app.robotRuntime.play({ ...scope, source: 'barrage', text: '生成中取消' })
    await entered.promise
    assert.equal((await command()).stream_id, narration.streamId, `${route} continues during reply preparation`)
    await app.robotRuntime.stop({ ...scope, source: 'barrage' })
    ready.resolve()
    assert.equal((await cancelled).status, 'abandoned')
    assert.equal((await command()).stream_id, narration.streamId, 'cancelled preparation cannot interrupt narration')
    prepareBarrage = async () => { throw new Error('SYNTHESIS_FAILED') }
    assert.equal((await app.robotRuntime.play({ ...scope, source: 'barrage', text: '生成失败' })).status, 'failed')
    assert.equal((await command()).stream_id, narration.streamId, 'failed preparation cannot interrupt narration')
    prepareBarrage = async () => {}
    const answerPending = app.robotRuntime.play({ ...scope, source: 'barrage', text: '暂停后取消讲解' })
    await pauseAtBoundary(narration.streamId)
    const answer = await answerPending
    assert.equal((await command()).pause_stream_id, narration.streamId)
    await app.robotRuntime.stop({ ...scope, source: 'stationary' })
    const cancelledPaused = (await call(customer, 'POST', `${customerOwn}/browser/poll`, { claimId })).json()
    assert.deepEqual(cancelledPaused.cancelPausedStreamIds, [narration.streamId])
    assert.equal(cancelledPaused.command.stream_id, answer.streamId)
    await finish(answer.streamId)
    assert.equal(await command(), null, 'stopped paused narration never resumes')
  }
  assert.equal((await call(customer, 'POST', `${customerOwn}/browser/release`, { claimId })).statusCode, 200)
  assert.equal((await call(admin, 'GET', `${managed}/output`)).json().browser.connected, false)
})
