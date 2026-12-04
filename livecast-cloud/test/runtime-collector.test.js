import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedPlatformUrl, normalizeLiveUrl, platformLevels, platformTransport } from '../server/runtime/live-platforms.js'
import { isPublicAddress, publicPlatformRequest } from '../server/runtime/public-web-collector.js'

test('collector accepts canonical Douyin and Kuaishou room URLs only', () => {
  assert.equal(normalizeLiveUrl('123456789'), 'https://live.douyin.com/123456789')
  assert.equal(normalizeLiveUrl('https://live.douyin.com/123456789/'),'https://live.douyin.com/123456789')
  assert.equal(normalizeLiveUrl('https://live.kuaishou.com/u/PLX213015'), 'https://live.kuaishou.com/u/PLX213015')
  assert.equal(normalizeLiveUrl('https://live.kuaishou.com/u/PLX213015/'), 'https://live.kuaishou.com/u/PLX213015')
  // Share links carry tracking parameters; they are dropped, never navigated to.
  assert.equal(normalizeLiveUrl('https://live.kuaishou.com/u/PLX213015?from=share'), 'https://live.kuaishou.com/u/PLX213015')
  for(const url of ['http://live.douyin.com/123456','https://127.0.0.1/123456','https://live.douyin.com.evil.test/123456',
    'https://name:pass@live.douyin.com/123456','https://live.douyin.com:8080/123456','https://live.douyin.com/123456?redirect=http://localhost',
    'https://www.tiktok.com/@abc/live','file:///etc/passwd','https://live.douyin.com/',
    'http://live.kuaishou.com/u/abc','https://live.kuaishou.com.evil.test/u/abc','https://live.kuaishou.com/u/',
    'https://live.kuaishou.com/profile/abc','https://live.kuaishou.com:8443/u/abc','https://user:pass@live.kuaishou.com/u/abc']) assert.throws(()=>normalizeLiveUrl(url))
})

test('request/WS egress restricts schemes, platform suffixes, ports and literal IPs', () => {
  assert.equal(allowedPlatformUrl('https://lf1.douyinstatic.com/a.js'),true)
  assert.equal(allowedPlatformUrl('wss://webcast3-ws-web-lq.douyin.com/webcast/im/push/',{websocket:true}),true)
  // Kuaishou serves its room shell, media, emoji and logs from several first-party hosts.
  for(const url of ['https://live.kuaishou.com/u/abc','https://p2-game.kskwai.com/a.js',
    'https://p66-live.wsbkwai.com/a','https://static.yximgs.com/a.png','https://gdfp.gifshow.com/a',
    'https://log-sdk.ksapisrv.com/a','https://verification.kuaishouzt.cn/a']) assert.equal(allowedPlatformUrl(url),true,url)
  for(const url of ['http://live.douyin.com','https://douyin.com.evil.test','https://localhost','https://169.254.169.254',
    'https://douyin.com:9000','https://user:pass@douyin.com','data:text/html,a','file:///etc/passwd',
    'https://kuaishou.com.evil.test/u/abc','https://live.kuaishou.com:9000/u/abc']) assert.equal(allowedPlatformUrl(url),false)
})

test('DNS checks refuse mixed private/public answers and metadata/private ranges', async () => {
  for(const address of ['127.0.0.1','10.1.1.1','172.16.0.1','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1']) assert.equal(isPublicAddress(address),false,address)
  for(const address of ['1.1.1.1','223.5.5.5','2606:4700:4700::1111']) assert.equal(isPublicAddress(address),true,address)
  assert.equal(await publicPlatformRequest('https://live.douyin.com/123456',{resolve:async()=>[{address:'1.1.1.1'},{address:'127.0.0.1'}]}),false)
  assert.equal(await publicPlatformRequest('https://live.douyin.com/123456',{resolve:async()=>[{address:'1.1.1.1'}]}),true)
})

import { PublicWebCollector } from '../server/runtime/public-web-collector.js'
import { BarragePipeline } from '../server/runtime/barrage-pipeline.js'

test('stopping during delayed browser start closes late browser and aborts source', async () => {
  let resolveBrowser
  const pending = new Promise(resolve => { resolveBrowser=resolve })
  let closes=0
  const pipeline = new BarragePipeline({handle:()=>{}})
  const collector = new PublicWebCollector({scope:{tenantId:'a',roomId:'r',sessionId:'s'}, pipeline,
    checkRequest:async()=>true, browserFactory:()=>pending})
  const start = collector.start('123456789')
  await new Promise(resolve=>setImmediate(resolve))
  await collector.stop()
  resolveBrowser({close:async()=>{closes++}})
  assert.equal((await start).status,'stopped')
  assert.equal(closes,1)
  assert.equal(pipeline.sources.size,0)
})

test('failed browser startup is explicit unavailable and clears active source', async () => {
  const statuses=[]
  const pipeline=new BarragePipeline({handle:()=>{}})
  const collector=new PublicWebCollector({scope:{tenantId:'a',roomId:'r',sessionId:'s'},pipeline,
    checkRequest:async()=>true,onStatus:e=>statuses.push(e),browserFactory:async()=>{throw new Error('private internals')}})
  const result=await collector.start('123456789')
  assert.equal(result.status,'unavailable')
  assert.equal(result.error,'PUBLIC_CHAT_UNAVAILABLE')
  assert.equal(pipeline.sources.size,0)
  assert.equal(statuses.at(-1).status,'unavailable')
  assert.equal(JSON.stringify(statuses).includes('private internals'),false)
})

test('each platform declares which audience levels and transport it actually has', () => {
  // Douyin decodes both levels from the room's protobuf stream.
  assert.deepEqual(platformLevels('https://live.douyin.com/123456789'), { honor: true, fan: true })
  // Kuaishou's chat row is only "昵称：内容" and the page opens no socket.
  assert.deepEqual(platformLevels('https://live.kuaishou.com/u/PLX213015'), { honor: false, fan: false })
  // An unknown or empty link reports none, so no level filter can silence a room.
  assert.deepEqual(platformLevels(''), { honor: false, fan: false })
  assert.equal(platformTransport('https://live.douyin.com/123456789'), 'websocket')
  assert.equal(platformTransport('https://live.kuaishou.com/u/PLX213015'), 'dom')
  assert.equal(platformTransport(''), null)
})
