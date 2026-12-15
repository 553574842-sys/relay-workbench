import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const model = 'bge-m3:latest'
const dimensions = 1024
const digest = text => createHash('sha256').update(text).digest('hex')

// Use an existing local install only. No pull, public listener, cloud fallback or
// change to the user's running Ollama instance. Stop our own child after idle.
function localEncoder() {
  const root = process.env.OLLAMA_MODELS || join(homedir(), '.ollama', 'models')
  const exe = [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.ProgramFiles].filter(Boolean).map(dir => join(dir, 'Ollama', 'ollama.exe'))
    .find(file => isAbsolute(file) && existsSync(file))
  if (!exe || !isAbsolute(root) || !existsSync(join(root, 'manifests', 'registry.ollama.ai', 'library', 'bge-m3', 'latest'))) return
  let child, url, timer, closed = false
  function stop() {
    clearTimeout(timer)
    child?.kill()
    child = url = undefined
  }
  async function open(signal) {
    const socket = createServer().listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const host = '127.0.0.1:' + socket.address().port
    await new Promise(resolve => socket.close(resolve))
    signal.throwIfAborted()
    if (closed) throw Error('Embedding service closed')
    const worker = child = spawn(exe, ['serve'], {
      windowsHide: true, stdio: 'ignore', cwd: homedir(),
      env: { ...process.env, OLLAMA_HOST: host, OLLAMA_MODELS: root, OLLAMA_NO_CLOUD: '1',
        OLLAMA_NOPRUNE: '1', OLLAMA_LLM_LIBRARY: 'cpu', CUDA_VISIBLE_DEVICES: '-1', GGML_VK_VISIBLE_DEVICES: '-1' },
    })
    const lost = () => { if (worker === child) child = url = undefined }
    worker.once('error', lost)
    worker.once('exit', lost)
    const base = 'http://' + host + '/api/'
    for (let i = 0; i < 30 && worker === child; i++) {
      const response = await fetch(base + 'tags', { redirect: 'error', signal }).catch(() => null)
      if (response?.ok) {
        const { models } = await response.json()
        if (worker !== child || !models.some(entry => entry.name === model && entry.details?.family === 'bert')) break
        url = base
        return
      }
      await delay(100, undefined, { signal })
    }
    throw Error('Local BGE-M3 unavailable')
  }
  async function embed(input, signal) {
    clearTimeout(timer)
    try {
      if (!url) await open(signal)
      const response = await fetch(url + 'embed', { method: 'POST', signal, redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input, truncate: false, keep_alive: '2m', options: { num_thread: 4, num_gpu: 0 } }) })
      if (!response.ok) throw Error('Local embedding failed')
      return (await response.json()).embeddings
    } catch (error) {
      stop()
      throw error
    } finally {
      if (!closed) timer = setTimeout(stop, 120000).unref()
    }
  }
  process.once('exit', stop)
  return { embed, close() { closed = true; process.off('exit', stop); stop() } }
}

function unit(values) {
  if (!Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite)) throw Error('Invalid embedding')
  const length = Math.hypot(...values)
  if (!Number.isFinite(length) || !length) throw Error('Empty embedding')
  return Float32Array.from(values, x => x / length)
}

function cosine(a, b) {
  let score = 0
  for (let i = 0; i < a.length; i++) score += a[i] * b[i]
  return score
}

// Keep answer-format instructions out of the search question. Compare the topic
// separately so a shared number or a generic action cannot dominate the match.
export const question = query => query.trim().split(/(?<=[?？])|\r?\n/u, 1)[0].slice(0, 600)

// Similar retention policies often differ only in the object they cover.
// A shared action ("archive", "export") is insufficient when objects conflict.
const categories = [
  /文本|文字|文稿|稿件|草稿|文章|文案|draft|text\b/i,
  /图像|图片|相片|截图|照片|image|photo|screenshot/i,
  /音频|录音|audio/i, /录像|视频|video/i, /发票|账单|收据|invoice/i,
  /数据库|数据表|database/i, /登录记录|日志|事件记录|audit log/i,
]
export function compatible(query, text) {
  const relevant = categories.filter(pattern => pattern.test(query))
  return !relevant.length || relevant.some(pattern => pattern.test(text)) ||
    !categories.some(pattern => pattern.test(text))
}

