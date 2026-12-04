import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createDatabase } from '../server/db.js'
import { buildApp } from '../server/app.js'
import { createExtensions } from '../server/extensions.js'
import { createVault } from '../server/secrets.js'

async function setup(t, { grantAccess = true } = {}) {
  const db = await createDatabase(); await db.migrate()
  const calls = [], audioCalls = []
  let decision = '{"reply":true}', ttsFailure = false
  const app = await buildApp({ database: db, extensionRoutes: createExtensions({ vault: createVault(randomBytes(32)),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body); calls.push(body)
      const isFilter = body.messages[0].content.includes('"reply":true')
      return new Response(JSON.stringify({ choices: [{ message: { content: isFilter ? decision : '依据已保存资料生成的模拟口播' }, finish_reason: 'stop' }] }))
    },
    synthesizePreview: async data => {
      audioCalls.push({ text: data.text, voice: data.profile.voice })
      if (ttsFailure) throw new Error('模拟 TTS 失败')
      return { mime: 'audio/mpeg', bytes: Buffer.from('fixture-audio-only') }
    },
  }) })
  t.after(async () => { await app.close(); await db.close() })
  const req = (u, method, url, payload) => app.inject({ method, url, payload: payload && method==='PUT' && (url.includes('/configuration/') || url.endsWith('/service-access')) ? {...payload,currentPassword:'function-preview-password'} : payload,
    headers: { origin: 'http://127.0.0.1:4173', 'x-livecast-request': '1', ...u?.headers } })
  async function user(name) {
    const response = await req(null, 'POST', '/api/v1/auth/register', { name, email: name+'@example.test', password: 'function-preview-password' })
    const body = response.json()
    return { id: body.user.id, tenantId: body.user.tenantId,
      headers: { cookie: response.headers['set-cookie'].split(';')[0], 'x-csrf-token': body.csrfToken } }
  }
  const admin = await user('function-staff'), customer = await user('function-customer'), other = await user('function-other')
  await db.transaction(async tx => { await tx.query('RESET ROLE'); await tx.query('INSERT INTO platform_admins(user_id) VALUES($1)', [admin.id]) })
  const room = (await req(customer, 'POST', '/api/v1/rooms', { name: '模拟功能房间' })).json().room
  const base = `/api/v1/rooms/${room.id}`, adminBase = `/api/v1/admin/customers/${customer.tenantId}/sets/${room.id}`
  if (grantAccess) await req(admin, 'PUT', `/api/v1/admin/customers/${customer.tenantId}/service-access`, { byokEnabled: true })
  const profile = { provider: 'doubao', model: 'fixture-model', voice: 'fixture-voice', fallbackProvider: 'none' }
  for (const kind of ['barrage','cruise','transit']) {
    const saved = await req(grantAccess ? customer : admin, 'PUT', (grantAccess ? base : adminBase)+'/configuration/'+kind, { revision: grantAccess ? 1 : 0, profile, credentials: { doubaoKey: 'fixture-model-key', ttsKey: 'fixture-tts-key' } })
    assert.equal(saved.statusCode, 200, saved.body)
  }
  await req(customer, 'PUT', base+'/program', { mode: 'stationary', stationaryText: '定点资料', barrageKnowledge: '弹幕专属事实', revision: 0 })
  const point = (await req(customer, 'POST', base+'/points', { name: '模拟点位', body: '点位资料' })).json().point
  const run = (body = {}, who = customer) => req(who, 'POST', base+'/function-tests', { simulation: true, workflow: 'barrage', text: '有什么特点？', ...body })
  return { db, req, admin, customer, other, room, point, base, adminBase, profile, run, calls, audioCalls,
    setDecision: value => { decision = value }, failTts: () => { ttsFailure = true } }
}

test('admin and customer use one shared room configuration; old handoff summary is retired', async t => {
  const { req, admin, customer, other, room, base, adminBase, profile } = await setup(t)
  const retired = await req(admin, 'GET', adminBase+'/handoff')
  assert.equal(retired.statusCode, 410)
  assert.equal((await req(other, 'GET', base+'/function-tests')).statusCode, 404)
  const adminConfig=(await req(admin, 'GET', adminBase+'/configuration')).json().groups
  const customerConfig=(await req(customer, 'GET', base+'/configuration')).json().groups
  assert.deepEqual(adminConfig,customerConfig)
  assert.equal(adminConfig.find(group=>group.kind==='barrage').model,profile.model)
  assert.equal((await req(admin, 'PUT', adminBase+'/configuration/barrage', { revision: 2, profile })).statusCode, 200)
  assert.equal((await req(customer, 'GET', base+'/configuration')).json().groups.find(group=>group.kind==='barrage').revision,3)
  assert.equal((await req(admin, 'PUT', adminBase+'/connection-source', { source: 'byok', revision: 0 })).statusCode, 410)
  assert.equal((await req(admin, 'POST', adminBase+'/function-tests', { simulation: true, workflow: 'barrage', text: '模拟' })).statusCode, 200)
})

