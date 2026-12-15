import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, appendFileSync, renameSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionHistory, sessionTodos } from './session-history.mjs'

function fixture(t, cleanup = []) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'relay-history-'))
  t.after(async () => {
    for (const close of cleanup) await close()
    assert.equal(realpathSync(root),root)
    await rm(root, { recursive:true, force:true, maxRetries:5 })
  })
  const codex = join(root,'codex'), claude = join(root,'claude'), dataDir = join(root,'data')
  const cwd = join(root,'目录 with spaces')
  mkdirSync(cwd)
  const path = (folder, id = randomUUID()) => {
    mkdirSync(folder,{recursive:true})
    return join(folder,id+'.jsonl')
  }
  const id = randomUUID()
  const file = path(join(codex,'sessions','2026','01','05'),'rollout-2026-01-05T00-00-00-'+id)
  const meta = { type:'session_meta', payload:{id,cwd} }
  const config = { codex,claude,dataDir }
  return { ...config, cwd,id,file,path,meta,history:createSessionHistory(config) }
}
const line = row => JSON.stringify(row)+'\n'
const message = (role,text) => ({type:'response_item',payload:{type:'message',role,content:[{type:'input_text',text}]}})
const write = (file,rows) => writeFileSync(file,rows.map(line).join(''))

test('local activity follows actual turns, isolates cwd, excludes managed and old sessions',async t=>{
  const {id,file,cwd,path,meta,history,claude}=fixture(t)
  const timestamp = new Date().toISOString()
  const event=(type)=>({type:'event_msg',timestamp,payload:{type}})
  write(file,[meta,event('task_started'),{ ...message('user','work password=hidden'),timestamp }])
  const sid=randomUUID(), f=path(join(claude,'projects','a'),sid)
  const row={cwd,sessionId:sid,timestamp}
  write(f,[{...row,type:'user',message:{role:'user',content:'review'}},
    {...row,type:'assistant',message:{role:'assistant',stop_reason:'tool_use',content:[]}}])
  assert.deepEqual(await history.activity(claude),[])
  const live=await history.activity(cwd)
  assert.equal(live.length,2)
  assert.ok(live.every(r=>r.state==='running' && !r.title.includes('hidden')))
  assert.equal((await history.activity(cwd,new Set([id]))).length,1)
  appendFileSync(file,line(event('task_complete')))
  appendFileSync(f,line({...row,type:'assistant',message:{stop_reason:'end_turn'}}))
  const closed=await history.activity(cwd)
  assert.equal(closed.length,2)
  assert.ok(closed.every(r=>r.state==='stopped'))
  assert.deepEqual(await history.activity(cwd,new Set(),Date.now()+1000),[])
})

test('short Windows temp aliases match the canonical project and exclude unrelated Claude rows',async t=>{
  const {cwd,path,history,claude}=fixture(t)
  const selected=join(tmpdir(),relative(realpathSync.native(tmpdir()),cwd))
  const sid=randomUUID(), file=path(join(claude,'projects','a'),sid)
  const row={cwd:selected,sessionId:sid,timestamp:new Date().toISOString()}
  write(file,[{...row,type:'user',message:{role:'user',content:'review'}},
    {...row,cwd:claude,type:'assistant',message:{stop_reason:'end_turn'}}])
  for(const project of [cwd, selected]){
    const result=await history.activity(project)
    assert.deepEqual(result.map(item=>item.state),['running'])
  }
  assert.deepEqual(await history.activity(claude),[])
  assert.deepEqual(await history.activity(join(cwd,'missing')),[])
})

