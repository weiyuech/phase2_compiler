import test from 'node:test'
import assert from 'node:assert/strict'
import { BarragePipeline, normalizeBarrage } from '../server/runtime/barrage-pipeline.js'
const scope = { tenantId: 'a', roomId: 'room', sessionId: 'session' }
const deferred = () => { let resolve; const promise = new Promise(r => { resolve=r }); return { promise, resolve } }

test('normalization preserves uint64 as strings and ignores supplied ownership', () => {
  const result = normalizeBarrage(scope, { text: '价格  多少？', userId: 9223372036854775807n,
    eventId: '9223372036854775807', tenantId: 'intruder', roomId: 'other' }, 100)
  assert.equal(result.userId, '9223372036854775807')
  assert.equal(result.eventId, '9223372036854775807')
  assert.equal(result.tenantId, 'a')
  assert.equal(result.roomId, 'room')
  assert.throws(() => normalizeBarrage(scope, { text: 'test', eventId: 9223372036854775807 }), /uint64/)
})

test('identical IDs across tenants/rooms are independent; seen memory bounded and expires', async () => {
  let now=1000
  const handled=[]
  const pipeline=new BarragePipeline({ handle: e=>handled.push(e), now:()=>now, cooldownMs:0, maxSeen:2, ttlMs:100 })
  const a=pipeline.startSource(scope), b=pipeline.startSource({...scope,tenantId:'b'}), room=pipeline.startSource({...scope,roomId:'two'})
  for (const source of [a,b,room]) assert.equal((await pipeline.ingest(source,{eventId:'1',text:'hi'})).status,'handled')
  assert.equal((await pipeline.ingest(a,{eventId:'1',text:'hi'})).status,'duplicate')
  for (const eventId of ['2','3']) await pipeline.ingest(a,{eventId,text:'hi'})
  assert.equal(pipeline.sources.get(JSON.stringify(['a','room'])).seen.size,2)
  now+=101
  assert.equal((await pipeline.ingest(a,{eventId:'3',text:'hi'})).status,'handled')
  assert.equal((await pipeline.ingest(a,{eventId:'old',text:'hi',occurredAt:1})).status,'expired')
})

test('busy and cooldown messages are skipped without backlog or delayed replay', async () => {
  let now=1000
  const pending=deferred(), calls=[]
  const p=new BarragePipeline({now:()=>now,cooldownMs:50,handle:e=>{calls.push(e);return pending.promise}})
  const source=p.startSource(scope)
  const first=p.ingest(source,{eventId:'1',text:'first'})
  assert.equal((await p.ingest(source,{eventId:'2',text:'second'})).status,'busy')
  pending.resolve()
  await first
  assert.equal((await p.ingest(source,{eventId:'3',text:'third'})).status,'cooldown')
  now+=100
  assert.equal((await p.ingest(source,{eventId:'2',text:'second'})).status,'duplicate')
  assert.equal((await p.ingest(source,{eventId:'3',text:'third'})).status,'duplicate')
  assert.equal(calls.length,1)
})

test('source replacement cancels previous handler and ignores stale generation', async () => {
  const pending=deferred(), events=[]
  let signal
  const p=new BarragePipeline({handle:(_e,ctx)=>{signal=ctx.signal;return pending.promise},emit:e=>events.push(e)})
  const old=p.startSource(scope)
  const first=p.ingest(old,{eventId:'1',text:'old'})
  const current=p.startSource({...scope,sessionId:'new'})
  assert.equal(signal.aborted,true)
  const count=events.length
  pending.resolve()
  assert.equal((await first).status,'stale-source')
  assert.equal(events.length,count)
  assert.equal((await p.ingest(old,{eventId:'2',text:'late'})).status,'stale-source')
  p.stopSource(old)
  assert.equal(p.sources.size,1)
  p.stopSource(current)
  assert.equal(p.sources.size,0)
})
