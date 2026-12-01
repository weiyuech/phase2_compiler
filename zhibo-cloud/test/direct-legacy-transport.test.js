import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createDirectLegacyRuntime } from '../server/runtime/direct-legacy-runtime.js'
import { createFakeRobot } from './fake-robot.js'

const run = promisify(execFile)
const TENANT = '11111111-1111-4111-8111-111111111111'
const ROOM = '22222222-2222-4222-8222-222222222222'
const DEVICE = 'AABBCCDDEEFF'
const context = { tenantId: TENANT, roomId: ROOM, deviceId: DEVICE }

function recorder(events = [], advances = []) {
  return { legacyTourRuntime: {
    handleLegacyEvent: input => events.push(input.event),
    handlePlaybackAdvance: input => advances.push(input),
    disconnect: () => {},
  } }
}

async function runtimeFor(robot, extra = {}) {
  return createDirectLegacyRuntime(extra.app || {}, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => { throw new Error('unexpected audio') },
    reconnectMs: 100000,
    ...extra,
  })
}

test('direct legacy transport drives a real socket end to end', async () => {
  const robot = createFakeRobot({ arrivalMs: 300 })
  await robot.start()
  const events = []
  const runtime = await runtimeFor(robot, { app: recorder(events) })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    const status = runtime.connectionStatus(context)
    assert.equal(status.online, true)
    assert.equal(status.battery, 88)
    assert.equal(status.mapName, 'F1')
    assert.equal(status.state, 'READY')

    await runtime.legacyCommand({ ...context, message: {
      command_id: 'cmd-1', action: 'set_goal', map_name: 'F1', path_name: 'P1', goal_id: 3, goal_object: null } })

    assert.ok(await robot.waitFor(() => events.some(event => event.type === 'goal_ack')), 'goal acknowledged')
    assert.ok(await robot.waitFor(() => events.some(event => event.type === 'arrived')), 'arrival reported')
    assert.deepEqual(robot.state.commands.at(-1),
      { set_goal: { path_name: 'P1', goal_id: 3, goal_object: null } })
    assert.equal(events.filter(event => event.type === 'arrived').length, 1, 'arrival is not duplicated')
  } finally {
    await runtime.close()
    await robot.stop()
  }
})

test('direct legacy transport streams 20 ms PCM frames to the robot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'legacy-audio-'))
  const file = join(directory, 'tone.mp3')
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=0.4', '-ar', '16000', '-ac', '1', '-b:a', '32k', '-y', file])
  const mp3 = await readFile(file)
  const robot = createFakeRobot()
  await robot.start()
  const advances = []
  const runtime = await createDirectLegacyRuntime(recorder([], advances), {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => ({ url: 'http://audio.test/tone.mp3' }),
    fetchImpl: async () => new Response(mp3, { headers: { 'content-length': String(mp3.length) } }),
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    await runtime.play({ ...context, source: 'transit', pointId: 'transit', text: '' })
    assert.ok(await robot.waitFor(() => advances.some(item => item.status === 'completed'), 10000), 'playback completed')

    const first = robot.state.audioMessages[0]
    assert.equal(first.audio.type, 'pcm')
    assert.equal(first.audio.sample, '16')
    assert.equal(first.audio.seq, 1)
    assert.ok(Buffer.from(first.audio.data, 'base64').length <= 640, 'frames never exceed 640 bytes')
    // 0.4 s at 16 kHz mono s16 is 12800 bytes; MP3 encoder padding adds a little.
    assert.ok(robot.state.pcmBytes > 11000, `expected real audio, got ${robot.state.pcmBytes} bytes`)
    assert.ok(robot.state.pcmBytes < 17000, 'audio is bounded by the clip length')
  } finally {
    await runtime.close()
    await robot.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('direct legacy transport reports offline once the robot drops', async () => {
  const robot = createFakeRobot()
  await robot.start()
  const runtime = await runtimeFor(robot)
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    await robot.stop()
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).online === false, 4000), 'reports offline')
    assert.deepEqual(runtime.legacyStatus(context), { online: false, sessionId: null })
  } finally {
    await runtime.close()
  }
})

