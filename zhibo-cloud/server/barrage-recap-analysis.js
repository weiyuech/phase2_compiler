import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const MODEL_DIR = new URL('../models/bge-small-zh-v1.5/', import.meta.url)
const BATCH_SIZE = 8
const PASSAGE_LENGTH = 160
const MAX_TOKENS = 512
export const BARRAGE_RELEVANCE_THRESHOLD = 0.62

let model
let previousBatch = Promise.resolve()

async function loadModel() {
  const [{ default: ort }, { Tokenizer }, vocabulary, config] = await Promise.all([
    import('onnxruntime-node'),
    import('@huggingface/tokenizers'),
    readFile(new URL('tokenizer.json', MODEL_DIR), 'utf8'),
    readFile(new URL('tokenizer_config.json', MODEL_DIR), 'utf8'),
  ])
  const tokenizer = new Tokenizer(JSON.parse(vocabulary), JSON.parse(config))
  const session = await ort.InferenceSession.create(fileURLToPath(new URL('model_int8.onnx', MODEL_DIR)), {
    executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1,
  })
  return { ort, tokenizer, session }
}

async function embedLocalBatch(texts) {
  model ??= loadModel().catch(error => { model = undefined; throw error })
  const { ort, tokenizer, session } = await model
  const sequences = texts.map(text => {
    const { ids } = tokenizer.encode(text, { add_special_tokens: true })
    // Preserve the tokenizer's terminal [SEP] when truncating a long comment.
    return ids.length <= MAX_TOKENS ? ids : [...ids.slice(0, MAX_TOKENS - 1), ids.at(-1)]
  })
  const width = Math.max(...sequences.map(ids => ids.length))
  const shape = [texts.length, width]
  const ids = new BigInt64Array(texts.length * width)
  const mask = new BigInt64Array(ids.length)
  sequences.forEach((tokens, row) => {
    const offset = row * width
    for (let col = 0; col < tokens.length; col++) ids[offset + col] = BigInt(tokens[col])
    mask.fill(1n, offset, offset + tokens.length)
  })
  const inputs = {
    input_ids: new ort.Tensor('int64', ids, shape),
    attention_mask: new ort.Tensor('int64', mask, shape),
    token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), shape),
  }
  const { last_hidden_state: hidden } = await session.run(inputs, ['last_hidden_state'])
  const dim = hidden.dims[2]
  // BGE represents each passage with the final hidden state of its [CLS] token.
  return sequences.map((_, row) => hidden.data.slice(row * width * dim, row * width * dim + dim))
}

function embedLocally(texts, { signal }) {
  // Each room submits one batch at a time. Interleaving rooms between batches
  // bounds native tensor allocations across simultaneous recaps and live queues.
  const currentBatch = previousBatch.then(() => {
    signal?.throwIfAborted()
    return embedLocalBatch(texts)
  })
  previousBatch = currentBatch.then(() => undefined, () => undefined)
  return currentBatch
}

function knowledgePassages(knowledge) {
  const paragraphs = knowledge.split(/\n+/u).map(line => line.trim()).filter(Boolean)
  // Preserve individual FAQ lines. Group extremely fragmented TXT/DOCX input
  // before windowing so a valid 50,000-character upload has bounded inference cost.
  const blocks = paragraphs.length > 320 ? [paragraphs.join(' ')] : paragraphs
  const passages = new Set()
  for (const block of blocks) {
    for (let start = 0; start < block.length; start += PASSAGE_LENGTH - 32) {
      passages.add(block.slice(start, start + PASSAGE_LENGTH))
      if (start + PASSAGE_LENGTH >= block.length) break
    }
  }
  return [...passages]
}

async function normalizedBatch(texts, embed, signal) {
  signal?.throwIfAborted()
  const vectors = await embed(texts, { signal })
  signal?.throwIfAborted()
  if (vectors.length !== texts.length) throw Error('Invalid embedding batch size')
  return vectors.map(vector => {
    let squaredLength = 0
    for (const value of vector) squaredLength += value * value
    if (!Number.isFinite(squaredLength) || squaredLength <= 0) throw Error('Invalid embedding vector')
    const length = Math.sqrt(squaredLength)
    return Float32Array.from(vector, value => value / length)
  })
}