test('lists top-level Codex, Claude and routed history, never tools, internal prompts or sidechains',async t=>{
  const {id,file,cwd,path,meta,history,claude,dataDir}=fixture(t)
  write(file,[meta,message('developer','hidden'),message('user','# AGENTS.md instructions\nhidden'),
    message('user','hello'),{type:'event_msg',payload:{type:'user_message',message:'hello'}},
    {type:'response_item',payload:{type:'reasoning',text:'hidden'}},
    {type:'event_msg',payload:{type:'agent_message',message:'API_KEY=abc123hello'}}])
  const sid=randomUUID(), child=randomUUID()
  const folder=join(claude,'projects','a')
  const user={type:'user',cwd,sessionId:sid,message:{role:'user',content:'actual'}}
  write(path(folder,sid),[user,{...user,isMeta:true,message:{content:'hidden'}},
    {...user,message:{content:[{type:'tool_result',content:'hidden'}]}},
    {type:'assistant',sessionId:sid,message:{content:[{type:'thinking',text:'hidden'},{type:'text',text:'reply'},
      {type:'tool_use',name:'TodoWrite',input:{todos:[{content:'look',status:'pending'}]}}]}}])
  write(path(join(folder,sid,'subagents')),[user])
  write(path(join(dataDir,'claude-routes','a'.repeat(24),'projects','b'),child),[user,
    {...user,sessionId:child,message:{content:'routed'}}])
  const {items}=await history.list()
  assert.equal(items.length,3)
  assert.equal(items.every(x=>x.cwd===cwd && x.available),true)
  assert.equal(JSON.stringify(items).includes('.jsonl'),false)
  const first=await history.read(items.find(x=>x.agent==='codex'))
  assert.equal(first.fork.id,id)
  assert.deepEqual(first.page.messages.map(m=>m.text),['hello','API_KEY=[已隐藏]'])
  const second=await history.read(items.find(x=>x.title==='actual'))
  assert.deepEqual(second.page.messages.map(m=>m.text),['actual','reply'])
  assert.deepEqual(second.page.todos.map(t=>t.title),['look'])
  assert.equal((await history.read(items.find(x=>x.title==='routed'))).page.messages.length,1)
  assert.doesNotMatch(JSON.stringify([first.page,second.page]),/hidden|abc123hello/)
})

test('pages at UTF-8 line boundaries, extracts earlier tasks on demand, ignores superseded plans',async t=>{
  const {file,meta,history}=fixture(t)
  const parts=[meta,message('user','待办：早期未完成'),message('assistant','- [ ] 已处理')]
  for(let i=0;i<340;i++) {
    parts.push({type:'response_item',payload:{type:'function_call_output',output:'中'.repeat(5200)}})
    parts.push(message('assistant','消息'+i))
  }
  parts.push(message('assistant','- [x] 已处理\nTODO: 最近任务'))
  write(file,parts)
  const [item]=(await history.list()).items
  let {page}=await history.read(item)
  assert.equal(page.partial,true)
  assert.deepEqual(page.todos.map(t=>t.title),['最近任务'])
  const texts=[]
  for (;;) {
    texts.unshift(...page.messages.map(m=>m.text))
    if (!page.next) break
    page=(await history.read({...item,before:page.next})).page
  }
  assert.equal(texts.length,343)
  assert.equal(new Set(texts).size,343)
  assert.equal(texts[2],'消息0')
  const all=(await history.read({...item,allTodos:true})).page
  assert.equal(all.partial,false)
  assert.deepEqual(all.todos.map(t=>t.title),['早期未完成','最近任务'])
  assert.deepEqual(sessionTodos([{plan:[{step:'old',status:'pending'}]},{plan:[{step:'new',status:'in_progress'}]},
    {text:'- [ ] test\nDONE: test\nTODO: 无'}]).map(t=>t.title),['new'])
})

test('skips long stretches of attachments between messages without repeating the recent turn',async t=>{
  const {file,meta,history}=fixture(t)
  write(file,[meta,message('user','first'),{type:'attachment',data:'x'.repeat(9*1024*1024)},message('assistant','last')])
  const [item]=(await history.list()).items
  const {page}=await history.read(item)
  assert.deepEqual(page.messages.map(m=>m.text),['last'])
  const older=await history.read({...item,before:page.next})
  assert.deepEqual(older.page.messages.map(m=>m.text),['first'])
  assert.equal(older.page.next,0)
  assert.equal((await history.read({...item,allTodos:true})).page.oversized,true)
})

test('refuses forged, changed or removed sources; a missing directory remains viewable',async t=>{
  const {file,cwd,meta,history}=fixture(t)
  write(file,[meta,message('user','original')])
  const [item]=(await history.list()).items
  await assert.rejects(history.read({...item,id:file}),/不可用/)
  await assert.rejects(history.read({...item,before:-1}),/分页/)
  appendFileSync(file,line(message('assistant','changed')))
  await assert.rejects(history.read(item),/更新/)
  renameSync(cwd,cwd+'-moved')
  const [moved]=(await history.list()).items
  assert.equal(moved.available,false)
  assert.equal((await history.read(moved)).page.messages.length,2)
  renameSync(file,file+'.moved')
  await assert.rejects(history.read(moved),/不可用/)
})

