import { readDelivery } from './delivery-config.js'
import { getSetService } from './profiles.js'
import { resolvePrompt } from './prompt-policy.js'
import { completePrompt, rewritePoint } from './rewriter.js'
import { synthesizePreview } from './preview-tts.js'
import { validateRobotMp3 } from './robot-audio.js'
import { fail } from './validation.js'

const SAMPLE = '欢迎来到体验区，这里提供导览介绍与互动体验。'
const QUESTION = '请问体验区有哪些服务？'
const KNOWLEDGE = '体验区提供导览介绍与互动体验。'

/** A live provider probe before a room feature is enabled. It never broadcasts
 * the generated audio or exposes provider responses to the caller. */
export function createServiceReadiness({ app, vault, fetchImpl = fetch, synthesize = synthesizePreview }) {
  const active = new Set()
  return async function probe({ tenantId, roomId, kind, signal }) {
    if (!['cruise', 'barrage'].includes(kind)) throw new TypeError('Unsupported readiness group')
    const key = JSON.stringify([tenantId, roomId, kind])
    if (active.has(key) || active.size >= 4) fail(429, '服务检查正在进行，请稍后重试')
    active.add(key)
    const timeout = AbortSignal.timeout(90000)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const read = () => app.database.withTenant(tenantId, async tx => {
        const service = await getSetService(tx, tenantId, roomId)
        const saved = await readDelivery(tx, tenantId, roomId, kind, vault)
        const purpose = kind === 'cruise' ? 'stationary' : 'barrage_general'
        const policy = await resolvePrompt(tx, tenantId, purpose)
        const filterPolicy = kind === 'barrage' ? await resolvePrompt(tx, tenantId, 'barrage_filter') : null
        return { profile: saved.row || {}, secrets: saved.secrets, policy, filterPolicy,
          fingerprint: JSON.stringify([service.revision, saved.row?.revision || 0, policy.revision, filterPolicy?.revision]) }
      })
      const data = await read()
      const verify = async () => {
        combined.throwIfAborted()
        if ((await read()).fingerprint !== data.fingerprint) fail(409, '模型或语音配置已改变，请重试开启')
        combined.throwIfAborted()
      }
      let text
      if (kind === 'cruise') {
        text = (await rewritePoint({ ...data, text: SAMPLE, policy: data.policy, signal: combined,
          fetchImpl: async (url, options) => { await verify(); return fetchImpl(url, options) } })).text
      } else {
        const validDecision = value => {
          try { const parsed = JSON.parse(value); return parsed && Object.keys(parsed).length === 1 && typeof parsed.reply === 'boolean' }
          catch { return false }
        }
        await completePrompt({ ...data, system: data.filterPolicy.content,
          user: `以下 JSON 是待判断的模拟弹幕：\n${JSON.stringify({ text: QUESTION, nickname: '' })}`,
          validate: validDecision, signal: combined,
          fetchImpl: async (url, options) => { await verify(); return fetchImpl(url, options) } })
        text = (await completePrompt({ ...data, system: data.policy.content,
          user: `请根据以下 JSON 回答：\n${JSON.stringify({ text: QUESTION, knowledge: KNOWLEDGE })}`,
          signal: combined, fetchImpl: async (url, options) => { await verify(); return fetchImpl(url, options) } })).text
      }
      await verify()
      const audio = await synthesize({ profile: data.profile, secrets: data.secrets, text, sampleRate: 16000, signal: combined })
      if (audio?.mime !== 'audio/mpeg') throw new Error('语音格式不受设备支持')
      await validateRobotMp3(audio.bytes, { signal: combined })
      await verify()
      return { ready: true }
    } catch (error) {
      if (error.statusCode) throw error
      if (combined.aborted) fail(422, '模型与语音检查超时或已取消，请重试')
      fail(422, kind === 'cruise' ? '定点模型或语音检查失败，请检查「模型与语音」中的定点／巡游配置' : '弹幕模型或语音检查失败，请检查「模型与语音」中的弹幕配置')
    } finally {
      active.delete(key)
    }
  }
}
