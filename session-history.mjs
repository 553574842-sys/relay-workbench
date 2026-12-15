import { acpSources, acpStamp, readAcpLog } from './acp-history.mjs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { redactConnectionText } from './agent-connections.mjs'
import { parseTasks, completionMatches } from './conversation-tasks.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const headSize = 384 * 1024
const windowSize = 4 * 1024 * 1024
const localPath = path => typeof path === 'string' && isAbsolute(path) && !/^(?:\\\\|\/\/)/.test(path) && !path.includes('\0')
const compact = text => text.replace(/\s+/gu, ' ').trim()
const mask = text => redactConnectionText(text)
  .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[已隐藏]')
  .replace(/\b(?:gh[pousr]_|github_pat_)[\w-]{12,}/gi, '[已隐藏]')
  .replace(/data:[^,\s]{1,100};base64,[a-zA-Z0-9+/=]+/g, '[附件]')
const array = value => Array.isArray(value) ? value : []
function parse(text) { try { return JSON.parse(text) } catch { return null } }
function recordId(file) { return basename(file, '.jsonl').match(uuid)?.[0] }
function eventText(row) {
  if (row.type !== 'event_msg') return
  const role = { user_message:'user', agent_message:'assistant' }[row.payload?.type]
  if (!role || typeof row.payload.message !== 'string') return
  return { type:'response_item', timestamp:row.timestamp, payload:{ type:'message', role, phase:row.payload.phase, content:row.payload.message } }
}

// Only these conversational fields can reach the browser. Never stringify a log
// row: tool results, reasoning, attachments and system prompts live beside them.
function decode(row, agent) {
  const codex = agent === 'codex'
  if (codex && row.type === 'event_msg') {
    const event = eventText(row)
    return event && decode(event, agent)
  }
  const m = codex ? row.payload : row.message
  if (!m || row.isMeta || row.isSidechain || row.isApiErrorMessage) return
  if (codex && row.type === 'response_item' && m.type === 'function_call' && m.name === 'update_plan')
    return { plan: parse(m.arguments)?.plan }
  if (codex ? row.type !== 'response_item' || m.type !== 'message' : !['user','assistant'].includes(row.type)) return
  const role = m.role ?? row.type
  if (!['user','assistant'].includes(role)) return
  const blocks = array(m.content)
  const plan = !codex && role === 'assistant' ? blocks.find(b => b?.type === 'tool_use' && b.name === 'TodoWrite')?.input?.todos : undefined
  let text = typeof m.content === 'string' ? m.content : blocks.filter(b =>
    ['text','input_text','output_text'].includes(b?.type) && typeof b.text === 'string').map(b => b.text).join('\n')
  if (/^(?:# AGENTS\.md instructions|<(?:environment_context|system-reminder|turn_aborted|local-command-|command-name|task-notification|permissions instructions|subagent_notification|collaboration_mode|app-context)\b)/i.test(text.trimStart())) return
  const edits = []
  if (role === 'assistant') text = text.replace(/<project-todos>([\s\S]*?)<\/project-todos>/g, (_, raw) => {
    const changes = parse(raw)
    for (const item of array(changes?.add)) edits.push({ text: item?.title ?? item })
    for (const item of array(changes?.complete)) edits.push({ text: item?.title ?? item, done: true })
    return ''
  })
  if (role === 'user' && text.startsWith('User task:\n')) {
    text = text.slice(11).split(/\n\n(?=Execute and test only|Project constraints confirmed|Review mode:|Only make the project changes|This node must independently)/)[0]
  }
  text = mask(text).trim()
  if (!text && !plan && !edits.length) return
  return { role, commentary:m.phase === 'commentary', text: text.length > 24000 ? text.slice(0,24000) + '\n…（长消息已截断）' : text, plan, edits,
    time: typeof row.timestamp === 'string' ? row.timestamp.slice(0,40) : undefined }
}

function taskCollector() {
  const tasks = new Map()
  let plan = []
  let offset
  function set(text, done, from, meta = {}) {
    if (typeof text !== 'string') return
    const title = compact(mask(text)).replace(/^[-*]\s+/, '')
    if (/已隐藏|(?:password|api[_-]?key|密钥|密码)\s*[=:：]/i.test(title)) return
    const key = title.normalize('NFKC').toLowerCase().replace(/[。.!！?？\s]+$/u, '')
    if (!key || title.length > 240 || /^(无|没有|暂无|无待办|none|null)$/i.test(key)) return
    tasks.delete(key)
    if (done && from === '结果表') {
      for (const [k,old] of tasks) if (old.review && completionMatches(old.title,title)) tasks.delete(k)
    }
    tasks.set(key, { id: hash(key), title, from, done, offset, ...meta })
    if (tasks.size > 5000) tasks.delete(tasks.keys().next().value)
  }
  function accept(row, at = row.offset) {
    offset = at
    if (Array.isArray(row.plan)) {
      for (const item of plan) set(item?.content ?? item?.step, true, '任务计划')
      plan = row.plan
      for (const item of plan) if (['pending','in_progress','completed'].includes(item?.status))
        set(item.content ?? item.step, item.status === 'completed', '任务计划')
    }
    parseTasks(row,set)
    for (const item of array(row.edits)) set(item.text, item.done, '会话待办')
  }
  function result() {
    return [...tasks.values()].filter(t => !t.done).slice(-200).map(({ done, ...task }) => task)
  }
  return { accept, result }
}

export function sessionTodos(rows) {
  const tasks = taskCollector()
  for (const row of rows) tasks.accept(row)
  return tasks.result()
}

async function files(root, depth, agent, out, warnings) {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) }
  catch (error) { if (error.code !== 'ENOENT') warnings.add('部分会话目录无法读取'); return }
  for (const entry of entries) {
    const file = join(root, entry.name)
    if (entry.isDirectory() && depth > 0 && (agent === 'codex' ? /^\d{2,4}$/.test(entry.name) : depth === 1 || entry.name === 'projects' || depth === 3 && /^[a-f0-9]{24}$/.test(entry.name)))
      await files(file, depth - 1, agent, out, warnings)
    if (entry.isFile() && entry.name.endsWith('.jsonl') && uuid.test(basename(file, '.jsonl')) && (!depth || agent === 'codex'))
      out.push({ file, agent })
  }
}