test('history actions bind the original folder and connection, isolate forks and import selected todos once',async t=>{
  const cleanup=[]
  const {file,cwd,id,meta,codex,claude,dataDir}=fixture(t,cleanup)
  write(file,[meta,message('user','private first message'),message('assistant','allowed answer\n<project-todos>{"add":["follow up"]}</project-todos>')])
  const original=readFileSync(file)
  const socket=createServer()
  socket.listen(0,'127.0.0.1')
  await once(socket,'listening')
  const port=socket.address().port
  await new Promise(resolve=>socket.close(resolve))
  const origin='http://127.0.0.1:'+port
  Object.assign(process.env,{CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,DSH_HOME:join(dataDir,"dsh"),WORKBENCH_AGY_HISTORY:join(dataDir,"agy"),WORKBENCH_DATA:dataDir,WORKBENCH_PORT:String(port),
    WORKBENCH_CODEX:process.execPath,WORKBENCH_CLAUDE:process.execPath,WORKBENCH_CC_SWITCH_DB:join(dataDir,'none')})
  const calls=[]
  globalThis.historyRunner=async opts=>{
    calls.push(opts)
    opts.saveSession('branch-'+calls.length)
    return {output:'done'}
  }
  const hooks=registerHooks({load(url,context,next){
    if (url!==new URL('agents.mjs',import.meta.url).href) return next(url,context)
    return {format:'module',shortCircuit:true,source:'export const agents={codex:{label:"Codex"},claude:{label:"Claude"}};export const runClaude=globalThis.historyRunner, runCodex=runClaude'}
  }})
  const {server}=await import('./server.mjs')
  if (!server.listening) await once(server,'listening')
  cleanup.push(async()=>{hooks.deregister();await new Promise(resolve=>server.close(resolve));delete globalThis.historyRunner})
  async function api(name,data){
    const response=await fetch(origin+'/api/'+name,data?{method:'POST',headers:{origin,'x-workbench':'1','content-type':'application/json'},body:JSON.stringify(data)}:{})
    const result=await response.json()
    if(!response.ok)throw Error(result.error)
    return result
  }
  const hist=data=>api('session-history',data)
  const [item]=(await hist({action:'list'})).items
  const ref={id:item.id,version:item.version}
  const page=await hist({...ref,action:'read'})
  assert.deepEqual(await api('projects'),[])
  const request={...ref,task:'continue',action:'send',target:'claude',selected:[1],cwd:codex}
  const {token}=await hist({...request,action:'preview'})
  await assert.rejects(hist({...request,target:'codex',token}),/重新预览/)
  const {project}=await hist({...request,token})
  assert.equal(project.cwd,cwd)
  const state=()=>api('state?project='+project.id)
  async function wait(){
    for(let i=0;i<100;i++){
      if(!(await state()).runs.some(r=>r.status==='running'))return
      await delay(15)
    }
    assert.fail('timeout')
  }
  await wait()
  assert.equal(calls[0].session,undefined)
  assert.equal(calls[0].fork,undefined)
  assert.match(calls[0].prompt,/allowed answer/)
  assert.doesNotMatch(calls[0].prompt,/private first message/)
  const preview=await hist({...ref,action:'preview',target:'codex'})
  const fork=await hist({...request,target:'codex',token:preview.token})
  await wait()
  assert.equal(calls[1].fork.id,id)
  assert.equal(calls[1].session,undefined)
  await assert.rejects(api('run',{project:project.id,message:'@Claude try',branch:fork.id,mode:'review'}),/权限/)
  await api('run',{project:project.id,message:'@Codex continue',branch:fork.id,mode:'review'})
  await wait()
  assert.equal(calls[2].session,'branch-2')
  const save={...ref,action:'import',todos:[page.todos[0].id]}
  await assert.rejects(hist({...save,todos:['injected']}),/勾选/)
  assert.equal((await hist(save)).added,1)
  assert.equal((await hist(save)).skipped,1)
  const [todo]=(await state()).todos
  assert.equal(todo.history_id,item.id)
  await api('todo',{project:project.id,id:todo.id,action:'delete'})
  assert.equal((await hist(save)).added,0)
  assert.deepEqual((await state()).todos,[])
  assert.deepEqual(readFileSync(file),original)

  // Learning from completed turns and selected external histories shares the
  // existing project and review flow. Stale or mixed batches must not import.
  const learn=payload=>api('conversation-learning',{project:project.id,...payload})
  const entries=()=>api('project-memory?project='+project.id)
  const previewContext=async()=>JSON.parse((await api('preview',{project:project.id,message:'@Claude Jest 框架',mode:'review'})).context||'[]')
  await api('run',{project:project.id,message:'@Codex 项目使用 Jest。配色别动。',mode:'review'})
  await wait()
  assert.equal((await entries()).length,2)
  assert.equal((await state()).constraints.length,0)
  assert.ok(!(await previewContext()).some(row=>row.projectConstraints || row.retrievedMemory?.some(x=>x.kind==='memory')))
  const foreign=join(dataDir,'other')
  mkdirSync(foreign)
  const folder=join(claude,'projects','history')
  mkdirSync(folder,{recursive:true})
  for(const directory of [cwd,foreign]){
    const sessionId=randomUUID()
    write(join(folder,sessionId+'.jsonl'),[{type:'user',sessionId,cwd:directory,
      message:{role:'user',content:directory===cwd?'配色别动。数据库使用 SQLite。':'数据库使用 MySQL。'}}])
  }
  const other=(await hist({action:'list'})).items.find(item=>item.cwd===foreign)
  const catalog=await learn({action:'list'})
  assert.equal(catalog.items.length,2)
  const selected=catalog.items.find(i=>i.agent==='claude')
  await assert.rejects(learn({action:'collect',items:[selected,other]}),/项目/)
  await assert.rejects(learn({action:'collect',items:[{...selected,version:'stale'}]}),/更新/)
  assert.equal((await entries()).length,2)
  const batch={action:'collect',items:[ref,selected],runs:true}
  assert.equal((await learn(batch)).note,1)
  assert.equal((await learn(batch)).note,0)
  const rows=await entries()
  assert.equal(rows.length,3)
  const rule=rows.find(m=>m.dialogue.target==='constraint')
  const fact=rows.find(m=>m.text.includes('Jest'))
  assert.equal(rule.dialogue.proof.length,2)
  assert.doesNotMatch(JSON.stringify(rows),/MySQL/)
  await api('project-memory',{project:project.id,action:'apply-constraint',id:rule.id,expected:rule.text})
  await api('project-memory',{project:project.id,action:'accept',id:fact.id,expected:fact.text})
  const context=await previewContext()
  assert.equal(context[0].projectConstraints[0].text,rule.text)
  assert.ok(context.some(row=>row.retrievedMemory?.some(x=>x.kind==='memory'&&x.id===fact.id)))

  // Link an explicit range without copying its siblings or redirecting execution.
  const sid=randomUUID(), holder=join(folder,sid+'.jsonl')
  const turn=text=>({type:'user',sessionId:sid,cwd:foreign,message:{role:'user',content:text}})
  write(holder,[turn('数据库使用 MySQL。'),turn('待办：补上回归用例'),turn('项目使用 Vitest。'),turn('待办：隔离项目的秘密')])
  const source=(await hist({action:'list'})).items.find(x=>x.shortId===sid.slice(0,8))
  const range=(await hist({...source,action:'outline'})).points
  assert.equal(range.length,4)
  const binding={id:source.id,version:source.version,action:'link',project:project.id,destination:cwd,
    source:foreign,first:range[1].offset,last:range[2].offset}
  await assert.rejects(hist({...binding,destination:foreign}),/目标项目/)
  await assert.rejects(hist({...binding,first:binding.first+1}),/起止/)
  const link=await hist(binding)
  assert.equal(link.count,2)
  await assert.rejects(hist(binding),/关联已更新/)
  await assert.rejects(learn({action:'collect',items:[source]}),/关联已更新/)
  const linked=(await learn({action:'list'})).items.find(x=>x.id===source.id)
  assert.equal(linked.linkStamp,link.signature)
  assert.equal((await hist({...linked,action:'read'})).todos.length,0)
  const selectedTodos=(await hist({...linked,action:'extract'})).todos
  assert.deepEqual(selectedTodos.map(t=>t.title),['补上回归用例'])
  assert.equal((await hist({...linked,action:'import',todos:[selectedTodos[0].id]})).project.id,project.id)
  assert.equal((await state()).todos[0].history_quote,'待办：补上回归用例')
  assert.equal((await learn({action:'collect',items:[linked]})).note,1)
  const memorized=JSON.stringify(await entries())
  assert.match(memorized,/Vitest/)
  assert.doesNotMatch(memorized,/MySQL|秘密/)
  appendFileSync(holder,line(turn('项目使用 Markdown。')))
  const appended=(await learn({action:'list'})).items.find(x=>x.id===source.id)
  assert.equal((await learn({action:'collect',items:[appended]})).note,0)
  writeFileSync(holder,readFileSync(holder,'utf8').replace('Vitest','Oracle'))
  const modified=(await learn({action:'list'})).items.find(x=>x.id===source.id)
  await assert.rejects(learn({action:'collect',items:[modified]}),/原文有变更/)
  await hist({...modified,action:'unlink'})
  await assert.rejects(learn({action:'collect',items:[modified]}),/项目/)
  assert.doesNotMatch(JSON.stringify(await entries()),/Oracle|Markdown/)
  assert.equal((await api('projects')).length,1)
  assert.deepEqual(readFileSync(file),original)
})
