import test from 'node:test'
import assert from 'node:assert/strict'
import { BarragePipeline } from '../server/runtime/barrage-pipeline.js'
import { rankBarrageCandidates } from '../server/barrage-recap-analysis.js'

const flush = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const scope = { tenantId: 'tenant', roomId: 'room', sessionId: 'session' }
const rules = { intervalMinutes: 0, limit: 3, honorAbove: null, fanAbove: null }
function setup({ rank, replyRules = rules } = {}) {
  let now = 1000, serial = 0
  const issued = [], events = [], ranked = []
  const pipeline = new BarragePipeline({
    now: () => now,
    schedule() { throw Error('Immediate replies must not arm a window timer') },
    emit: event => events.push(event),
    rankCandidates: async (...args) => {
      ranked.push(args[0])
      return rank ? rank(...args) : rankBarrageCandidates(...args)
    },
    handle(event, context) {
      const receipt = deferred()
      issued.push({ ...event, ...context, finish: receipt.resolve })
      return receipt.promise
    },
  })
  const source = pipeline.startSource({ ...scope, replyRules })
  const send = (text, extra = {}, target = source) => pipeline.ingest(target, { eventId: String(++serial), text, ...extra })
  return { pipeline, source, issued, events, ranked, send, advance: ms => { now += ms } }
}

test('zero minutes starts on arrival, serializes preparation, prefetches during playback and bounds outstanding replies', async () => {
  const x = setup()
  await x.send('什么时候发货')
  await flush()
  assert.equal(x.issued.length, 1)
  await x.send('有几种口味')
  await x.send('每袋多少克')
  await flush()
  assert.equal(x.issued.length, 1, 'second synthesis waits for first preparation')
  x.issued[0].onPrepared()
  await flush()
  assert.equal(x.issued.length, 2, 'second prepares before first playback finishes')
  x.issued[1].onPrepared()
  await flush()
  assert.equal(x.issued.length, 2, 'ready playback still occupies an outstanding slot')
  x.advance(30000)
  await flush()
  assert.equal(x.issued.length, 2, 'time passing does not poll or dispatch')
  x.issued[0].finish({ status: 'completed' })
  await flush()
  assert.equal(x.issued.length, 3)
  x.issued[1].finish({ status: 'completed' })
  x.issued[2].finish({ status: 'completed' })
  await flush()
  assert.equal(x.events.filter(event => event.type === 'barrage-handled').length, 3)
  x.pipeline.stopSource(x.source)
})

test('pending and in-flight exact text locks cross batches; similar text and internal whitespace stay distinct', async () => {
  const x = setup({ replyRules: { ...rules, limit: 10 } })
  await x.send('能开票吗？')
  await flush()
  assert.equal((await x.send(' 能开票吗？ ')).status, 'duplicate-text')
  for (const text of ['能开票吗!', '能开票吗', '能  开票吗', '能 开票吗', '能开2张票吗', '能开3张票吗']) {
    assert.equal((await x.send(text)).status, 'collected', text)
  }
  assert.equal((await x.send('能  开票吗')).status, 'duplicate-text', 'pending lock')
  x.issued[0].onPrepared()
  await flush()
  assert.deepEqual(x.ranked[1], ['能开票吗!', '能开票吗', '能  开票吗', '能 开票吗', '能开2张票吗', '能开3张票吗'])
  x.issued[0].finish({ status: 'completed' })
  await flush()
  assert.equal((await x.send('能开票吗？')).status, 'duplicate-text', 'success cooldown crosses batches')
  x.advance(59999)
  assert.equal((await x.send('能开票吗？')).status, 'duplicate-text')
  x.advance(1)
  assert.equal((await x.send('能开票吗？')).status, 'collected')
  x.pipeline.stopSource(x.source)
})

test('failed and filtered replies release text locks while message IDs remain deduplicated', async () => {
  const x = setup()
  for (const status of ['failed', 'skipped', 'busy']) {
    const id = `retry-${status}`
    assert.equal((await x.send('有现货吗', { eventId: id })).status, 'collected')
    await flush()
    x.issued.at(-1).finish({ status })
    await flush()
    assert.equal((await x.send('有现货吗', { eventId: id })).status, 'duplicate')
  }
  assert.equal((await x.send('有现货吗')).status, 'collected')
  x.pipeline.stopSource(x.source)
})

