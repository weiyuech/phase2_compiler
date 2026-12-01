import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeBarrageRecap, rankBarrageCandidates } from '../server/barrage-recap-analysis.js'
import { playBarrageReply } from '../server/runtime/barrage-reply-window.js'

test('live windows with enough slots preserve eligible arrival order without calling the embedding model', async () => {
  const options = { embed: () => { throw Error('unexpected embedding') } }
  const docs = '本间仅介绍甜点的口味'
  assert.deepEqual(await rankBarrageCandidates(['能用冰袋寄送吗？'], docs, 1, options), [0])
  const texts = ['😀', '能开票吗？', '６６６', '几点发货？', '你好！', '能开票吗!']
  assert.deepEqual(await rankBarrageCandidates(texts, docs, 2, options), [1, 3])
  assert.deepEqual(await rankBarrageCandidates(texts, docs, 3, options), [1, 3])
  assert.deepEqual(await rankBarrageCandidates(texts, ' ', 1, options), [1])
  assert.deepEqual(await rankBarrageCandidates(['谢谢！', '123', '😀'], docs, 1, options), [])
})

test('overflow selects the highest document scores even below the recap cutoff or with identical vectors', async () => {
  const vectors = { '本间资料': [1, 0], '保质多久': [0, 1], '支持冷藏吗': [0.3, 1], '可以冷冻吗': [0.3, 1] }
  const embed = async batch => batch.map(text => vectors[text])
  const texts = ['保质多久', '支持冷藏吗', '可以冷冻吗']
  assert.deepEqual(await rankBarrageCandidates(texts, '本间资料', 2, { embed }), [1, 2])
  const report = await analyzeBarrageRecap(texts, '本间资料', { embed })
  assert.equal(report.related, 0)
  assert.equal(report.unrelated, 3)
})

test('immediate ranking only deduplicates exact trimmed text and never applies a relevance cutoff', async () => {
  const texts = ['能开票吗？', '能开票吗!', '能  开票吗', '能 开票吗', '能开2张票吗', '能开3张票吗', ' 能开票吗？ ']
  const excluded = []
  const options = { exactDuplicates: true, onExcluded: (index, reason) => excluded.push([index, reason]),
    embed() { throw Error('Enough slots must not embed') } }
  assert.deepEqual(await rankBarrageCandidates(texts, '本间资料', 6, options), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(excluded, [[6, 'duplicate-text']])
  const embedded = []
  const embed = async batch => { embedded.push(...batch); return batch.map(text => text === '本间资料' ? [1, 0] : [0, 1]) }
  assert.deepEqual(await rankBarrageCandidates(texts, '本间资料', 2, { exactDuplicates: true, embed }), [0, 1])
  for (const text of texts.slice(0, 6)) assert(embedded.includes(text), text)
})

test('bundled Chinese model separates room FAQs, ranks below-threshold gaps, and counts greetings without suggesting them',async () => {
  const docs = '口味：卤肉有原味和香辣两种口味。\n净重：每袋250克。\n发货：下单后48小时内发货。'
  const comments = ['这个卤肉辣不辣？','原味有辣吗','每袋多少克','什么时候发货','明天会不会下雨','能用空气炸锅加热吗','来了','😀','能冷冻保存吗']
  const report = await analyzeBarrageRecap(comments,docs)
  assert.equal(report.total,9)
  assert.equal(report.related+report.unrelated,9)
  assert(report.related>=3)
  assert(report.unrelated>=3)
  assert(report.suggestions.includes('能冷冻保存吗'))
  assert(!report.suggestions.includes('来了')&&!report.suggestions.includes('😀'))
  const selected = await rankBarrageCandidates(comments,docs,3)
  assert.equal(selected.length,3)
  assert(selected.every(i=>i<4))
})

test('recap ranks at most nine unique suggestions below cutoff, and counts each occurrence',async () => {
  const texts = Array.from({length:12},(_,i)=>'主题'+i)
  const embed = async batch=>batch.map(text=>{
    if(text==='资料') return [1,0]
    const cosine = Number(text.replace('主题',''))/30
    return [cosine,Math.sqrt(1-cosine*cosine)]
  })
  const report = await analyzeBarrageRecap([...texts,'主题11'],'资料',{embed})
  assert.equal(report.unrelated,13)
  assert.deepEqual(report.suggestions,texts.slice(3).reverse())
})

test('batch replies wait for the matching stream finish, including a receipt before dispatch returned',async () => {
  for(const early of [false,true]){
    const subs=new Set(),controller=new AbortController()
    const notify=(streamId,status)=>{for(const fn of subs)fn({type:'playback',tenantId:'t',roomId:'r',source:'barrage',streamId,status})}
    const runtime={subscribe(fn){subs.add(fn);return ()=>subs.delete(fn)},async play(){
      if(early)notify('right','completed')
      return {streamId:'right',status:'dispatched',durationMs:300}
    }}
    let done=false
    const wait=playBarrageReply(runtime,{tenantId:'t',roomId:'r',signal:controller.signal}).then(r=>{done=true;return r})
    if(!early){
      notify('other','completed')
      await new Promise(r=>setImmediate(r))
      assert.equal(done,false)
      notify('right','completed')
    }
    assert.equal((await wait).status,'completed')
    assert.equal(subs.size,0)
  }
})

for (const early of [false, true]) test(`reply watchdog uses first matching start ${early ? 'before' : 'after'} dispatch returns`, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  let notify, release, outcome
  const dispatch = new Promise(resolve => { release = resolve })
  const runtime = { subscribe(fn) { notify = fn; return () => {} }, play: () => dispatch }
  const wait = playBarrageReply(runtime, { tenantId: 't', roomId: 'r', signal: new AbortController().signal })
    .then(result => { outcome = result.status })
  const started = streamId => notify({ type: 'playback', source: 'barrage', tenantId: 't', roomId: 'r', streamId, status: 'playing' })
  const sent = { streamId: 'right', status: 'dispatched', durationMs: 1000 }
  if (!early) release(sent)
  await Promise.resolve()
  started('other')
  t.mock.timers.tick(8000)
  started('right')
  t.mock.timers.tick(18000)
  started('right')
  if (early) release(sent)
  await Promise.resolve()
  t.mock.timers.tick(17999)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(outcome, undefined)
  t.mock.timers.tick(1)
  await wait
  assert.equal(outcome, 'unknown')
})
