import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const size = text => Buffer.byteLength(text, 'utf8')
const validCapacity = n => Number.isSafeInteger(n) && n >= 4096 && n <= 10000000

// Read local configuration hints only. A config hint never changes the actual launcher/model.
function codexHints(home, cwd, explicit) {
  let model = explicit, capacity
  for (const file of [join(home,'config.toml'), ...(cwd ? [join(cwd,'.codex','config.toml')] : [])]) {
    try {
      const root = readFileSync(file,'utf8').split(/^\s*\[/m,1)[0]
      model = explicit || /^\s*model\s*=\s*['"]([\w.:-]{1,100})['"]/m.exec(root)?.[1] || model
      const n = Number(/^\s*model_context_window\s*=\s*(\d+)\s*(?:#.*)?$/m.exec(root)?.[1])
      if (validCapacity(n)) capacity = n
    } catch {}
  }
  if (capacity) return {model, capacity, source:'本地配置'}
  if (model) try {
    const item = JSON.parse(readFileSync(join(home,'models_cache.json'),'utf8')).models.find(x=>x.slug===model)
    if (validCapacity(item?.context_window)) return {model,capacity:item.context_window,source:'本机模型缓存'}
  } catch {}
  return {model}
}

export function createContextBudgets(db, home=process.env.CODEX_HOME || join(homedir(),'.codex')) {
  db.exec('CREATE TABLE IF NOT EXISTS context_limits (profile TEXT PRIMARY KEY,capacity INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS run_context_usage (run INTEGER PRIMARY KEY REFERENCES runs(id),detail TEXT NOT NULL)')
  const lookup = db.prepare('SELECT capacity FROM context_limits WHERE profile=?')
  const details = db.prepare('SELECT detail FROM run_context_usage WHERE run=?')
  function profile(agent,route,cwd) {
    const hint = agent==='codex' ? codexHints(home,cwd,route.model) : {model:route.model}
    const key = createHash('sha256').update(JSON.stringify([agent,route.id,hint.model])).digest('hex')
    const manual = lookup.get(key)?.capacity
    const capacity = manual || hint.capacity
    // One byte per token as a conservative planning estimate, keep at least half for
    // the model's own history, instructions, tools and output. No billing claims.
    return {key,model:hint.model,capacity,manual,source:manual?'手动设置':hint.source||'未报告，使用默认预算',
      limit:capacity ? Math.min(128*1024,Math.floor(capacity/2)) : 64*1024}
  }
  function save(current,key,capacity) {
    if(current.key!==key) throw Error('当前模型或路由已变化，请重新打开 Agent 设置。')
    if(capacity===null) db.prepare('DELETE FROM context_limits WHERE profile=?').run(key)
    else {
      if(!validCapacity(capacity)) throw Error('请填写 4096 到 10000000 之间的整数，留空可恢复自动。')
      db.prepare('INSERT OR REPLACE INTO context_limits VALUES(?,?)').run(key,capacity)
    }
  }
  return {profile,save,
    record:(id,v)=>db.prepare('INSERT OR REPLACE INTO run_context_usage VALUES(?,?)').run(id,JSON.stringify(v)),
    read:id=>JSON.parse(details.get(id)?.detail || 'null')}
}

export function formatContext(entries, constraints) {
  const rows = constraints?.active.length
    ? [{ projectConstraints: constraints.active, constraintsVersion: constraints.version }, ...entries]
    : entries
  return rows.length ? JSON.stringify(rows, null, 2) : ''
}

function boundary(text, pos) {
  return pos > 0 && /[\uDC00-\uDFFF]/.test(text[pos]) ? pos-1 : pos
}

// The caller supplies an already authorized, redacted source. Offsets refer to that text.
export function originalPage(run,text,query) {
  const length = 2400
  const at = /(?:从|第)\s*第?\s*(\d{1,8})\s*(?:字|个字符)/.exec(query)
  const needle = /[“「"]([^”」"\n]{2,80})[”」"]/.exec(query)?.[1]
  let start = at ? Number(at[1])-1 : /末尾|最后|结尾|尾部|尾段|最后一段|尾页|end of|tail/i.test(query) ? Math.max(0,text.length-length) : 0
  if (!at && needle) {
    const pos = text.indexOf(needle)
    if(pos<0) return null
    start = Math.max(0,pos-600)
  }
  if(start<0 || start>=text.length) return null
  const tail = !at && !needle && start>0 && start+length===text.length
  start = tail && boundary(text,start)!==start ? start+1 : boundary(text,start)
  const end = boundary(text,Math.min(text.length,start+length))
  return {run,from:start+1,to:end,total:text.length,text:text.slice(start,end)}
}

export function allocateContext(raw,constraints,profile,task,meta={}) {
  const {limit,source,capacity,model} = profile
  const detail = {model,source,capacity,limit,taskBytes:size(task),included:[],omitted:[]}
  const {included,omitted} = detail
  const entries = []
  const work = []
  const add = (priority,label,apply) => work.push({priority,label,apply})
  const labels = {todo:'待办',run:'运行',memory:'记忆',session:'会话'}
  const runs = raw.filter(e=>e.run)
  if(constraints.active.length) included.push('项目约束 '+constraints.active.map(c=>'#'+c.id).join('、'))
  if(meta.earlier) omitted.push('历史摘要 '+meta.earlier+' 条 · 摘要窗口外或来源已变化')
  for(const e of raw) {
    if(e.run) {
      const {output,...base} = e
      const row = {}
      entries.push(row)
      const latest = runs.at(-1)===e
      const label = '运行 #'+e.run
      if(latest || e.testFailure || meta.edited?.includes(e.run)) {
        Object.assign(row,base)
        included.push(label+(e.testFailure?' 失败证据':' 交接'))
      } else add(50-runs.indexOf(e)/100,label+' 交接',()=>{
        Object.assign(row,base)
        return ()=>{for(const key of Object.keys(row)) delete row[key]}
      })
      if(output) add(latest?32:70-runs.indexOf(e)/100,label+' 原文',()=>{
        if(!row.run) return
        row.output=output
        return ()=>{delete row.output}
      })
      else if(meta.edited?.includes(e.run)) omitted.push(label+' 原文 · 首次仅交接编辑稿')
    } else if(e.openTodos) {
      const row={openTodos:[],omittedTodos:e.omittedTodos+e.openTodos.length}
      entries.push(row)
      if(e.omittedTodos) omitted.push('未完成待办 '+e.omittedTodos+' 条 · 超出前 50 条，可按编号取回')
      for(const t of e.openTodos) add(t.id===meta.requested?0:t.pinned?4:25,'待办 #'+t.id,()=>{
        row.openTodos.push(t);row.omittedTodos--
        return ()=>{row.openTodos.pop();row.omittedTodos++}
      })
    } else if(e.projectHistory) {
      const {summaries,pinned}=e.projectHistory
      const row = {summaries:[],...(pinned && {pinned})}
      if(pinned) included.push('项目固定信息')
      entries.push({projectHistory:row})
      for(const s of [...summaries].reverse()) add(40,'摘要 #'+s.id,()=>{
        row.summaries.unshift(s)
        return ()=>row.summaries.shift()
      })
    } else if(e.retrievedMemory) {
      const row={retrievedMemory:[]}
      entries.push(row)
      for(const h of e.retrievedMemory) add(meta.exact?2:h.kind==='memory'?6:22,'检索 · '+(labels[h.kind]||'来源')+' #'+h.id,()=>{
        row.retrievedMemory.push(h)
        return ()=>row.retrievedMemory.pop()
      })
    } else if(e.personalPreferences) {
      const row={}
      entries.push(row)
      add(12,'个人偏好',()=>{Object.assign(row,e);return ()=>{delete row.personalPreferences}})
    } else {
      entries.push(e)
      if(e.originalPage) {
        const p=e.originalPage
        included.push('运行 #'+p.run+' 补读原文 第 '+p.from+'–'+p.to+' 字，共 '+p.total+' 字')
      } else included.push(e.sessionHistory?'会话来源及交接内容':'来源核对提示')
    }
  }
  const selected = ()=>entries.filter(row=>Object.keys(row).length && row.retrievedMemory?.length!==0 &&
    (!row.projectHistory || row.projectHistory.pinned || row.projectHistory.summaries.length))
  const bytes = ()=>size(formatContext(selected(),constraints))
  const left = Math.max(0,limit-detail.taskBytes)
  // Never silently drop confirmed constraints, a user's handoff or a failure report.
  const mandatory=bytes()+detail.taskBytes
  if(mandatory>limit) detail.protectedOverrun=mandatory-limit
  for(const {label,apply} of work.sort((a,b)=>a.priority-b.priority)) {
    const undo=apply()
    if(!undo) {omitted.push(label+' · 未带入该次交接');continue}
    if(bytes()<=left) {included.push(label);continue}
    if(label.endsWith(' 原文')) {
      const row=entries.find(r=>r.run && '运行 #'+r.run+' 原文'===label)
      const original=row.output
      let lo=0,hi=original.length
      while(lo<hi) {
        const mid=Math.ceil((lo+hi)/2)
        row.output=original.slice(0,boundary(original,mid))
        if(bytes()<=left) lo=mid
        else hi=mid-1
      }
      row.output=original.slice(0,boundary(original,lo))
      if(row.output.length>=100) {
        included.push(label+' 前 '+row.output.length+' 字')
        omitted.push(label+' 第 '+(row.output.length+1)+'–'+original.length+' 字 · 容量')
        continue
      }
    }
    undo()
    omitted.push(label+' · 容量')
  }
  detail.bytes=bytes()
  return {entries:selected(),detail}
}

// Only a complete, single-purpose reply can ask for one more read. No arbitrary
// project, path, URL or command is accepted, and there is no recursive retry.
export function requestedPage(output,allowed) {
  const m = /^<relay-read>\s*(\{[^{}]{1,120}\})\s*<\/relay-read>$/u.exec(output.trim())
  if(!m) return
  let item
  try { item=JSON.parse(m[1]) } catch {}
  if(!allowed || !item || Object.keys(item).length!==2 || item.run!==allowed ||
    (item.from!=='tail' && !(Number.isSafeInteger(item.from) && item.from>0 && item.from<=64000)))
    throw Error('补读请求超出本次授权范围。')
  return item.from
}