test('pending capacity is 2000 and expired questions never dispatch after playback releases a slot', async () => {
  const x = setup({ replyRules: { ...rules, limit: 1 } })
  await x.send('正在准备的问题')
  await flush()
  for (let i = 0; i < 2000; i++) assert.equal((await x.send(`等待问题${i}`)).status, 'collected')
  assert.equal((await x.send('超出容量的问题')).status, 'capacity')
  x.advance(120000)
  x.issued[0].finish({ status: 'completed' })
  await flush()
  assert.equal(x.issued.length, 1)
  assert.equal(x.events.filter(event => event.reason === 'expired-window').length, 2000)
  assert.equal((await x.send('等待问题0')).status, 'collected', 'expired lock released')
  await flush()
  assert.equal(x.issued.length, 2)
  x.pipeline.stopSource(x.source)
})

test('TTL is checked after asynchronous ranking and before dispatching already selected questions', async () => {
  const ranking = deferred()
  const x = setup({ rank: () => ranking.promise })
  await x.send('排队排序的问题')
  x.advance(120000)
  ranking.resolve([0])
  await flush()
  assert.equal(x.issued.length, 0)
  assert.equal(x.events.filter(event => event.reason === 'expired-window').length, 1)
  x.pipeline.stopSource(x.source)

  const y = setup()
  await Promise.all(['第一个问题', '第二个问题', '第三个问题'].map(text => y.send(text)))
  await flush()
  y.issued[0].onPrepared()
  await flush()
  assert.equal(y.issued.length, 2)
  y.issued[1].onPrepared()
  y.advance(120000)
  y.issued[0].finish({ status: 'completed' })
  await flush()
  assert.equal(y.issued.length, 2, 'expired selected third question is discarded')
  y.pipeline.stopSource(y.source)
})

test('stop and replacement abort ranking/preparation and suppress late callbacks and dispatch', async () => {
  const ranking = deferred()
  const x = setup({ rank: () => ranking.promise })
  await x.send('还在排序')
  x.pipeline.stopSource(x.source)
  const count = x.events.length
  ranking.resolve([0])
  await flush()
  assert.equal(x.issued.length, 0)
  assert.equal(x.events.length, count)

  const y = setup()
  await y.send('还在准备')
  await flush()
  await y.send('还在排队')
  const replacement = y.pipeline.startSource({ ...scope, sessionId: 'replacement', replyRules: rules })
  const eventCount = y.events.length
  assert.equal(y.issued[0].signal.aborted, true)
  y.issued[0].onPrepared()
  y.issued[0].finish({ status: 'completed' })
  await flush()
  assert.equal(y.issued.length, 1)
  assert.equal(y.events.length, eventCount)
  assert.equal((await y.send('还在准备', {}, replacement)).status, 'collected', 'new session has fresh locks')
  await flush()
  assert.equal(y.issued.length, 2)
  y.pipeline.stopSource(replacement)
})

test('exact cooldown is isolated by tenant and room and strict level filters remain active', async () => {
  const x = setup({ replyRules: { ...rules, honorAbove: 10, fanAbove: 2 } })
  assert.equal((await x.send('能发货吗')).status, 'missing-level')
  assert.equal((await x.send('能发货吗', { honorLevel: 10, fanLevel: 3 })).status, 'level')
  assert.equal((await x.send('能发货吗', { honorLevel: 11, fanLevel: 3 })).status, 'collected')
  await flush()
  x.issued[0].finish({ status: 'completed' })
  await flush()
  for (const distinct of [{ ...scope, tenantId: 'other' }, { ...scope, roomId: 'other' }]) {
    const source = x.pipeline.startSource({ ...distinct, replyRules: rules })
    assert.equal((await x.send('能发货吗', {}, source)).status, 'collected')
    await flush()
    x.pipeline.stopSource(source)
  }
  assert.equal(x.issued.length, 3)
  assert.equal((await x.send('能发货吗', { honorLevel: 11, fanLevel: 3 })).status, 'duplicate-text')
  x.pipeline.stopSource(x.source)
})