async function readBytes(handle, start, length) {
  const buf = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return buf.subarray(0, offset)
}

async function inspect({ agent, file }) {
  const canonical = await realpath(file)
  const fd = await open(file, 'r')
  try {
    const info = await fd.stat()
    if (!info.isFile() || !info.size) return
    const head = await readBytes(fd, 0, Math.min(info.size, headSize))
    const sid = recordId(file)
    let meta, title
    for (const line of head.toString('utf8').split('\n')) {
      const row = parse(line)
      if (!row) continue
      if (agent === 'codex' && row.type === 'session_meta') meta = row.payload
      if (agent === 'claude' && !meta && row.sessionId === sid && row.cwd && !row.isSidechain) meta = { id: sid, cwd: row.cwd }
      if (!meta) continue
      const message = decode(row, agent)
      if (message?.role === 'user' && message.text) { title = compact(message.text).slice(0,110); break }
    }
    // A Claude fork can begin with many MB of the parent conversation.
    // Identify the working directory from the child's own rows, never the parent.
    if (!meta && agent === 'claude' && info.size > headSize) {
      const tail = await readBytes(fd, info.size - headSize, headSize)
      for (const line of tail.toString('utf8').split('\n').reverse()) {
        const row = parse(line)
        if (row?.sessionId !== sid || !row.cwd || row.isSidechain) continue
        meta = { id: sid, cwd: row.cwd }
        const message = decode(row, agent)
        if (message?.role === 'user' && message.text) { title = compact(message.text).slice(0,110); break }
      }
    }
    if (!meta || meta.id !== sid || meta.source?.subagent || !localPath(meta.cwd)) return
    const cwd = resolve(meta.cwd)
    // Use the recorded working directory, even for a nested package or Git worktree.
    // Guessing a parent repo here would mix distinct workbench projects.
    const actual = await realpath(cwd).catch(() => null)
    const available = actual && await stat(actual).then(s => s.isDirectory(), () => false)
    const id = hash(canonical + '\0' + sid)
    const version = hash([id, cwd, actual, info.size, info.mtimeMs, info.ino].join('\0'))
    const item = { id, version, agent, cwd: available ? actual : cwd, available: !!available, updated: info.mtimeMs,
      title: title || basename(cwd) + ' · ' + sid.slice(0,8), shortId: sid.slice(0,8) }
    return { item, agent, file, canonical, sid, recordedCwd:cwd, size: info.size, ino: info.ino }
  } finally { await fd.close() }
}