test('a robot that refuses the goal never reports arrival', async () => {
  const robot = createFakeRobot({ refuseGoal: true })
  await robot.start()
  const events = []
  const runtime = await runtimeFor(robot, { app: recorder(events) })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    await runtime.legacyCommand({ ...context, message: {
      command_id: 'cmd-2', action: 'set_goal', map_name: 'F1', path_name: 'P1', goal_id: 4, goal_object: null } })
    assert.ok(await robot.waitFor(() => events.some(event => event.type === 'navigation_failed')), 'rejection surfaces')
    assert.equal(events.some(event => event.type === 'arrived'), false)
  } finally {
    await runtime.close()
    await robot.stop()
  }
})

test('playback yields at a declared boundary when a reply is waiting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'legacy-cut-'))
  const file = join(directory, 'tone.mp3')
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=0.4', '-ar', '16000', '-ac', '1', '-b:a', '32k', '-y', file])
  const mp3 = await readFile(file)
  const robot = createFakeRobot()
  await robot.start()
  const advances = []
  const runtime = await createDirectLegacyRuntime(recorder([], advances), {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => ({ url: 'http://audio.test/tone.mp3' }),
    fetchImpl: async () => new Response(mp3, { headers: { 'content-length': String(mp3.length) } }),
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    let waiting = false
    const timer = setTimeout(() => { waiting = true }, 120)
    await runtime.play({ ...context, source: 'tour', pointId: 'p1', text: '',
      boundaries: [200, 400, 600], isPreemptRequested: () => waiting })
    assert.ok(await robot.waitFor(() => advances.length > 0, 10000), 'playback reported')
    clearTimeout(timer)
    assert.equal(advances[0].status, 'preempted')
    // Ten 20 ms frames are sent before the 200 ms boundary is reached, plus a
    // short fade so the cut is not a click.
    assert.ok(robot.state.pcmBytes >= 5000 && robot.state.pcmBytes <= 10000,
      `cut near the boundary, got ${robot.state.pcmBytes} bytes`)
    await new Promise(resolve => setTimeout(resolve, 120))
    const frames = robot.state.pcm
    const peak = frame => {
      let max = 0
      for (let i = 0; i + 1 < frame.length; i += 2) max = Math.max(max, Math.abs(frame.readInt16LE(i)))
      return max
    }
    const last = peak(frames[frames.length - 1])
    const steady = peak(frames[Math.floor(frames.length / 2)])
    assert.ok(steady > 0, 'the clip really carries audio')
    assert.ok(last < steady * 0.6, `the cut fades out, steady ${steady} vs last ${last}`)
  } finally {
    await runtime.close()
    await robot.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a prepared URL plays and can be preempted at a boundary', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'legacy-url-'))
  const file = join(directory, 'tone.mp3')
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=0.4', '-ar', '16000', '-ac', '1', '-b:a', '32k', '-y', file])
  const mp3 = await readFile(file)
  const robot = createFakeRobot()
  await robot.start()
  const runtime = await createDirectLegacyRuntime({}, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => { throw new Error('prepared URLs must not re-prepare') },
    fetchImpl: async () => new Response(mp3, { headers: { 'content-length': String(mp3.length) } }),
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')

    const whole = []
    await runtime.playPreparedUrl({ ...context, source: 'stationary', url: 'http://audio.test/tone.mp3',
      boundaries: [200, 400], onFinish: status => whole.push(status) })
    assert.ok(await robot.waitFor(() => whole.length > 0, 10000), 'completed')
    assert.equal(whole[0], 'completed')
    assert.ok(robot.state.pcmBytes > 11000, 'the whole clip was streamed')

    const cut = []
    let waiting = false
    const timer = setTimeout(() => { waiting = true }, 120)
    await runtime.playPreparedUrl({ ...context, source: 'barrage', url: 'http://audio.test/tone.mp3',
      boundaries: [200, 400], isPreemptRequested: () => waiting, onFinish: status => cut.push(status) })
    assert.ok(await robot.waitFor(() => cut.length > 0, 10000), 'preempted')
    clearTimeout(timer)
    assert.equal(cut[0], 'preempted')
    assert.ok(robot.state.pcmBytes - 12800 <= 9000, `cut near the boundary, got ${robot.state.pcmBytes - 12800} extra bytes`)
  } finally {
    await runtime.close()
    await robot.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('tour playback bills at the stationary rate and settles once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'legacy-bill-'))
  const file = join(directory, 'tone.mp3')
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=0.3', '-ar', '16000', '-ac', '1', '-b:a', '32k', '-y', file])
  const mp3 = await readFile(file)
  const robot = createFakeRobot()
  await robot.start()
  const calls = []
  const runtime = await createDirectLegacyRuntime({
    billing: {
      begin: async input => { calls.push(['begin', input]); return { terminal: false } },
      progress: async input => { calls.push(['progress', input]) },
    },
    legacyTourRuntime: { handleLegacyEvent: () => {}, disconnect: () => {}, handlePlaybackAdvance: () => {} },
  }, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => ({ url: 'http://audio.test/tone.mp3', durationMs: 300, route: 'tts' }),
    fetchImpl: async () => new Response(mp3, { headers: { 'content-length': String(mp3.length) } }),
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    const result = await runtime.play({ ...context, source: 'tour', pointId: 'p1', text: 'hello' })
    assert.ok(await robot.waitFor(() => calls.some(call => call[0] === 'progress'), 10000), 'settled')
    const begin = calls.find(call => call[0] === 'begin')[1]
    assert.equal(begin.category, 'tts', 'same rate as stationary TTS')
    assert.equal(begin.durationMs, 300)
    assert.equal(begin.streamId, result.streamId, 'the billed stream is the one that played')
    const progress = calls.filter(call => call[0] === 'progress')
    assert.equal(progress.length, 1, 'settled exactly once')
    assert.equal(progress[0][1].terminal, true)
    assert.equal(progress[0][1].reason, 'completed')
    assert.ok(progress[0][1].playedMs > 200, `played time is real, got ${progress[0][1].playedMs}`)
  } finally {
    await runtime.close()
    await robot.stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test('assembled PCM reaches the robot without a download or a decoder', async () => {
  const robot = createFakeRobot()
  await robot.start()
  let fetched = 0
  const runtime = await createDirectLegacyRuntime({}, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async () => { throw new Error('PCM must not be prepared again') },
    fetchImpl: async () => { fetched += 1; throw new Error('PCM must not be downloaded') },
    spawnImpl: () => { throw new Error('PCM must not be decoded') },
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    // 400 ms of silence at 16 kHz mono s16.
    const pcm = Buffer.alloc(400 * 32, 1)
    const finished = []
    await runtime.playPreparedUrl({ ...context, source: 'stationary', pcm, boundaries: [200, 400],
      onFinish: status => finished.push(status) })
    assert.ok(await robot.waitFor(() => finished.length > 0, 10000), 'completed')
    assert.equal(finished[0], 'completed')
    assert.equal(fetched, 0, 'nothing was fetched')
    // The last frame is still in flight when the sender finishes.
    assert.ok(await robot.waitFor(() => robot.state.pcmBytes >= pcm.length, 5000), 'every frame arrived')
    assert.equal(robot.state.pcmBytes, pcm.length, 'every byte reached the robot unchanged')

    const cut = []
    let waiting = false
    const timer = setTimeout(() => { waiting = true }, 120)
    await runtime.playPreparedUrl({ ...context, source: 'barrage', pcm, boundaries: [200],
      isPreemptRequested: () => waiting, onFinish: status => cut.push(status) })
    assert.ok(await robot.waitFor(() => cut.length > 0, 10000), 'preempted')
    clearTimeout(timer)
    assert.equal(cut[0], 'preempted')
    assert.ok(robot.state.pcmBytes - pcm.length < pcm.length, 'the cut landed before the end')
  } finally {
    await runtime.close()
    await robot.stop()
  }
})

test('a barrage reply takes a sentence boundary and never cuts the sentence in flight', async () => {
  const robot = createFakeRobot()
  await robot.start()
  const sentenceBytes = 10 * 32
  const narration = [Buffer.alloc(sentenceBytes, 1), Buffer.alloc(sentenceBytes, 2), Buffer.alloc(sentenceBytes, 3)]
  const reply = [Buffer.alloc(2 * 32, 9)]
  const advances = []
  const runtime = await createDirectLegacyRuntime({
    legacyTourRuntime: { handlePlaybackAdvance: input => advances.push(input) },
  }, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async ({ source }) => ({ units: source === 'barrage' ? reply : narration,
      durationMs: 600, route: 'tts' }),
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    await runtime.play({ ...context, source: 'tour', text: '第一句。第二句。第三句。' })
    // Prepare the reply while the first sentence is still in flight, so it
    // must wait for a boundary rather than cutting that sentence.
    await runtime.play({ ...context, source: 'barrage', text: '回复' })
    const deadline = Date.now() + 6000
    while (Date.now() < deadline && advances.length < 2) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(advances.length >= 2, 'both playbacks reported completion')
    assert.ok(advances.some(item => item.source === 'barrage'), 'the reply played as barrage')
    assert.ok(advances.some(item => item.source === 'tour'), 'the narration finished after the reply')
    const barrageAt = advances.findIndex(item => item.source === 'barrage')
    const tourAt = advances.findIndex(item => item.source === 'tour')
    assert.ok(barrageAt >= 0 && tourAt >= 0, 'both sources reported')
    assert.ok(barrageAt < tourAt, 'the reply finished before the narration, i.e. it took a boundary')
    const expected = narration.reduce((sum, part) => sum + part.length, 0) + reply[0].length
    assert.equal(robot.state.pcmBytes, expected, 'every sentence was delivered in full, none cut')
  } finally {
    await runtime.close()
    await robot.stop()
  }
})

test('a prefetched segment is consumed by the following play without re-preparing', async () => {
  const robot = createFakeRobot()
  await robot.start()
  let preparations = 0
  const advances = []
  const units = [Buffer.alloc(2 * 32, 4)]
  const runtime = await createDirectLegacyRuntime({
    legacyTourRuntime: { handlePlaybackAdvance: input => advances.push(input) },
  }, {
    config: [{ tenantId: TENANT, roomId: ROOM, deviceId: DEVICE, url: robot.url }],
    prepareAudio: async input => { preparations++; return { units, durationMs: 40, route: 'tts', input } },
    reconnectMs: 100000,
  })
  try {
    assert.ok(await robot.waitFor(() => runtime.connectionStatus(context).heartbeatFresh), 'heartbeat arrived')
    const point = { ...context, source: 'tour', pointId: 'point-1', text: '第一句。' }
    assert.equal((await runtime.prefetch(point)).prepared, true)
    assert.equal(preparations, 1, 'prefetch prepares once')
    await runtime.play(point)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !advances.length) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(preparations, 1, 'play reused the finished segment; the model was not called again')
    assert.ok(advances.length, 'the segment played')

    // A changed text is a different segment and must not reuse the stash.
    await runtime.play({ ...point, text: '换了一句。' })
    assert.equal(preparations, 2, 'edited text is prepared afresh')
  } finally {
    await runtime.close()
    await robot.stop()
  }
})
