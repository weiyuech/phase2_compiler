import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { EventEmitter } from 'node:events'
import { decodeDouyinFrame, DOUYIN_FRAME_LIMITS } from '../server/runtime/douyin-frame-decoder.js'
import { PublicDouyinFrameCollector } from '../server/runtime/public-douyin-frame-collector.js'

function vi(n) { n=BigInt(n); const a=[]; while(n>127n){a.push(Number((n&127n)|128n)); n>>=7n} a.push(Number(n)); return Buffer.from(a) }
function field(n, wire, value) { return wire===2 ? Buffer.concat([vi(n*8+2),vi(value.length),value]) : Buffer.concat([vi(n*8),vi(value)]) }
const str = s => Buffer.from(s)
function chat({room='123456', time=2000000000, id=44, content='hello', method='WebcastChatMessage', userFields=[]}={}) {
  const common=Buffer.concat([field(1,2,str(method)),field(2,0,id),field(3,0,BigInt(room)),field(4,0,time)])
  const user=Buffer.concat([field(1,0,7),field(3,2,str('Ada')),...userFields])
  const c=Buffer.concat([field(1,2,common),field(2,2,user),field(3,2,str(content))])
  return Buffer.concat([field(1,2,str(method)),field(2,2,c),field(3,0,id)])
}
function frame(messages, {encoding='none', payloadType='msg'}={}) {
  const response=Buffer.concat(messages.map(m=>field(1,2,m)))
  const payload=encoding==='gzip'?gzipSync(response):response
  return Buffer.concat([field(6,2,str(encoding)),field(7,2,str(payloadType)),field(8,2,payload)])
}
const start=2000000000000

test('honor and room fan levels are independent; generic level and preferred badges cannot grant either', async () => {
  const badge = field(23,2,field(6,0,21)), fans = field(24,2,field(1,2,field(2,0,0)))
  const generic = field(6,0,90), otherClub = field(24,2,field(2,2,field(2,0,99)))
  for (const [userFields, expected] of [
    [[generic,otherClub],[undefined,undefined]], [[badge],[21,undefined]], [[fans],[undefined,0]], [[badge,fans],[21,0]]
  ]) {
    const {comments:[event]} = await decodeDouyinFrame(frame([chat({userFields})]), {platformRoomId:'123456'})
    assert.deepEqual([event.honorLevel,event.fanLevel],expected)
  }
})

test('reads honor from typed sender badges and the current pay-grade image', async () => {
  const url = 'https://cdn.example/img/webcast/new_user_grade_level_v1_28.png~tplv-obj.image'
  const image = (type, level, address = url) => Buffer.concat([
    field(1, 2, str(address)), field(6, 0, type),
    ...(level === undefined ? [] : [field(8, 2, field(3, 0, level))])
  ])
  for (const [userFields, expected] of [
    [[field(21, 2, image(51, 9)), field(21, 2, image(1, 28))], 28],
    [[field(61, 2, image(1, 28))], 28],
    [[field(23, 2, field(19, 2, image(1)))], 28],
    [[field(21, 2, image(1, 29))], undefined],
    [[field(21, 2, image(1, 28)), field(61, 2, image(1, 29, url.replace('_28.png', '_29.png')))], undefined],
    [[field(21, 2, image(7, 28))], undefined],
    [[field(23, 2, field(7, 2, image(1)))], undefined],
    [[field(9, 2, image(1, 28))], undefined],
    [[field(21, 2, image(1, undefined, 'https://cdn.example/other.png?label=' + url))], undefined],
    [[field(21, 2, Buffer.from([255]))], undefined],
    [[field(21, 2, image(1, 28)), field(23, 2, field(6, 0, 0))], 0]
  ]) {
    const {comments:[event]} = await decodeDouyinFrame(frame([chat({userFields})]), {platformRoomId:'123456'})
    assert.equal(event.honorLevel, expected)
    assert.equal(event.fanLevel, undefined)
  }
})

test('fan badge fallback belongs to the active room club and its level-specific icon', async () => {
  const icon = (key = 2, asset = 'webcast/fansclub_level_v6_13.png') => field(1, 2, Buffer.concat([
    field(1, 0, key), field(2, 2, field(2, 2, str(asset)))
  ]))
  const joined = field(3, 0, 1), anchor = field(6, 0, 700)
  const current = (...fields) => field(24, 2, field(1, 2, Buffer.concat(fields)))
  const badge = field(4, 2, icon())
  const worn = field(21, 2, Buffer.concat([field(6, 0, 7), field(8, 2, field(3, 0, 40))]))
  for (const [userFields, expected] of [
    [[current(joined, anchor, badge), worn], 13],
    [[current(joined, anchor, badge, field(2, 0, 1))], 1],
    [[current(joined, anchor, badge, field(2, 0, 0))], 0],
    [[current(anchor, badge), worn], undefined],
    [[current(joined, badge)], undefined],
    [[current(joined, anchor, field(4, 2, icon(4)))], undefined],
    [[current(joined, anchor, field(4, 2, icon(2, 'webcast/fansclub_level_v7_15.png')))], undefined],
    [[current(joined, anchor, field(4, 2, icon(2, 'webcast/fansclub_level_v6_101.png')))], undefined],
    [[field(24, 2, field(2, 2, Buffer.concat([joined, anchor, badge]))), worn], undefined]
  ]) {
    const {comments:[event]} = await decodeDouyinFrame(frame([chat({userFields})]), {platformRoomId:'123456'})
    assert.equal(event.fanLevel, expected)
    assert.equal(event.honorLevel, undefined)
  }
})