async function inspectAcp(source,stamp=undefined) {
  const {agent,sid,file}=source
  stamp??=await acpStamp(source)
  const canonical=await realpath(file)
  const log=await readAcpLog(source,stamp)
  if(!log||!localPath(log.cwd))return
  const rows=[]
  for(const {offset,role,text,time} of log.rows){
    const msg=decode({type:role,timestamp:time,message:{role,content:text}},agent)
    if(msg)rows.push({...msg,offset})
  }
  const user=rows.find(row=>row.role==='user'&&row.text)
  if(!user)return
  const cwd=resolve(log.cwd)
  const actual=await realpath(cwd).catch(()=>null)
  const available=!!actual&&await stat(actual).then(s=>s.isDirectory(),()=>false)
  const id=hash(canonical+'\0'+sid)
  const version=hash(JSON.stringify([id,stamp.key,cwd,actual,rows]))
  const item={id,version,agent,cwd:available?actual:cwd,available,updated:stamp.updated,
    shortId:sid.slice(0,8),title:compact(user.text).slice(0,110),restore:'messages'}
  const latest=rows.findLast(row=>row.role==='user'&&row.text)
  return {item,agent,sid,file,canonical,stamp:stamp.key,size:rows.at(-1).offset+1,rows,
    activity:{title:compact(latest.text).slice(0,120),state:log.state,updatedAt:log.updatedAt}}
}

async function readWindow(entry, end) {
  if(entry.rows)return {rows:entry.rows.filter(r=>r.offset<end),next:0}
  const start = Math.max(0, end - windowSize)
  const fd = await open(entry.file, 'r')
  try {
    const info = await fd.stat()
    if (info.ino !== entry.ino || info.size !== entry.size || info.mtimeMs !== entry.item.updated) throw Error('会话有更新，请重新打开。')
    const data = await readBytes(fd, Math.max(0, start - 1), end - Math.max(0, start - 1))
    const base = end - data.length
    const boundary = start ? data.indexOf(10) + 1 : 0
    const next = start ? (boundary && base + boundary < end ? base + boundary : start) : 0
    const rows = []
    if (!start || boundary) {
      for (let at = boundary; at < data.length;) {
        const newline = data.indexOf(10, at)
        const row = parse(data.toString('utf8', at, newline < 0 ? data.length : newline))
        if (row && (entry.item.agent === 'codex' || row.sessionId === entry.sid)) {
          const message = decode(row, entry.item.agent)
          const last = rows.at(-1)
          const event = row.type === 'event_msg'
          if (message && !(message.text && message.text === last?.text && message.role === last.role && event !== last.event))
            rows.push({ ...message, event, offset: base + at })
        }
        if (newline < 0) break
        at = newline + 1
      }
    }
    return { rows, next }
  } finally { await fd.close() }
}

// Scan only on request. Keep one fixed-size window plus the task state, not the
// whole conversation. In particular a very large attachment cannot grow carry.
async function scanMessages(entry, accept, cancelled = () => false) {
  if(entry.rows){
    for(const row of entry.rows){
      if(cancelled())throw Error('已取消整理。')
      accept(row,row.offset)
    }
    return false
  }
  const fd = await open(entry.file, 'r')
  let carry = Buffer.alloc(0), skip = false, oversized = false
  let last
  try {
    for (let start = 0; start < entry.size; start += windowSize) {
      if (cancelled()) throw Error('已取消整理。')
      const chunk = await readBytes(fd, start, Math.min(windowSize, entry.size - start))
      if (!chunk.length) throw Error('会话已更新，请刷新后再次提取。')
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk
      let at = 0
      for (; at < data.length;) {
        let end = data.indexOf(10, at)
        if (end < 0 && start + chunk.length < entry.size) break
        if (end < 0) end = data.length
        if (!skip) {
          const row = parse(data.toString('utf8', at, end))
          if (row && (entry.agent === 'codex' || row.sessionId === entry.sid)) {
            const message = decode(row, entry.agent)
            const event = row.type === 'event_msg'
            if (message && !(message.text && message.text === last?.text && message.role === last.role && event !== last.event)) {
              accept(message, start - carry.length + at)
              last = { role:message.role, text:message.text, event }
            }
          }
        }
        skip = false
        at = end + 1
      }
      if (data.length - at >= windowSize) skip = oversized = true
      carry = skip ? Buffer.alloc(0) : data.subarray(at)
    }
    const info = await fd.stat()
    if (info.ino !== entry.ino || info.size !== entry.size || info.mtimeMs !== entry.item.updated) throw Error('会话已更新，请刷新后再次提取。')
    return oversized
  } finally { await fd.close() }
}