function fragments(text) {
  const parts = []
  for (let start = 0; start < text.length; start += 500) {
    parts.push(text.slice(start, start + 600))
    if (start + 600 >= text.length) break
  }
  const topic = text.split(/的(?:\S{0,6})(?:规则|期限|上限|周期|要求)|会在|保存|保留|只允许|必须|不得|设为|有效期|[：:，,。]/u, 1)[0].trim()
  return { parts, topic: topic.length >= 3 && topic.length <= 32 && topic !== text ? topic : null }
}

export function createSemanticMemory(encoder = localEncoder()) {
  if (!encoder) return
  const vectors = new Map()
  const choices = new Map()
  let queue = Promise.resolve(), cooldown = 0
  function remember(cache, key, value, limit) {
    cache.set(key, value)
    if (cache.size > limit) cache.delete(cache.keys().next().value)
  }
  const keyFor = (project, revision, query) => project + ':' + revision + ':' + digest(question(query))

  async function rank(project, key, query, rows, signal) {
    if (choices.has(key) || Date.now() < cooldown) return
    signal.throwIfAborted()
    // Normalize only the embedding input, never the stored question, evidence or answer.
    const q = question(query).replace(/(?:尚?未提交|暂存中?|尚?未发布)的?(?:稿件|文稿|文章)/gu,'草稿')
    const duration = /多久|多长时间|几(?:天|小时|周|个月)|多少(?:天|小时|分钟|秒)|how long/i.test(q)
    const candidates = rows.filter(row => compatible(q, row.text) &&
      (!duration || /[天秒周月年]|小时|分钟|工作日|永久|days?|weeks?|hours?|minutes?|seconds?/i.test(row.text)))
      .map(row => ({ id: row.id, ...fragments(row.text) }))
    if (!candidates.length) return
    const texts = new Set([q])
    for (const { parts, topic } of candidates) {
      for (const part of parts) texts.add(part)
      if (topic) texts.add(topic)
    }
    const keys = new Map([...texts].map(text => [text, project + ':' + digest(text)]))
    const local = new Map([...keys].map(([text, id]) => [text, vectors.get(id)]))
    const missing = [...texts].filter(text => !local.get(text))
    while (missing.length) {
      const batch = missing.splice(0, 16)
      const values = await encoder.embed(batch, signal)
      if (values?.length !== batch.length) throw Error('Incomplete embedding batch')
      values.map(unit).forEach((v, i) => {
        local.set(batch[i], v)
        remember(vectors, keys.get(batch[i]), v, 512)
      })
    }
    const similarity = text => cosine(local.get(q), local.get(text))
    const ranked = candidates.map(({ id, parts, topic }) => {
      const score = Math.max(...parts.map(similarity))
      return { id, score: topic ? 0.4 * score + 0.6 * similarity(topic) : score }
    }).sort((a, b) => b.score - a.score)
    const best = ranked[0]
    // At most one additional candidate. Abstain on weak or ambiguous evidence.
    const accepted = best.score >= 0.64 && (!ranked[1] || best.score - ranked[1].score >= 0.012)
    remember(choices, key, accepted ? best.id : null, 128)
  }
  async function prepare(project, revision, query, rows) {
    const key = keyFor(project, revision, query)
    if (choices.has(key) || Date.now() < cooldown || !rows.length) return
    const signal = AbortSignal.timeout(12000)
    queue = queue.then(() => rank(project, key, query, rows, signal)).catch(error => {
      cooldown = Date.now() + 30000
      console.warn('Local semantic recall unavailable. Using keyword search.', error.name)
    })
    await queue
  }
  return { prepare, match: (project, revision, query) => choices.get(keyFor(project, revision, query)),
    close() { encoder.close?.(); choices.clear(); vectors.clear() } }
}