test('decodes synthetic none and gzip PushFrame chat messages with normalized IDs', async()=>{
  for(const encoding of ['none','gzip']) {
    const result=await decodeDouyinFrame(frame([chat()],{encoding}),{platformRoomId:'123456',startedAt:start})
    assert.equal(result.status,'decoded')
    assert.deepEqual(result.comments,[{eventId:'44',source:'websocket',text:'hello',nickname:'Ada',userId:'7',occurredAt:2000000000000}])
  }
})

test('decodes the real 2026-11-06 frame shape: type=msg, label=pb, gzip, differing ids, no create_time',async()=>{
  const room='7705065629467904806'
  const common=Buffer.concat([field(1,2,str('WebcastChatMessage')),field(2,0,111),field(3,0,BigInt(room)),field(6,0,1)])
  const user=Buffer.concat([field(1,0,7),field(3,2,str('彼岸是岸'))])
  const c=Buffer.concat([field(1,2,common),field(2,2,user),field(3,2,str('老公帅，你来搞笑的吧'))])
  const message=Buffer.concat([field(1,2,str('WebcastChatMessage')),field(2,2,c),field(3,0,222)])
  const payload=Buffer.concat([field(6,2,str('pb')),field(7,2,str('msg')),field(8,2,gzipSync(Buffer.concat([field(1,2,message)])))])
  const result=await decodeDouyinFrame(payload,{platformRoomId:room,startedAt:0})
  assert.equal(result.status,'decoded')
  assert.equal(result.rejectedComments,0)
  assert.equal(result.comments.length,1)
  assert.equal(result.comments[0].eventId,'222')
  assert.equal(result.comments[0].text,'老公帅，你来搞笑的吧')
  assert.equal(result.comments[0].nickname,'彼岸是岸')
  assert.ok(result.comments[0].occurredAt>0)
})

test('heartbeat frames are ignored without being counted as failures',async()=>{
  const hb=Buffer.concat([field(7,2,str('hb')),field(8,2,Buffer.from([1,2,3]))])
  assert.equal((await decodeDouyinFrame(hb,{platformRoomId:'123456',startedAt:0})).reason,'HEARTBEAT')
})

test('decoder rejects wrong room, old timestamp, unsupported encoding/type, malformed and oversized frames',async()=>{
  assert.equal((await decodeDouyinFrame(frame([chat({room:'9'})]),{platformRoomId:'123456',startedAt:start})).rejectedComments,1)
  assert.equal((await decodeDouyinFrame(frame([chat({time:1999999999})]),{platformRoomId:'123456',startedAt:start})).rejectedComments,1)
  assert.equal((await decodeDouyinFrame(frame([chat()],{encoding:'br'}),{platformRoomId:'123456',startedAt:start})).reason,'UNSUPPORTED_ENCODING')
  assert.equal((await decodeDouyinFrame(frame([chat()],{payloadType:'json'}),{platformRoomId:'123456',startedAt:start})).reason,'UNSUPPORTED_PAYLOAD_TYPE')
  assert.equal((await decodeDouyinFrame(Buffer.from([0xff]),{platformRoomId:'123456',startedAt:start})).status,'ignored')
  assert.equal((await decodeDouyinFrame(Buffer.alloc(DOUYIN_FRAME_LIMITS.frameBytes+1),{platformRoomId:'123456',startedAt:start})).reason,'FRAME_LIMIT')
  assert.equal((await decodeDouyinFrame(frame([chat()]),{platformRoomId:'bad',startedAt:start})).reason,'ROOM_CONTEXT_REQUIRED')
})

test('frame collector accepts only actual public Douyin push sockets and dispatches decoded comments without DOM fallback',async()=>{
  const page=new EventEmitter(), ingested=[], stopped=[], statuses=[]
  const pipeline={startSource:scope=>({generation:1,...scope}),stopSource:s=>stopped.push(s),ingest:async(s,c)=>ingested.push(c)}
  const collector=new PublicDouyinFrameCollector({scope:{tenantId:'t',roomId:'r',sessionId:'s'},pipeline,onStatus:value=>statuses.push(value.status)})
  collector.page=page
  const current=()=>true, source={generation:1}
  collector.source=source
  await collector._attachPage(page,{current,source})
  const valid=new EventEmitter(); valid.url=()=> 'wss://webcast3-ws-web-lq.douyin.com/webcast/im/push/v2/?room_id=123456'
  const invalid=new EventEmitter(); invalid.url=()=> 'wss://evil.example/webcast/im/push/v2/?room_id=123456'
  page.emit('websocket',invalid); page.emit('websocket',valid)
  assert.equal(collector.frameState.ready,undefined)
  valid.emit('framereceived',{payload:frame([chat()])})
  await new Promise(resolve=>setTimeout(resolve,20))
  assert.equal(ingested.length,1); assert.equal(ingested[0].text,'hello')
  assert.equal(collector.frameState.ready,true)
  assert.deepEqual(statuses,['watching'])
  assert.equal(collector.getDiagnostics().sockets,1)
  assert.deepEqual(await collector._watchPage(page,{current,source}),{status:'watching',transport:'browser-websocket'})
  await collector.stop()
  assert.deepEqual(stopped,[source])
  const before=ingested.length
  valid.emit('framereceived',{payload:frame([chat({id:45})])})
  assert.equal(ingested.length,before)
  assert.equal(valid.listenerCount('framereceived'),0)
  assert.equal(page.listenerCount('websocket'),0)
})
