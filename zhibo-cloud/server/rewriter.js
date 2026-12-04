import { buildStationaryPrompt, isLongStationarySource } from '../../src/llm/stationary-prompt.js'

const PROVIDERS = {
  doubao: { endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', key: 'doubaoKey' },
  deepseek: { endpoint: 'https://api.deepseek.com/chat/completions', key: 'deepseekKey' },
  qwen: { endpoint: 'https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions', key: 'qwenKey' },
}
const ark = { endpoint: PROVIDERS.doubao.endpoint, key: 'deepseekArkKey' }

async function boundedJson(response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('模型未返回内容')
  const chunks = []; let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 256 * 1024) { await reader.cancel(); throw new Error('模型返回内容过长') }
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally { reader.releaseLock() }
}

function spokenWords(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

function repeatsSpeech(text, previousText) {
  const a = spokenWords(text), b = spokenWords(previousText)
  if (a === b || (previousText.length === 2000 && a.startsWith(b))) return true
  if (!a || !b) return false
  const short = Math.min(a.length, b.length), long = Math.max(a.length, b.length)
  // A single changed particle or a few words substituted in an otherwise
  // identical sentence sound like the same script when read aloud.
  let prefix = 0, suffix = 0
  while (prefix < short && a[prefix] === b[prefix]) prefix++
  while (suffix < short - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  if (prefix + suffix >= 0.8 * long) return true
  return a.replace(/[啊呀啦哦呢吧]$/u, '') === b.replace(/[啊呀啦哦呢吧]$/u, '')
}

const greetings = ['你好', '您好', '您好呀', '大家好', '各位好', '大家好啊', '各位朋友好']

function shortFollowUp(source, previousText, accepted, iteration) {
  const word = spokenWords(source)
  const spoken = spokenWords(accepted)
  let alternatives
  if (greetings.includes(word) && greetings.includes(spoken)) {
    alternatives = ['大家好！', '各位好！', '您好呀！', '各位朋友好！']
  } else if (/^\p{Script=Han}{1,2}$/u.test(source.trim()) && spoken.includes(word) && spokenWords(previousText).includes(word)) {
    // Quote a bare word only from the validated model output. Longer
    // sentences may contain qualifications that must never be stripped.
    alternatives = spoken === word
      ? [`说起“${spoken}”，您最先想到什么？`, `咱们聊聊“${spoken}”这个词吧。`, `听到“${spoken}”，您有什么想分享的吗？`]
      : ['刚才提到的这个词，让您想到了什么？', '说起这个词，您有什么想分享的吗？', '您会怎么理解刚才这个词呢？']
  } else {
    return accepted
  }
  for (let offset = 0; offset < alternatives.length; offset++) {
    const line = alternatives[(iteration - 1 + offset) % alternatives.length]
    if (!repeatsSpeech(line, previousText)) return line
  }
  return accepted
}

/** No process.env credentials, shared prompt cache, user-controlled URL, or original-text fallback. */
export async function rewritePoint({ profile, secrets, text, previousText = '', iteration = 1, policy, signal, fetchImpl = fetch, timeoutMs = 30000 }) {
  if (!text?.trim()) throw new Error('请先填写对应模式的原始讲解资料')
  const customEnabled = policy ? policy.mode === 'custom' : profile.prompt_mode === 'custom'
  const { system, user } = policy?.kind === 'point' ? {system:policy.content, user:`请根据以下 JSON 中的当前点位资料生成口播稿。\n${JSON.stringify({original_text:text})}`} : buildStationaryPrompt(text, {
    system: policy ? policy.content : profile.custom_prompt, customEnabled,
    stylePrompt: policy ? null : profile.style_requirement, previousText, iteration,
  })
  const stationary = policy?.kind !== 'point'
  const longDefault = stationary && !customEnabled && isLongStationarySource(text)
  const internalSpeech = /定点播报|原地播报|巡游模式|点位模式|本轮播报|下一轮播报|提示词|模型改写|语音合成|我是(?:本直播间的)?(?:AI|人工智能|机器人|真人主播|语音助手|虚拟主播|智能助手)|作为(?:AI|人工智能|机器人|语音助手|虚拟主播)/iu
  const request = { profile, secrets, system, user, signal, fetchImpl, timeoutMs,
    minimumTimeoutMs: longDefault ? Math.max(90000, timeoutMs) : 0,
    validate: value => (!stationary || !internalSpeech.test(value)) && (!longDefault || value.length <= 4000),
    failureMessage: '改写失败，请检查本组模型和凭据后重试；未使用原文替代',
    missingMessage: '请先在「模型与语音 → 讲解服务」配置模型和对应 API 密钥' }
  const result = await completePrompt(request)
  if (!stationary || customEnabled || !previousText.trim() || !repeatsSpeech(result.text, previousText)) return result

  // Retry the provider which returned the duplicate, exactly once. All normal
  // validation, refusal handling and cancellation still apply to its response.
  const retry = await completePrompt({ ...request,
    system: system + '\n上一稿与已播内容太相近。请换一个听得出区别的句式，短词也可以用设问或中性的过渡自然引出。保留原意及限制，不补充任何新事实。',
    profile: { ...profile, provider: result.provider, model: result.provider === profile.provider ? profile.model : profile.fallback_model, fallback_provider: 'none' },
  })
  if (repeatsSpeech(retry.text, previousText)) retry.text = shortFollowUp(text, previousText, retry.text, iteration)
  return retry
}

export async function completePrompt({ profile, secrets, system, user, signal, fetchImpl = fetch, timeoutMs = 30000,
  minimumTimeoutMs = 0, validate = () => true, failureMessage = '模型生成失败，请检查本组模型和凭据后重试',
  missingMessage = '请先保存本功能对应的模型和 API 密钥' }) {
  const attempts = [{ provider: profile.provider, model: profile.model }]
  if (profile.fallback_provider && profile.fallback_provider !== 'none' && profile.fallback_provider !== profile.provider) {
    attempts.push({ provider: profile.fallback_provider, model: profile.fallback_model })
  }
  let configured = false, failureCode = 'PROVIDER_TEMPORARILY_UNAVAILABLE'
  for (const attempt of attempts) {
    signal?.throwIfAborted()
    const settings = attempt.provider === 'deepseek' && profile.deepseek_platform === 'ark' ? ark : PROVIDERS[attempt.provider]
    const apiKey = settings && secrets[settings.key]
    if (!apiKey || !attempt.model) continue
    configured = true
    try {
      const timeout = AbortSignal.timeout(Math.max(minimumTimeoutMs, profile.connection_options?.llmTimeoutMs ?? timeoutMs))
      const response = await fetchImpl(settings.endpoint, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: attempt.model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          max_tokens: profile.connection_options?.llmMaxTokens ?? 4096, temperature: 0.7, ...(attempt.provider === 'qwen' ? { enable_thinking: false, stream: false } : {}) }),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw Object.assign(new Error('模型服务请求失败'), {
          code: response.status === 429 || response.status >= 500 ? 'PROVIDER_TEMPORARILY_UNAVAILABLE' : 'PROVIDER_REQUEST_FAILED' })
      }
      const data = await boundedJson(response)
      signal?.throwIfAborted()
      const choice = data.choices?.[0], result = choice?.message?.content
      if (choice?.message?.refusal || choice?.finish_reason === 'content_filter' || (typeof result === 'string' && result.includes('[[NO_SPEECH]]'))) {
        failureCode = 'PROMPT_RESULT_REJECTED'
        break
      }
      if (typeof result !== 'string' || !result.trim() || choice.finish_reason === 'length' || !validate(result.trim())) {
        throw Object.assign(new Error('改写没有生成完整的可播报内容'), { code: 'PROMPT_RESULT_REJECTED' })
      }
      return { text: result.trim(), provider: attempt.provider }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      const temporary = error.name === 'TimeoutError' || error.code === 'PROVIDER_TEMPORARILY_UNAVAILABLE'
        || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)
      if (!temporary) failureCode = error.code === 'PROMPT_RESULT_REJECTED' ? error.code : 'PROVIDER_REQUEST_FAILED'
    }
  }
  // Include only our classification; provider bodies can contain credentials or customer text.
  throw Object.assign(new Error(configured ? failureMessage : missingMessage), { code: configured ? failureCode : 'PROVIDER_NOT_CONFIGURED' })
}