function excerpt(messages) {
  const recent = []
  let remaining = 10000
  for (const { role, text } of messages.slice(-12).reverse()) {
    if (remaining < 50) break
    const amount = Math.min(3000, remaining)
    recent.unshift({ role, text: text.length > amount ? text.slice(0, amount) + '…' : text })
    remaining -= recent[0].text.length
  }
  return recent
}

export function createSessionHistory({ dataDir, native = {}, codex = process.env.CODEX_HOME || join(homedir(), '.codex'),
  claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }) {
  let index = new Map(), scanning, pendingScan
  const extracted = new Map()
  const activityCache=new Map()
  async function nativeEntry(source,stamp) {
    const canonical=await realpath(source.file)
    const key=hash(canonical+'\0'+source.sid)
    const cached=activityCache.get(key)||index.get(key)
    if(cached?.stamp===stamp.key&&cached.item.available&&
       await realpath(cached.item.cwd).catch(()=>null)===cached.item.cwd)return cached
    const entry=await inspectAcp(source,stamp)
    if(!entry)return
    const {rows,...summary}=entry
    activityCache.set(key,summary)
    if(activityCache.size>300)activityCache.delete(activityCache.keys().next().value)
    return summary
  }
  async function scan() {
    const warnings = new Set(), entries = new Map()
    const sources = await acpSources(native,warnings)
    await files(join(codex, 'sessions'), 3, 'codex', sources, warnings)
    await files(join(codex, 'archived_sessions'), 0, 'codex', sources, warnings)
    await files(join(claude, 'projects'), 1, 'claude', sources, warnings)
    await files(join(dataDir, 'claude-routes'), 3, 'claude', sources, warnings)
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (sources.length) {
        const source = sources.pop()
        try {
          if(source.sid){
            const entry=await nativeEntry(source,await acpStamp(source))
            if(entry)entries.set(entry.item.id,entry)
            continue
          }
          const cached = index.get(hash(await realpath(source.file) + '\0' + recordId(source.file)))
          const info = await stat(source.file)
          const entry = cached && info.mtimeMs === cached.item.updated && info.size === cached.size && info.ino === cached.ino &&
            cached.item.available && await realpath(cached.item.cwd).catch(() => '') === cached.item.cwd ? cached : await inspect(source)
          if (entry) entries.set(entry.item.id, entry)
        } catch { warnings.add('已跳过不可读的记录') }
      }
    }))
    index = entries
    for (const [id, entry] of extracted) if (entries.get(id)?.item.version !== entry.version) extracted.delete(id)
    return { items: [...entries.values()].map(e => e.item).sort((a,b) => b.updated - a.updated), warnings: [...warnings] }
  }
  async function list() { return scanning ??= scan().finally(() => { scanning = null }) }
  async function checked({ id, version }) {
    const known = index.get(id)
    if (!known || (await lstat(known.file).catch(() => null))?.isFile() !== true || await realpath(known.file) !== known.canonical)
      throw Error('原会话已移动或不可用，请刷新列表。')
    const entry = known.stamp ? await inspectAcp(known) : await inspect(known)
    if (!entry || version !== entry.item.version || id !== entry.item.id) throw Error('会话或目录有更新，请刷新列表后重新选择。')
    return entry
  }
  // A link authorizes a bounded excerpt for extraction, never a change of working
  // directory for the underlying conversation. Later appends stay out of scope.
  async function outline(ref, cancelled) {
    const entry = await checked(ref)
    const points = []
    const oversized = await scanMessages(entry,(row, offset) => {
      if (!row.text) return
      if (points.length >= 10000) throw Error('消息过多，暂不支持整条会话关联。')
      points.push({ offset, role:row.role, text:compact(row.text).slice(0,76), time:row.time })
    },cancelled)
    return { points, oversized }
  }
  async function extractRange(ref, range, collector, cancelled) {
    const entry = await checked(ref)
    if (!entry.item.available || range.source !== entry.item.cwd ||
      !Number.isSafeInteger(range.first) || !Number.isSafeInteger(range.last) ||
      range.first < 0 || range.last < range.first) throw Error('请核对关联的目录和起止消息。')
    const tasks = taskCollector()
    const digest = createHash('sha256').update(JSON.stringify([entry.item.id,range.source,range.project,range.first,range.last]))
    let first, last, count = 0
    const oversized = await scanMessages(entry,(row,offset) => {
      if (offset < range.first || offset > range.last) return
      if (row.text) { first ??= offset; last = offset; count++ }
      digest.update(JSON.stringify([offset,row]))
      tasks.accept(row,offset)
      collector?.accept(row,{session:entry.item.id,shortId:entry.item.shortId,agent:entry.agent,time:row.time,offset})
    },cancelled)
    if (first !== range.first || last !== range.last) throw Error('无法定位起止消息，请重新选择关联范围。')
    const signature = digest.digest('hex')
    if (range.signature && range.signature !== signature) throw Error('已关联的原文有变更，请核对并重新关联。')
    return { signature, count, todos:tasks.result(), oversized }
  }
  async function learn(ref, cwd, collector, cancelled) {
    const entry = await checked(ref)
    const { item } = entry
    if (!item.available || item.cwd !== cwd) throw Error('只能整理当前项目的会话。')
    return scanMessages(entry, (row, offset) => collector.accept(row, {
      session:item.id, shortId:item.shortId, agent:item.agent, time:row.time, offset,
    }), cancelled)
  }
  async function read({ id, version, before, allTodos = false, fromOffset }) {
    const entry = await checked({ id,version })
    if (allTodos && extracted.get(id)?.version !== version) {
      if (pendingScan) throw Error('正在提取另一条会话的待办，请稍后再试。')
      const tasks = taskCollector()
      pendingScan = scanMessages(entry,tasks.accept)
      try {
        const oversized = await pendingScan
        extracted.set(id, { version, todos:tasks.result(), oversized })
        if (extracted.size > 6) extracted.delete(extracted.keys().next().value)
      } finally { pendingScan = null }
    }
    const end = before ?? entry.size
    if (!Number.isSafeInteger(end) || end <= 0 || end > entry.size) throw Error('无效的会话分页。')
    let { rows, next } = await readWindow(entry, end)
    const full = extracted.get(id)?.version === version ? extracted.get(id) : undefined
    const todos = before == null ? full?.todos ?? sessionTodos(rows) : []
    // Tool-only pages can span many MB. Bound the work per click, but skip them
    // without moving the recent task window or exposing tool output.
    for (let i = 0; i < 15 && next && !rows.some(row => row.text); i++) {
      const previous = await readWindow(entry, next)
      rows = previous.rows
      next = previous.next
    }
    const messages = []
    let length = 0
    for (const row of rows.reverse()) {
      if (!row.text) continue
      if (messages.length >= 60 || length + row.text.length > 120000) { next = messages[0].offset; break }
      messages.unshift({ role: row.role, text: row.text, time: row.time, offset: row.offset })
      length += row.text.length
    }
    const page = { messages, todos, next, partial: !entry.rows && entry.size > windowSize && !full, oversized: full?.oversized, excerpt: excerpt(messages) }
    let restore
    if(entry.rows&&fromOffset!=null){
      const at=entry.rows.findIndex(row=>row.offset===fromOffset)
      if(at<0)throw Error('请从历史会话选择起始消息。')
      const visible=entry.rows.slice(at).filter(r=>r.text)
      if(visible.length>1000||visible.reduce((n,row)=>n+row.text.length,0)>1024*1024)
        throw Error('已加载的历史过长，请重新打开会话，缩小选择范围。')
      restore=visible.map(({role,text})=>({role,text}))
    }
    return { page, restore, item: entry.item, fork: entry.rows ? undefined : { path: entry.canonical, id: entry.sid } }
  }
  async function nativeActivity(cwd, managed, since=Date.now()-30*60*1000) {
    if(cwd!=null){
      if(!localPath(cwd))return []
      cwd=await realpath(cwd).catch(()=>null)
      if(!cwd)return []
    }
    const records=[]
    for(const source of await acpSources(native,new Set())){
      if(managed.has(source.sid))continue
      try{
        const stamp=await acpStamp(source)
        if(stamp.updated<since)continue
        const entry=await nativeEntry(source,stamp)
        if(!entry?.item.available||cwd&&cwd!==entry.item.cwd||entry.activity.updatedAt<since)continue
        const {item,activity}=entry
        const state=activity.state==='running'&&Date.now()-activity.updatedAt>5*60*1000?'unknown':activity.state
        records.push({id:hash(item.agent+'\0'+entry.sid),history:item.id,agent:item.agent,cwd:item.cwd,
          project:item.cwd,name:basename(item.cwd),...activity,state})
      }catch{ /* The next poll rechecks logs being appended. */ }
    }
    return records
  }
  // This view only reads recent log tails in one explicitly selected project.
  async function activity(cwd, managed = new Set(), since = Date.now() - 30 * 60 * 1000) {
    if(!localPath(cwd))return []
    cwd=await realpath(cwd).catch(()=>null)
    if(!cwd)return []
    const sources = [], warnings = new Set(), recent = []
    await Promise.all([
      files(join(codex,'sessions'),3,'codex',sources,warnings),
      files(join(claude,'projects'),1,'claude',sources,warnings),
      files(join(dataDir,'claude-routes'),3,'claude',sources,warnings),
    ])
    await Promise.all(Array.from({ length:4 }, async () => {
      while (sources.length) {
        const source = sources.pop()
        if (managed.has(recordId(source.file))) continue
        try {
          const info = await lstat(source.file)
          if (info.isFile() && info.mtimeMs >= since) recent.push({ ...source,updated:info.mtimeMs })
        } catch {}
      }
    }))
    const records = []
    for (const source of recent.sort((a,b)=>b.updated-a.updated).slice(0,80)) {
      const entry = await inspect(source).catch(()=>null)
      if (!entry || entry.item.cwd !== cwd || !entry.item.available) continue
      const { item } = entry
      let file
      try {
        if ((await lstat(entry.file)).isSymbolicLink() || await realpath(entry.file) !== entry.canonical) continue
        file = await open(entry.file, 'r')
        const info = await file.stat()
        if (info.ino !== entry.ino || info.size < entry.size) continue
        const offset = Math.max(0, entry.size - headSize)
        const lines = (await readBytes(file,offset,entry.size-offset)).toString('utf8').split('\n')
        if (offset) lines.shift()
        let state, title, updatedAt
        for (const raw of lines) {
          const row = parse(raw)
          if (!row || row.isSidechain || row.isMeta) continue
          const claude = item.agent === 'claude'
          if (claude && (row.sessionId !== entry.sid || (row.cwd && resolve(row.cwd) !== cwd && resolve(row.cwd)!==entry.recordedCwd))) continue
          const kind = !claude && row.type === 'event_msg' && row.payload?.type
          const message = decode(row,item.agent)
          const time = Date.parse(row.timestamp)
          if (!Number.isFinite(time) || time < since || time > Date.now() + 30000) continue
          if (kind === 'task_started') { state = 'running'; updatedAt = time; title = '' }
          if (message?.role === 'user' && message.text) {
            title = compact(mask(message.text.split('\n',1)[0])).slice(0,120)
            if (claude || !state) { state = 'running'; updatedAt = time }
          }
          if (['task_complete','turn_aborted','task_aborted'].includes(kind) ||
              (claude && row.type === 'assistant' && (row.isApiErrorMessage ||
                ['end_turn','stop_sequence','max_tokens','refusal'].includes(row.message?.stop_reason)))) {
            state = 'stopped'; updatedAt = time
          }
        }
        if (state) records.push({ id:hash(item.agent+'\0'+entry.sid), history:item.id, agent:item.agent,
          cwd, project:cwd, name:basename(cwd), title:title || '', state, updatedAt })
      } catch { /* an active writer may replace its log between scans */ }
      finally { await file?.close() }
    }
    return records
  }
  return { list, read, learn, outline, extractRange, activity, nativeActivity }
}