test('弹幕: explicit simulation runs filter → reply with room knowledge → synthesis and returns local preview only', async t => {
  const { run, calls, audioCalls } = await setup(t)
  assert.equal((await run({ simulation: false })).statusCode, 400)
  assert.equal(calls.length, 0)
  const response = await run({ named: true, nickname: '模拟观众' })
  assert.equal(response.statusCode, 200, response.body)
  const result = response.json()
  assert.equal(result.simulation, true)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.stages.map(stage => [stage.key, stage.status]), [['filter','passed'],['reply','passed'],['tts','passed']])
  assert.equal(calls.length, 2)
  assert.ok(calls[1].messages[1].content.includes('弹幕专属事实'))
  assert.ok(calls[1].messages[1].content.includes('模拟观众'))
  assert.equal(audioCalls.length, 1)
  assert.equal(audioCalls[0].text, result.text)
  assert.equal(result.audio.mime, 'audio/mpeg')
  assert.equal(Buffer.from(result.audio.base64, 'base64').toString(), 'fixture-audio-only')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(result.streamId, undefined)
})

test('弹幕: filter rejection or malformed decision never reaches reply or TTS; TTS failure stays partial', async t => {
  const { run, calls, audioCalls, setDecision, failTts } = await setup(t)
  setDecision('{"reply":false}')
  let result = (await run()).json()
  assert.equal(result.status, 'filtered'); assert.equal(calls.length, 1); assert.equal(audioCalls.length, 0)
  assert.equal(result.audio, null); assert.equal(result.stages[1].status, 'skipped')
  setDecision('not-json')
  result = (await run()).json()
  assert.equal(result.status, 'partial'); assert.equal(result.stages[0].status, 'failed'); assert.equal(audioCalls.length, 0)
  setDecision('{"reply":true}'); failTts()
  result = (await run()).json()
  assert.equal(result.status, 'partial'); assert.equal(result.stages[2].status, 'failed')
  assert.ok(result.text); assert.equal(result.audio, null)
})

test('过渡／手动服务: transition rewrites before TTS; manual sends entered text directly to TTS', async t => {
  const { run, calls, audioCalls } = await setup(t)
  const transition = (await run({ workflow: 'transit', text: '下一段内容的事实资料' })).json()
  assert.equal(transition.status, 'completed'); assert.equal(calls.length, 1)
  assert.equal(audioCalls[0].text, transition.text)
  const manual = (await run({ workflow: 'manual', text: '手动模拟正文' })).json()
  assert.equal(manual.status, 'completed'); assert.equal(calls.length, 1)
  assert.equal(audioCalls[1].text, '手动模拟正文')
})

test('点位／定点: each saved source rewrites and synthesizes without changing live mode', async t => {
  const { req, customer, run, point, base, calls, audioCalls } = await setup(t)
  assert.equal((await run({ workflow: 'point', pointId: point.id })).json().status, 'completed')
  assert.ok(calls[0].messages[1].content.includes('点位资料'))
  assert.equal((await run({ workflow: 'stationary' })).json().status, 'completed')
  assert.ok(calls[1].messages[1].content.includes('定点资料'))
  assert.equal(audioCalls.length, 2)
  assert.equal((await req(customer, 'GET', base+'/program')).json().program.mode, 'stationary')
})

test('function simulations deny foreign rooms but remain available after customer configuration access is revoked', async t => {
  const { req, admin, customer, other, base, run, calls, audioCalls } = await setup(t)
  assert.equal((await run({}, other)).statusCode, 404)
  assert.equal(calls.length, 0); assert.equal(audioCalls.length, 0)
  await req(admin, 'PUT', `/api/v1/admin/customers/${customer.tenantId}/service-access`, { byokEnabled: false })
  assert.equal((await req(customer, 'GET', base+'/configuration')).statusCode, 403)
  const inputs = await req(customer, 'GET', base+'/function-tests')
  assert.equal(inputs.statusCode, 200, inputs.body)
  assert.deepEqual(Object.keys(inputs.json()), ['points'])
  const response = await run()
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().status, 'completed')
  assert.equal(calls.length, 2); assert.equal(audioCalls.length, 1)
  for (const body of [inputs.body, response.body]) {
    assert.ok(!body.includes('fixture-model-key')); assert.ok(!body.includes('fixture-tts-key'))
  }
})


test('customer without a configuration grant can run administrator-configured simulations without seeing service settings or keys', async t => {
  const { req, customer, base, run, calls, audioCalls } = await setup(t, { grantAccess: false })
  assert.equal((await req(customer, 'GET', base+'/configuration')).statusCode, 403)
  const inputs = await req(customer, 'GET', base+'/function-tests')
  assert.equal(inputs.statusCode, 200, inputs.body)
  assert.deepEqual(Object.keys(inputs.json()), ['points'])
  const response = await run()
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().status, 'completed')
  assert.equal(calls.length, 2); assert.equal(audioCalls.length, 1)
  for (const body of [inputs.body, response.body]) {
    for (const secret of ['fixture-model-key', 'fixture-tts-key', 'fixture-model', 'fixture-voice']) assert.ok(!body.includes(secret))
  }
})
