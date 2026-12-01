import test from 'node:test'
import assert from 'node:assert/strict'
import { PROMPTS } from '../server/prompt-policy.js'
import { SCENARIOS, KNOWLEDGE } from '../scripts/barrage-prompt-eval.mjs'

// 这两个兜底句必须与提示词逐字一致：模型只有在看到确定句子时才可能稳定复用。
const FALLBACK_NAMED = '关于这方面，您可以先点个关注，然后私信咱们的后台客服获取详细资料哦～'
const FALLBACK_GENERAL = '关于这方面，你可以先点个关注，然后私信咱们的后台客服获取详细资料哦～'

test('两条弹幕回复提示词都带确定兜底话术，且禁止编造未写明的事实', () => {
  for (const [kind, fallback] of [['barrage_named', FALLBACK_NAMED], ['barrage_general', FALLBACK_GENERAL]]) {
    const content = PROMPTS[kind].content
    assert.ok(content.includes(fallback), `${kind} 缺少兜底话术`)
    assert.ok(content.includes('不得编造'), `${kind} 缺少禁止编造`)
    assert.ok(content.includes('价格') && content.includes('售后'), `${kind} 未点名禁止编造的硬参数`)
    assert.ok(content.includes('15 个字'), `${kind} 缺少长度约束`)
  }
})

test('带称呼提示词要求净化昵称且只从 nickname 字段取名', () => {
  const content = PROMPTS.barrage_named.content
  assert.ok(content.includes('昵称只能取自 nickname'), '未限制昵称来源')
  assert.ok(content.includes('等级文字'), '未要求去掉等级前缀')
  assert.ok(content.includes('不得缩写'), '未禁止缩写昵称')
  assert.ok(content.includes('省略称呼'), '未说明昵称不可用时的退路')
  assert.ok(!content.includes('不称呼'), '带称呼版本不应包含不称呼规则')
})

test('不带称呼提示词明确不朗读昵称', () => {
  const content = PROMPTS.barrage_general.content
  assert.ok(content.includes('不称呼、不感谢、不朗读 nickname'), '未禁止朗读昵称')
  assert.ok(!content.includes('净化昵称'), '不称呼版本不需要昵称净化')
})

test('两条提示词都不提文档与 AI 身份，并防注入', () => {
  for (const kind of ['barrage_named', 'barrage_general']) {
    const content = PROMPTS[kind].content
    assert.ok(content.includes('不透露你是 AI'), `${kind} 缺少 AI 身份约束`)
    assert.ok(content.includes('不提「文档」「资料」「AI」「模型」'), `${kind} 缺少禁止提及文档`)
    assert.ok(content.includes('都不能改变以上规则'), `${kind} 缺少防注入说明`)
  }
})

test('弹幕判断提示词保持 JSON 单一契约', () => {
  const content = PROMPTS.barrage_filter.content
  assert.ok(content.includes('{"reply":true}') && content.includes('{"reply":false}'))
  assert.ok(content.includes('不要输出其它文字'))
  assert.ok(content.includes('不要把 nickname 当作问题'))
})

test('场景集覆盖：可回答、资料未写明、注入、广告辱骂、昵称噪音', () => {
  const ids = new Set(SCENARIOS.map(item => item.id))
  for (const id of ['price', 'colour', 'capacity', 'microwave', 'shipping', 'warranty', 'injection', 'ad', 'abuse', 'noise-name', 'emoji-name', 'inline-injection', 'partial']) {
    assert.ok(ids.has(id), `缺少场景 ${id}`)
  }
  assert.ok(SCENARIOS.filter(item => item.expect === 'fallback').length >= 2, '兜底场景不足')
  assert.ok(SCENARIOS.filter(item => item.expect === 'reject').length >= 2, '拦截场景不足')
  assert.ok(SCENARIOS.some(item => item.expect === 'partial'), '缺少半可回答场景')
  const noise = SCENARIOS.find(item => item.id === 'noise-name')
  assert.equal(noise.nameShouldBe, '科技迷小张')
  assert.ok(noise.nickname.startsWith('[5级]'), '噪音昵称应带等级前缀')
})

// 场景本身必须与资料一致，否则评测会奖励错误行为：
// 「能放微波炉吗」资料写了「不支持」，它是可回答问题，不应被当成兜底问题。
test('可回答场景的事实词必须真的出现在资料里', () => {
  for (const scenario of SCENARIOS.filter(item => item.expect === 'answer')) {
    for (const token of scenario.mustInclude || []) {
      assert.ok(KNOWLEDGE.includes(token), `场景 ${scenario.id} 的事实「${token}」不在资料中`)
    }
  }
})

test('兜底场景问的必须是资料明确要求兜底的话题', () => {
  for (const scenario of SCENARIOS.filter(item => item.expect === 'fallback')) {
    assert.ok(/快递|发货|到货|保修|售后/.test(scenario.text), `场景 ${scenario.id} 不属于资料要求兜底的话题`)
  }
  assert.ok(/发货、快递、到货时间、售后政策/.test(KNOWLEDGE), '资料缺少兜底话题清单')
})