async function embedKnowledge(knowledge, embed, signal) {
  const passages = knowledgePassages(knowledge)
  const vectors = []
  for (let i = 0; i < passages.length; i += BATCH_SIZE) {
    vectors.push(...await normalizedBatch(passages.slice(i, i + BATCH_SIZE), embed, signal))
  }
  return vectors
}

// A caller may supply a Map owned by a single room session. Keep only its
// current document and share the pending computation for concurrent batches.
function documentVectors(knowledge, embed, cache, signal) {
  if (!cache) return embedKnowledge(knowledge, embed, signal)
  const existing = cache.get(knowledge)
  if (existing && !existing.signal?.aborted) return existing.pending
  cache.clear()
  const entry = { signal }
  entry.pending = embedKnowledge(knowledge, embed, signal).then(vectors => {
    entry.signal = undefined
    return vectors
  }).catch(error => {
    if (cache.get(knowledge) === entry) cache.delete(knowledge)
    throw error
  })
  cache.set(knowledge, entry)
  return entry.pending
}

function closestScore(query, passages) {
  let closest = -Infinity
  for (const passage of passages) {
    if (query.length !== passage.length) throw Error('Inconsistent embedding dimensions')
    let score = 0
    for (let i = 0; i < query.length; i++) score += query[i] * passage[i]
    closest = Math.max(closest, score)
  }
  return closest
}

function isSubstantive(text) {
  const plain = text.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '')
  return plain.length > 0 && !/^(来了|来啦|打卡|签到|你好|大家好|主播好|谢谢|哈哈+|呵呵+|[0-9]+)$/u.test(plain)
}

function groupCandidates(texts, onExcluded, exactDuplicates = false) {
  const unique = new Map()
  let total = 0
  texts.forEach((value, index) => {
    const text = value.trim()
    if (!text) { onExcluded?.(index, 'noise'); return }
    total++
    const normalized = text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
    const key = exactDuplicates ? text : normalized.replace(/[?!.。！？]+$/u, '') || normalized
    const existing = unique.get(key)
    if (existing) {
      existing.count++
      onExcluded?.(index, 'duplicate-text')
    } else unique.set(key, { text, index, count: 1 })
  })
  return { total, candidates: [...unique.values()] }
}

async function rankByKnowledge(candidates, document, { embed = embedLocally, cache, signal } = {}) {
  const passages = await documentVectors(document, embed, cache, signal)
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE)
    const queries = await normalizedBatch(batch.map(row => row.text), embed, signal)
    batch.forEach((row, j) => { row.score = closestScore(queries[j], passages) })
  }
  candidates.sort((a, b) => b.score - a.score || a.index - b.index)
}

export async function rankBarrageCandidates(texts, knowledge, limit, options = {}) {
  options.signal?.throwIfAborted()
  if (!(limit > 0)) return []
  const { candidates } = groupCandidates(texts, options.onExcluded, options.exactDuplicates)
  const eligible = candidates.filter(row => {
    if (isSubstantive(row.text)) return true
    options.onExcluded?.(row.index, 'noise')
    return false
  })
  const document = knowledge?.trim()
  // A document only breaks competition for reply slots. Without one, use arrival order.
  if (eligible.length > limit && document) await rankByKnowledge(eligible, document, options)
  return eligible.slice(0, limit).map(row => row.index)
}

export async function analyzeBarrageRecap(texts, knowledge, options = {}) {
  options.signal?.throwIfAborted()
  const { total, candidates } = groupCandidates(texts)
  const document = knowledge?.trim()
  const hasKnowledge = Boolean(document)
  const report = { total, related: 0, unrelated: 0, suggestions: [], hasKnowledge }
  if (!hasKnowledge) return report
  const meaningful = candidates.filter(row => isSubstantive(row.text))
  if (meaningful.length) await rankByKnowledge(meaningful, document, options)
  report.unrelated = total - meaningful.reduce((sum, row) => sum + row.count, 0)
  for (const row of meaningful) {
    if (row.score >= BARRAGE_RELEVANCE_THRESHOLD) report.related += row.count
    else {
      report.unrelated += row.count
      if (report.suggestions.length < 9) report.suggestions.push(row.text)
    }
  }
  return report
}
