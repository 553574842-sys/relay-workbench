import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { renameSync, realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { writeFileSync, readFileSync, mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { createServer as createReceiver } from 'node:http'
import { once } from 'node:events'
const root=mkdtempSync(join(realpathSync.native(tmpdir()), 'relay-safety-'))
const data=join(root,'data')
const repo=join(root,'repo')
mkdirSync(repo)
function git(...args){return execFileSync('git',args,{cwd:repo,windowsHide:true,encoding:'utf8'}).trim()}
git('init','-q')
writeFileSync(join(repo,'demo.txt'),'start\n')
writeFileSync(join(repo,'staged.txt'),'before\n')
git('add','.')
git('-c','user.name=Relay','-c','user.email=relay@example.test','commit','-qm','test')
writeFileSync(join(repo,'staged.txt'),'mine\n')
git('add','staged.txt')
const index=git('diff','--cached')
const socket=createServer()
socket.listen(0,'127.0.0.1')
await once(socket,'listening')
const port=socket.address().port
await new Promise(resolve=>socket.close(resolve))
const url='http://127.0.0.1:'+port
process.env.DSH_HOME=join(root,'dsh')
const dshPatch=join(root,'dsh','profiles','desktop','cordis.patch.yml')
mkdirSync(join(root,'dsh','profiles','desktop'),{recursive:true})
writeFileSync(dshPatch,'model: test-original')
process.env.WORKBENCH_DATA=data
process.env.WORKBENCH_PORT=String(port)
for (const agent of ['CODEX','DSH','CLAUDE','AGY']) process.env['WORKBENCH_'+agent]=process.execPath
const projectModule = file=>new URL(file,import.meta.url).href
const {codexSuiteProof, ProjectTestFailure, testEvidence, testResult}=await import(projectModule('project-tests.mjs'))
const agentImplementations=new Map([
 [projectModule('agents.mjs'), "export const agents={codex:{label:'Codex'},claude:{label:'Claude'}};export const runCodex=opts=>globalThis.mock('codex',opts);export const runClaude=opts=>globalThis.mock('claude',opts)"],
 [projectModule('acp.mjs'),"export const acpAgents={dsh:{label:'DSH'},antigravity:{label:'Antigravity'}}; export const runAcp=(name,opts)=>globalThis.mock(name,opts)"]])
registerHooks({load(url,ctx,next){return agentImplementations.has(url)?{format:'module',shortCircuit:true,source:agentImplementations.get(url)}:next(url,ctx)}})
let mode='first'
const calls=[]
let todoId, cited
const complete=(id,step='done')=>({output:'ack\n<project-todos>'+JSON.stringify({add:[],complete:[{id,evidence:'Agent declared success'}],step})+'</project-todos>'})
globalThis.mock=async (agent,opts)=>{
  const original=opts.cwd===repo
  calls.push({agent,mode,original,cwd:opts.cwd,prompt:opts.prompt,verifyTests:opts.verifyTests})
  if(mode==='fault') throw Error('HTTP 503 service unavailable')
  if(mode==='probe')return {output:'WORKBENCH_CONNECTION_OK'}
  if(mode==='revision') {
    const prior=opts.session
    opts.saveSession('revision-'+calls.length)
    return {output: (prior?'复用会话 ':'')+(opts.prompt.includes('保存 17 天')?'第十七天移入历史':'另一个独立结论')}
  }
  if(mode==='memory') return {output:'已核对\n<project-todos>'+JSON.stringify({usedMemory:[cited,999999]})+'</project-todos>'}
  if(mode==='declared' || mode==='blocked') return complete(todoId,mode==='blocked'?'blocked':'done')
  if(agent==='codex'){
    if(!opts.cwd.startsWith(root))throw Error('Unexpected folder')
    writeFileSync(join(opts.cwd,'demo.txt'),mode+'\n')
    return {output:'changed'}
  }
  if(mode==='first' && agent==='dsh')throw new ProjectTestFailure('failure',{command:'npm test',exitCode:1,failedCases:['case 1'],log:'one fail'})
  if(mode==='unknown'){
    const proof=testResult('script completed',agent,'completed',0)
    return {output:'done',testEvidence:testEvidence(agent,'npm.cmd test',proof,undefined),testsVerified:Boolean(proof.counts)}
  }
  if(mode==='both')throw new ProjectTestFailure('failure',{command:'npm test',exitCode:1,failedCases:[agent+' case'],log:agent+' failure log'})
  if(mode==='parallel'){
    if(agent==='dsh')throw new ProjectTestFailure('failure',{command:'npm test',exitCode:1,failedCases:['case 1'],log:'one fail'})
    if(agent==='antigravity'){
      await once(opts.signal,'abort')
      return {cancelled:true}
    }
  }
  const review={vote:mode==='disputed'&&agent==='dsh'?'revise':'approve',reason:'已独立审阅 '+agent}
  return {output:'ok\n<project-todos>'+JSON.stringify({step:'done',handoff:{review}})+'</project-todos>',testsVerified:true,testEvidence:'one passed'}
}
const sent=[]
const grokReturnKey='test-local-grok-return-key-only'
const receiver=createReceiver(async(req,res)=>{
  let body=''
  req.setEncoding('utf8')
  for await(const chunk of req)body+=chunk
  sent.push(JSON.parse(body))
  res.end()
})
receiver.listen(0,'127.0.0.1')
await once(receiver,'listening')
const target='http://127.0.0.1:'+receiver.address().port
Object.assign(process.env,{WORKBENCH_GROKBOT:join(root,'absent.exe'),RELAY_GROK_ROUTINE:target+'/event',
  RELAY_GROK_TOKEN:'test-local-grok-routine-key-only',RELAY_GROK_RETURN:target+'/result',
  RELAY_GROK_RETURN_TOKEN:grokReturnKey,RELAY_GROK_AUTO_PROJECT:''})
const {server}=await import(projectModule('server.mjs'))
if(!server.listening) await once(server,'listening')
async function api(name,body){
  const r=await fetch(url+'/api/'+name,body?{method:'POST',body:JSON.stringify(body),headers:{'x-workbench':'1',origin:url,'content-type':'application/json'}}:{})
  const v=await r.json()
  if(!r.ok) throw Error(JSON.stringify(v))
  return v
}
const {id:project}=await api('projects',{cwd:repo})
const state=()=>api('state?project='+project)
const todos=async(action,params={})=>api('todo',{project,action,...params})
const wait=async()=>{
  for(let i=0;i<600;i++){
    const s=await state()
    if(!s.runs.some(x=>x.status==='running') && !s.relays.some(x=>x.status==='running'))return s
    await delay(60)
  }
  throw Error('timeout')
}

const unchanged=()=>{
  assert.equal(readFileSync(join(repo,'demo.txt'),'utf8').trim(),'start')
  assert.equal(git('diff','--cached'),index)
}
const workflows=(action,params)=>api('workflows',{project,action,...params})
const serial=await workflows('save',{name:'serial',mode:'write',human:true,isolated:true,
  message:'@Codex 改代码 → @DSH 审查 → @Antigravity 验证'})
const run=async(id=serial[0].id)=>{
  await workflows('run',{id})
  return wait()
}
const preview=id=>todos('preview-resume',{id})
const resume=async (id,suggestion)=>{
  const p=await preview(id)
  assert.notEqual(p.target,repo)
  await todos('resume',{id,mode:'write',source:p.source,token:p.token,suggestion})
  return wait()
}
const decision=async(id,accept)=>{
  const review=await api('relay/review',{project,id})
  await api('relay/decision',{project,id,accept,token:review.token})
}

const makeNode=(id,agent)=>({id,agent,mode:id==='writer'?'write':'review',x:200,y:100,pass:id==='writer'?null:'end',fail:null,task:'test'})
const saved=await api('workflows',{project,action:'save',name:'parallel',mode:'write',human:true,isolated:true,
  canvas:{parallel:['test1','test2'],entry:'writer',nodes:[makeNode('writer','codex'),makeNode('test1','dsh'),makeNode('test2','antigravity')],start:{x:20,y:30},end:{x:820,y:30}}})

const parallel=saved.find(t=>t.name==='parallel').id
after(async()=>{
  await new Promise(resolve=>receiver.close(resolve))
  await new Promise(resolve=>server.close(resolve))
  assert.equal(realpathSync(root),root)
  await rm(root,{recursive:true,force:true,maxRetries:5})
})

test('one mobile grant pins a reviewed isolated template and leaves application to the desktop',async t=>{
  mode='mobile'
  const manage=(action,data={})=>api('companion',{action,project,...data})
  t.after(()=>manage('close'))
  const {options}=await manage('info')
  assert.ok(options.some(row=>row.id===parallel))
  const {version}=await manage('preview',{template:parallel})
  const req={address:'127.0.0.1',template:parallel,version}
  await assert.rejects(manage('open',req),/确认/)
  await assert.rejects(manage('open',{...req,confirm:true,version:'invalid'}),/变化/)
  const {origin,code}=await manage('open',{...req,confirm:true})
  const post=(path,headers)=>fetch(origin+path,{method:'POST',headers:{origin,...headers}})
  const {token}=await (await post('/pair',{'x-relay-pair':code})).json()
  const headers={authorization:'Bearer '+token}
  const {outcome}=await (await post('/execute',headers)).json()
  assert.match(outcome,/已启动接力/)
  assert.equal((await post('/execute',headers)).status,403)
  const relay=(await wait()).relays.at(-1)
  assert.equal(relay.status,'waiting')
  const mobile=await (await post('/status',headers)).json()
  assert.ok(mobile.tasks.some(t=>t.id===relay.id&&t.status==='waiting'))
  unchanged()
  await decision(relay.id,false)
  await manage('close')
  const next=await manage('open',{...req,confirm:true})
  const send=(path,headers)=>fetch(next.origin+path,{method:'POST',headers:{origin:next.origin,...headers}})
  const paired=await (await send('/pair',{'x-relay-pair':next.code})).json()
  const before=calls.length
  const file=join(repo,'demo.txt')
  const original=readFileSync(file)
  try {
    writeFileSync(file,'project changed after pairing')
    const response=await send('/execute',{authorization:'Bearer '+paired.token})
    assert.match((await response.json()).outcome,/未执行成功/)
    assert.equal(calls.length,before)
  } finally { writeFileSync(file,original) }
})

test('Codex only accepts a full runtime suite, never partial output or another project',()=>{
  const item={command:'node --test',exitCode:0,aggregatedOutput:'# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0'}
  assert.ok(codexSuiteProof(repo,item).testsVerified)
  assert.equal(codexSuiteProof(repo,{...item,command:'node --test single.test.js'}),undefined)
  assert.equal(codexSuiteProof(repo,{...item,cwd:root}),undefined)
  assert.throws(()=>codexSuiteProof(repo,{...item,aggregatedOutput:'all good'}),/统计/)
})

for(const limit of [0,2])test('isolated resume preserves workspace, staged changes and confirmation, limit '+limit,async()=>{
  mode='first'
  await api('settings',{reworkLimit:limit})
  const failed=await run()
  assert.equal(failed.relays.at(-1).attempt,limit)
  const todo=failed.todos.find(t=>t.relay_failure)
  const p=await preview(todo.id)
  assert.equal(p.isolated,true)
  assert.equal(p.target,calls.at(-1).cwd)
  await api('settings',{reworkLimit:1})
  assert.equal((await preview(todo.id)).reworkLimit,limit)
  await assert.rejects(todos('resume',{id:todo.id,source:p.source,mode:'write'}),/核对写入位置/)
  renameSync(p.target,p.target+'-moved')
  try { await assert.rejects(preview(todo.id),/独立工作区缺失/) }
  finally { renameSync(p.target+'-moved',p.target) }
  const stats=async()=>(await api('project-brief?project='+project)).suggestions
  const before=await stats()
  const {suggestion}=await api('suggestion',{project,run:todo.source})
  assert.equal(suggestion?.kind,'resume')
  assert.equal(suggestion.todo,todo.id)
  const proof={token:suggestion.token,run:todo.source}
  for(const action of ['shown','adopted'])
    assert.ok((await api('suggestion/event',{project,...proof,action})).recorded)
  mode='resume'
  const resumed=await resume(todo.id,proof)
  assert.equal(resumed.relays.at(-1).status,'waiting')
  const waiting=await stats()
  assert.equal(waiting.sent,before.sent+1)
  assert.equal(waiting.finished,before.finished)
  assert.equal(resumed.todos.find(t=>t.id===todo.id).state,'open')
  assert.ok(calls.slice(-3).every(c=>c.cwd===p.target))
  await assert.rejects(preview(todo.id),/先处理/)
  unchanged()
  await decision(resumed.relays.at(-1).id,false)
  const afterReview=await stats()
  assert.equal(afterReview.finished,before.finished)
  assert.equal(afterReview.periods.recent.rejected,waiting.periods.recent.rejected+1)
  unchanged()
})

test('unverified claims, blocked steps, deleted tasks and missing counts',async()=>{
  for(const title of ['验收前运行完整测试','确认交付']){
    await todos('add',{title})
    todoId=(await state()).todos.find(t=>t.title===title).id
    mode=title==='确认交付'?'blocked':'declared'
    await api('run',{project,mode:'review',message:'@Codex 核对待办 #'+todoId+(mode==='blocked'?' → @Claude 审查':'')})
    const s=await wait()
    assert.equal(s.runs.at(-1).status,'failed')
    assert.equal(s.todos.find(t=>t.id===todoId).state,'open')
    await todos('delete',{id:todoId})
    await todos('add',{title})
    assert.equal((await state()).todos.filter(t=>t.title===title).length,1)
    await assert.rejects(todos('add',{title}),/同名待办/)
  }
  mode='unknown'
  const s=await run()
  const relay=s.relays.at(-1)
  assert.equal(relay.status,'paused')
  assert.equal(relay.resume.blocked.code,'missing_proof')
  mode='resume'
  const preview=()=>api('relay/resume-preview',{project,id:relay.id})
  const before=await preview()
  assert.deepEqual(before.routeIssues,[])
  const count=calls.length
  writeFileSync(dshPatch,'model: test-replacement')
  try {
    const changed=await preview()
    assert.deepEqual(changed.routeIssues.map(issue=>issue.agent),['dsh'])
    assert.match(changed.routeIssues[0].message,/桌面补充配置/)
    assert.doesNotMatch(JSON.stringify(changed.routeIssues),/test-replacement|cordis|test-original/)
    await assert.rejects(api('relay/resume',{project,id:relay.id,token:before.token,confirmWrite:true}),/桌面补充配置/)
    assert.equal((await state()).relays.at(-1).status,'paused')
    assert.equal(calls.length,count)
  } finally {
    writeFileSync(dshPatch,'model: test-original')
  }
  const p=await preview()
  assert.deepEqual(p.routeIssues,[])
  await api('relay/resume',{project,id:relay.id,token:p.token,confirmWrite:true})
  assert.equal((await wait()).relays.at(-1).status,'waiting')
  unchanged()
})
for(const scope of ['all','node'])test('stop after first parallel failure: '+scope,async()=>{
  mode='parallel'
  await api('settings',{reworkLimit:1})
  const n=calls.length
  await workflows('run',{id:parallel})
  for(let i=0;i<400;i++){
    const s=await state()
    const step=s.relays.at(-1).steps
    if(step[1].status==='failed' && step[2].status==='running'){
      await api('stop',{project,id:step[2].run,scope})
      break
    }
    await delay(60)
  }
  const s=await wait()
  assert.equal(s.relays.at(-1).status,scope==='all'?'interrupted':'paused')
  assert.equal(calls.length,n+3)
  unchanged()
})

test('batched review forks one snapshot, retires the old decision and requires two new test runs',async()=>{
  mode='before-notes'
  const original=(await run(parallel)).relays.at(-1)
  const id=original.id
  const review=await api('relay/review',{project,id})
  const file=await api('relay/review',{project,id,file:0,token:review.token,pageAt:0})
  const notes=Object.entries(file.anchors).map(([row,anchor])=>({file:0,row:Number(row),text:anchor.removed?'意见一':'意见二'}))
  assert.equal(notes.length,2)
  const revise=opts=>api('relay/revise',{project,id,token:review.token,notes,...opts})
  const n=calls.length
  await assert.rejects(revise({token:'stale'}),/快照/)
  await assert.rejects(revise({project:999999}))
  await assert.rejects(revise({notes:[...notes,{file:0,row:0,text:'invalid'}]}),/代码行/)
  const path=join(review.directory,'demo.txt')
  writeFileSync(path,'unexpected\n')
  await assert.rejects(revise({}),/快照不一致/)
  writeFileSync(path,'before-notes\n')
  assert.equal(calls.length,n)
  mode='after-notes'
  const {batch}=await revise({})
  await assert.rejects(revise({}))
  const revised=(await wait()).relays.at(-1)
  assert.equal(revised.id,batch)
  assert.equal(revised.status,'waiting')
  const rerun=calls.slice(n)
  assert.deepEqual(rerun.map(r=>r.agent),['codex','dsh','antigravity'])
  assert.ok(rerun.slice(1).every(r=>r.verifyTests))
  assert.match(rerun[0].prompt,/意见一.*\n.*意见二/)
  assert.equal(new Set(rerun.map(r=>r.cwd)).size,3)
  assert.ok(rerun.every(r=>!r.original && r.cwd!==review.directory))
  const previous=await api('relay/review',{project,id})
  assert.equal(previous.revision.child,batch)
  assert.equal(previous.canRevise,false)
  await assert.rejects(revise({}),/等待确认/)
  await assert.rejects(decision(id,true),/已处理/)
  await assert.rejects(api('relay/decision',{project,id:batch,accept:true,token:review.token}),/先打开/)
  const latest=await api('relay/review',{project,id:batch})
  assert.equal(latest.feedback.parent,id)
  assert.equal(latest.feedback.tree,review.parallelTree)
  assert.notEqual(latest.parallelTree,review.parallelTree)
  assert.equal(latest.runs.filter(r=>r.workspace?.tree===latest.parallelTree && r.tests==='passed').length,2)
  assert.equal(readFileSync(path,'utf8').trim(),'before-notes')
  unchanged()
})

test('parallel exhaustion, merged evidence, copy before and after application',async()=>{
  mode='both'
  await api('settings',{reworkLimit:1})
  const failed=await run(parallel)
  assert.equal(failed.relays.at(-1).status,'failed')
  assert.equal(failed.relays.at(-1).attempt,1)
  const merged=s=>s.todos.filter(t=>t.title.includes('DSH 和 Antigravity'))
  assert.equal(merged(await state()).length,1)
  const todo=merged(failed)[0]
  mode='resume'
  const resumed=await resume(todo.id)
  assert.match(calls.at(-3).prompt,/dsh failure log/)
  assert.match(calls.at(-3).prompt,/antigravity failure log/)
  const waiting=resumed.relays.at(-1)
  assert.equal(waiting.status,'waiting')
  const dirs=new Set(calls.slice(-3).map(r=>r.cwd))
  assert.equal(dirs.size,3)
  const copy=async relay=>{
    const template=await workflows('copy',{id:relay.id})
    assert.equal(template.isolated,true)
    assert.equal(template.human,true)
    assert.equal(template.parallel,true)
    assert.equal(template.workspace,undefined)
    assert.deepEqual(template.canvas.parallel,['test1','test2'])
    const list=await workflows('save',{...template,name:'copy'})
    const fresh=await run(list[0].id)
    assert.equal(fresh.relays.at(-1).status,'waiting')
    const review=await api('relay/review',{project,id:fresh.relays.at(-1).id})
    assert.ok(review.parallelTree)
    assert.equal(review.runs.filter(r=>r.workspace?.tree===review.parallelTree).length,2)
    for(const r of calls.slice(-3)){
      assert.ok(!dirs.has(r.cwd)&&!r.original)
      dirs.add(r.cwd)
    }
  }
  await copy(failed.relays.at(-1))
  await copy(waiting)
  unchanged()
  const initial=await api('relay/review',{project,id:waiting.id})
  const info=(action,extra)=>api('relay/review-tools',{project,id:waiting.id,token:initial.token,action,...extra})
  assert.ok(initial.alternatives.some(x=>x.id!==waiting.id&&x.status==='waiting'))
  assert.ok(initial.sources[0].some(r=>r.agent==='codex'&&r.basis==='snapshot'))
  await assert.rejects(info('read',{project:999999,file:0,checked:true}))
  await assert.rejects(info('read',{file:0,checked:true,token:'stale'}),/快照/)
  await info('read',{file:0,checked:true})
  assert.deepEqual((await api('relay/review',{project,id:waiting.id})).read,[0])
  assert.deepEqual((await api('relay/review',{project,id:initial.alternatives[0].id})).read,[])
  await assert.rejects(info('preview-undo'),/没有可撤销/)
  await decision(waiting.id,true)
  assert.equal(merged(await state())[0].state,'done')
  assert.equal(readFileSync(join(repo,'demo.txt'),'utf8').trim(),'resume')
  await copy(waiting)
  const rows=await api('storage')
  const eligible=rows.filter(r=>!r.reason)
  assert.equal(eligible.length,2)
  const protectedItem=rows.find(r=>r.reason==='等待确认')
  await assert.rejects(api('storage',{...protectedItem,confirm:true}),/保护/)
  const reviewer=eligible[0]
  await api('storage',{...reviewer,confirm:true})
  assert.ok(!(await api('storage')).some(r=>r.id===reviewer.id))
  const recorded=readFileSync(join(repo,'demo.txt'))
  const previewUndo=await info('preview-undo')
  assert.ok(previewUndo.ticket)
  await assert.rejects(info('undo',{ticket:'wrong'}),/撤销范围/)
  writeFileSync(join(repo,'demo.txt'),'user')
  await assert.rejects(info('undo',{ticket:previewUndo.ticket}),/已变化/)
  assert.ok((await info('preview-undo')).blocked)
  assert.equal(readFileSync(join(repo,'demo.txt'),'utf8'),'user')
  writeFileSync(join(repo,'demo.txt'),recorded)
  assert.equal((await info('undo',{ticket:(await info('preview-undo')).ticket})).exact,true)
  assert.ok((await api('relay/review',{project,id:waiting.id})).application.undone)
  await assert.rejects(info('preview-undo'),/没有可撤销/)
  unchanged()
  assert.equal(git('diff','--cached'),index)
})

test('pinned and omitted tasks, cross-agent memory provenance, conflicts and retirement',async()=>{
  mode='memory'
  const title='切换项目后保留草稿'
  await todos('add',{title})
  const oldest=(await state()).todos.find(t=>t.title===title)
  await todos('pin',{id:oldest.id,pinned:true})
  for(let i=0;i<55;i++) await todos('add',{title:'检查事项 '+i})
  const ctx=async message=>JSON.parse((await api('preview',{project,message,mode:'review'})).context)
  const entry=(await ctx('@Claude 继续推进当前项目')).find(row=>row.openTodos)
  assert.ok(entry.openTodos.some(t=>t.id===oldest.id))
  assert.equal(entry.omittedTodos,(await state()).todos.filter(t=>t.state==='open').length-50)
  await todos('pin',{id:oldest.id,pinned:false})
  assert.ok((await ctx('@Claude 继续待办 #'+oldest.id)).find(row=>row.openTodos).openTodos.some(t=>t.id===oldest.id))
  const memory=(action,data)=>api('project-memory',{project,action,...data})
  const create=async text=>(await memory('create',{text,sources:[{kind:'todo',id:oldest.id}]})).find(r=>r.text===text)
  const first=await create('草稿备份保留 7 天')
  cited=first.id
  await memory('accept',{id:cited})
  const conflict=await create('草稿备份保留 3 天')
  assert.deepEqual(conflict.conflicts,[cited])
  await memory('reject',{id:conflict.id})
  for(const message of ['@Codex 草稿备份如何保留','@Claude 查阅草稿保留多久']){
    await api('run',{project,message,mode:'review'})
    const run=(await wait()).runs.at(-1)
    assert.deepEqual(run.report.memoryUsage,{sent:[cited],reported:[cited]})
    const hit=JSON.parse(run.context).find(row=>row.retrievedMemory).retrievedMemory.find(r=>r.kind==='memory')
    assert.deepEqual(hit.sources,[{kind:'todo',id:oldest.id,status:'open',revision:0}])
  }
  const hits=async message=>(await ctx(message)).flatMap(row=>row.retrievedMemory||[]).filter(r=>r.kind==='memory')
  assert.deepEqual(await hits('@Codex 彩虹独角兽'),[])
  await todos('delete',{id:oldest.id})
  assert.deepEqual(await hits('@Claude 草稿备份如何保留'),[])
})

test('local check skips an open todo but reappears after a rapid complete and reopen',async()=>{
  mode='revision'
  const cwd=join(root,'followup-revisions')
  mkdirSync(cwd)
  const {id:project}=await api('projects',{cwd})
  const read=()=>api('state?project='+project)
  const todo=(action,data)=>api('todo',{project,action,...data})
  const run=async message=>{
    const {id}=await api('run',{project,message,mode:'review'})
    for(let i=0;i<100;i++){
      const row=(await read()).runs.find(r=>r.id===id)
      if(row?.status==='done')return id
      await delay(30)
    }
    throw Error('check did not finish')
  }
  const suggestion=async run=>(await api('suggestion',{project,run})).suggestion
  await todo('add',{title:'等待核对简报'})
  const {id}= (await read()).todos[0]
  await todo('pin',{id,pinned:true})
  const draft=await suggestion(await run('@Codex 核对进度'))
  assert.ok(draft.local && draft.text.includes('待办 #'+id+' '))
  const check=await run(draft.text)
  assert.equal(await suggestion(check),null)
  const before=(await read()).todos[0]
  assert.equal(before.state,'open')
  await todo('complete',{id})
  await todo('reopen',{id})
  const reopened=(await read()).todos[0]
  assert.equal(reopened.state,'open')
  assert.equal(reopened.revision,before.revision+2)
  assert.equal((await suggestion(check)).text,draft.text)
  await todo('delete',{id})
  assert.equal(await suggestion(check),null)
})

test('source changes refresh agent sessions and filter paraphrases from recall, summaries and handoffs',async()=>{
  mode='revision'
  const cwd=join(root,'versions')
  mkdirSync(cwd)
  const {id:project}=await api('projects',{cwd})
  const read=()=>api('state?project='+project)
  const todo=(action,data)=>api('todo',{project,action,...data})
  const memo=(action,data)=>api('project-memory',{project,action,...data})
  const message='@Codex 草稿备份多久自动归档'
  const preview=(extra={})=>api('preview',{project,message,mode:'review',...extra})
  const run=async(text=message,thread)=>{
    const {id}=await api('run',{project,message:text,mode:'review',thread})
    for(let i=0;i<100;i++){
      const row=(await read()).runs.find(r=>r.id===id)
      if(row?.status==='done') return row
      await delay(30)
    }
    throw Error('test run failed')
  }
  await todo('add',{title:'确认归档天数'})
  const {id}= (await read()).todos[0]
  const [entry]=await memo('create',{text:'草稿备份保存 17 天后自动归档',sources:[{kind:'todo',id}]})
  await memo('accept',{id:entry.id})
  await run('@Claude 柑橘颜色')
  const first=await run()
  assert.match(first.output,/第十七天/)
  assert.match((await run(message,first.id)).output,/复用会话/)
  await api('history',{project,action:'summarize'})
  await todo('complete',{id})
  const closed=await run(message,first.id)
  assert.equal(closed.thread,first.id)
  assert.doesNotMatch(closed.output,/复用会话/)
  const parts=JSON.parse(closed.context)
  assert.deepEqual(parts.flatMap(x=>x.retrievedMemory||[]).find(x=>x.kind==='memory').sources,
    [{kind:'todo',id,status:'done',revision:1}])
  assert.doesNotMatch(closed.context,/第十七天/)
  assert.match(closed.context,/另一个独立结论/)
  const [newer]=await memo('revise',{id:entry.id,text:'草稿备份保存 23 天后自动归档'})
  await memo('accept',{id:newer.id})
  const changed=await preview()
  assert.match(changed.context,/23 天/)
  assert.doesNotMatch(changed.context,/17 天|第十七天/)
  const handoff=await preview({handoff:first.id})
  assert.ok(handoff.report?.summary)
  assert.doesNotMatch(JSON.stringify(handoff),/17 天|第十七天/)
  const exact=await preview({message:'@Claude 查看运行 #'+closed.id})
  assert.match(exact.context,/retrievalNotices/)
  assert.doesNotMatch(exact.context,/第十七天/)
  await todo('reopen',{id})
  const reopened=JSON.parse((await preview()).context).flatMap(x=>x.retrievedMemory||[]).find(x=>x.kind==='memory')
  assert.deepEqual(reopened.sources,[{kind:'todo',id,status:'open',revision:2}])
  await todo('delete',{id})
  assert.doesNotMatch((await preview()).context,/17 天|23 天|第十七天/)
  assert.match((await api('history?project='+project)).summaries[0].summary,/第十七天/)
  assert.match((await read()).runs.find(r=>r.id===first.id).output,/第十七天/)
  const fresh=await run()
  assert.notEqual(fresh.thread,first.id)
  assert.match((await run(message,fresh.id)).output,/复用会话/)
  assert.doesNotMatch((await run()).output,/复用会话/)
})

test('review disagreement needs a separate decision scoped to the final Git snapshot',async()=>{
  mode='disputed'
  const result=(await run(parallel)).relays.at(-1)
  assert.equal(result.status,'waiting')
  const id=result.id
  const before=readFileSync(join(repo,'demo.txt'),'utf8')
  const review=await api('relay/review',{project,id})
  assert.match(review.arbitration.title,/不一致/)
  assert.equal(review.runs.filter(r=>r.tests==='passed').length,2)
  await assert.rejects(decision(id,true),/意见不一致/)
  const args={project,id,token:review.token,snapshot:review.arbitration.snapshot,note:'isolated test only',confirm:true}
  await assert.rejects(api('relay/resolve',{...args,snapshot:'stale'}),/已变化/)
  await assert.rejects(api('relay/resolve',{...args,note:' '}),/理由/)
  await api('relay/resolve',args)
  await assert.rejects(api('relay/resolve',args),/已变化/)
  assert.equal((await api('relay/review',{project,id})).arbitration.resolution.note,args.note)
  assert.equal((await state()).relays.at(-1).status,'waiting')
  assert.equal(readFileSync(join(repo,'demo.txt'),'utf8'),before)
})

test('three provider failures stop new requests and recovery requires a successful explicit probe',async()=>{
  mode='fault'
  const start=calls.length
  const send=async()=>{
    await api('run',{project,message:'@Codex 只读检查连接',mode:'review'})
    return (await wait()).runs.at(-1)
  }
  for(let i=0;i<3;i++)assert.equal((await send()).status,'failed')
  assert.match((await send()).error,/暂停后续请求/)
  assert.equal(calls.length-start,3)
  const sibling=join(root,'other-repo')
  mkdirSync(sibling)
  const {id:other}=await api('projects',{cwd:sibling})
  await api('run',{project:other,message:'@Codex 检查另一个项目',mode:'review'})
  const row=(await api('state?project='+other)).runs.at(-1)
  assert.match(row.error,/暂停后续请求/)
  assert.equal(calls.length-start,3)
  const probe=async()=>(await api('agents/verify',{agent:'codex',project})).find(row=>row.agent==='codex')
  assert.equal((await probe()).connection.paused,true)
  assert.match((await send()).error,/暂停后续请求/)
  assert.equal(calls.length-start,4)
  mode='probe'
  assert.equal((await probe()).connection.status,'verified')
  assert.equal((await send()).status,'done')
  assert.equal(calls.length-start,6)
})

test('Codex sync respects user reopen, deletion and test evidence even on a delayed batch',async()=>{
  const cwd=join(root,'plugin-sync')
  mkdirSync(cwd)
  const {id:project}=await api('projects',{cwd})
  const identity=createHash('sha256').update(data.toUpperCase()).digest('hex')
  const change=(action,params={})=>api('codex-todos',{project,cwd,identity,action,...params})
  const sync=(changes,extra={})=>change('sync',{thread:'sample',turn:'test',syncVersion:2,changes,...extra})
  const list=async()=>(await api('state?project='+project)).todos
  const item={title:'保留证据',source:'确认保留证据'}
  await assert.rejects(sync([item],{syncVersion:undefined}),/旧版/)
  await assert.rejects(sync([item],{cwd:repo}),/项目或工作台/)
  await sync([item])
  const {title,id}= (await list())[0]
  const mark={id,title,previous:'open',revision:0}
  await change('complete',mark)
  await change('reopen',{...mark,previous:'done',revision:1})
  const late={id,revision:0,evidence:'原来的完成说明'}
  await assert.rejects(change('delete',mark),/待办已变化/)
  await assert.rejects(sync([{title:'应回滚',source:'旧轮次'},late]),/待办已变化/)
  assert.deepEqual((await list()).map(row=>[row.id,row.state]),[[id,'open']])
  await sync([{...late,revision:2,evidence:'已提交最新证据'}])
  assert.match((await list())[0].evidence,/最新证据/)
  await change('delete',{...mark,previous:'done',revision:3})
  await sync([item])
  assert.equal((await list()).length,0)
  await change('add',{title:item.title})
  await assert.rejects(sync([late]),/待办已变化/)
  await sync([{title:'运行完整单测',source:'重新测试'}])
  const test=(await list()).find(row=>row.title==='运行完整单测')
  await assert.rejects(sync([{id:test.id,revision:0,evidence:'已跑完'}]),/工作台留证/)
  assert.ok((await list()).every(row=>row.state==='open'))
})

test('Grok routine checks the original project inputs at approval and at handoff without a desktop app',async()=>{
  const cwd=join(root,'grok')
  mkdirSync(cwd)
  const {id:project}=await api('projects',{cwd})
  const read=()=>api('state?project='+project)
  const launch=async(text='草稿备份多久自动归档')=>{
    const {id}=await api('run',{project,message:'@GrokBot '+text,mode:'review'})
    const action=(action,args)=>api('grokbot',{project,id,action,...args})
    const plan=await action('preview-routine')
    return {id,plan,action,send:()=>action('send-routine',{approval:plan.approval})}
  }
  const status=async job=>(await read()).runs.find(row=>row.id===job.id)
  const saved=(action,data)=>api('project-memory',{project,action,...data})
  const [item]=await saved('create',{text:'草稿备份保存 17 天后自动归档',sources:[]})
  await saved('accept',{id:item.id})
  const draft=await launch()
  assert.equal((await status(draft)).grokDesktop,false)
  assert.match(draft.plan.task,/17 天/)
  await assert.rejects(draft.action('open'),/桌面应用/)
  await saved('delete',{id:item.id})
  await assert.rejects(draft.send(),/交接依据已变化/)
  assert.equal((await status(draft)).status,'failed')

  const todo=(action,data)=>api('todo',{project,action,...data})
  await todo('add',{title:'仅此项目的待办'})
  const source=(await read()).todos[0].id
  const next=await launch()
  assert.match(next.plan.task,/仅此项目的待办/)
  await todo('delete',{id:source})
  await assert.rejects(next.action('preview-routine'),/交接依据已变化/)
  const before=await launch()
  await api('constraints',{project,action:'add',text:'保持原始文案'})
  await assert.rejects(before.action('result',{output:'old manual reply'}),/交接依据已变化/)
  assert.equal(sent.length,0)

  const pin=decisions=>api('history',{project,action:'pin',decisions,files:''})
  await pin('原决定')
  const received=async job=>{
    const index=sent.length
    await job.send()
    for(let i=0;i<100 && !sent[index];i++)await delay(20)
    assert.equal(sent[index].task,job.plan.task)
    for(let i=0;i<100 && !(await status(job)).progress?.includes('等待执行回传');i++)await delay(20)
    assert.match((await status(job)).progress,/等待执行回传/)
    return sent[index].delivery
  }
  const reply=async(delivery,sequence,state,message)=>{
    const response=await fetch(url+'/api/events/grokbot',{method:'POST',
      headers:{'content-type':'application/json',authorization:'Bearer '+grokReturnKey},
      body:JSON.stringify({delivery,sequence,state,message})})
    assert.equal(response.status,200)
  }
  const inFlight=await launch('检查决定 → @Codex 不应执行')
  const callCount=calls.length
  const delivery=await received(inFlight)
  await reply(delivery,1,'running','核对中')
  await pin('取消原决定')
  await reply(delivery,2,'done','expired-reply')
  const rejected=await status(inFlight)
  assert.equal(rejected.status,'failed')
  assert.match(rejected.error,/回传内容未采用/)
  assert.doesNotMatch(JSON.stringify(rejected),/expired-reply/)
  assert.equal((await read()).relays.at(-1).status,'failed')
  assert.equal(calls.length,callCount)

  const valid=await launch()
  const other=join(root,'grok-other')
  mkdirSync(other)
  const different=await api('projects',{cwd:other})
  await api('constraints',{project:different.id,action:'add',text:'不相关的项目'})
  await todo('add',{title:'新待办没有进入草稿'})
  const current=await received(valid)
  await reply(current,1,'done','valid result')
  for(let i=0;i<100 && (await status(valid)).status==='running';i++)await delay(20)
  assert.equal((await status(valid)).output,'valid result')
  assert.equal(sent.length,2)
})

test('a DSH profile change invalidates the canvas approval, mobile preview and handoff before dispatch',async()=>{
  mode='revision'
  const cwd=join(root,'dsh-route-gate')
  mkdirSync(cwd)
  const cmd=(...args)=>execFileSync('git',['-C',cwd,...args],{windowsHide:true,stdio:'pipe'})
  cmd('init','--quiet')
  cmd('-c','user.name=QA','-c','user.email=qa@example.invalid','commit','--allow-empty','-m','initial')
  const {id:project}=await api('projects',{cwd})
  const workflow=(action,data)=>api('workflows',{action,project,...data})
  const steps=[{agent:'flow',op:'approval',prompt:'确认审核人'},{agent:'dsh',task:'复核变动'}]
  const canvas={entry:'s0',start:{x:20,y:40},end:{x:980,y:40},inputs:{name:'QA'},
    nodes:steps.map((n,i)=>({...n,id:'s'+i,pass:i===0?'s1':'end',fail:null,mode:'review',x:240+320*i,y:50}))}
  const [gate]=await workflow('save',{name:'DSH 审批',human:false,isolated:false,canvas})
  const plan=await workflow('save',{name:'mobile',human:true,isolated:true,mode:'write',message:'@Codex 改代码 → @DSH 审查'})
  const template=plan.find(item=>item.name==='mobile').id
  const mobile=()=>api('companion',{action:'preview',project,template})
  const preview=await mobile()
  const send=async(data)=>{
    const {id}=await api('run',{project,mode:'review',...data})
    for(let i=0;i<160;i++){
      const row=(await api('state?project='+project)).runs.find(r=>r.id===id)
      if(row?.status==='done')return row
      await delay(30)
    }
    throw Error('Agent timeout')
  }
  const source=await send({message:'@DSH 核对资料'})
  const task={project,message:'@DSH 接着核对',mode:'review',handoff:source.id}
  const handoff=await api('preview',task)
  const {batch}=await workflow('run',{id:gate.id})
  const detail=async()=>{
    for(let i=0;i<100;i++){
      const row=await api('relay/rounds?project='+project+'&id='+batch)
      if(row.status!=='running')return row
      await delay(40)
    }
    throw Error('Flow timeout')
  }
  const paused=await detail()
  assert.equal(paused.status,'paused')
  const approve=()=>api('flow/decision',{project,id:batch,token:paused.resume.token,accept:true})
  const count=calls.length
  writeFileSync(dshPatch,'model: test-replacement')
  try {
    assert.notEqual((await mobile()).version,preview.version)
    await assert.rejects(api('companion',{action:'open',project,template,version:preview.version,confirm:true,address:'127.0.0.1'}),/重新预览/)
    assert.equal((await api('companion',{action:'info',project})).enabled,false)
    await assert.rejects(approve(),/桌面补充配置/)
    const waiting=await detail()
    assert.equal(waiting.status,'paused')
    assert.equal(waiting.resume.token,paused.resume.token)
    await assert.rejects(api('run',{...task,previewToken:handoff.token}),/核对最新预览/)
    assert.equal(calls.length,count)
    assert.doesNotMatch((await send({message:'@DSH 核对资料'})).output,/复用会话/)
  }finally{writeFileSync(dshPatch,'model: test-original')}
  assert.equal((await mobile()).version,preview.version)
  await approve()
  assert.equal((await detail()).status,'done')
  assert.equal(calls.length,count+2)
  assert.equal(calls.at(-1).agent,'dsh')
})

test('knowledge changes stop pending delivery and prevent export of superseded reports',async()=>{
  const doc=(action,fields)=>api('scheduled-reports',{project,action,...fields})
  const query='weekly-sample'
  const ref=await doc('save-document',{title:query,body:'original evidence'})
  const node=(op,extra)=>({agent:'flow',mode:'review',op,fail:null,...extra})
  const canvas=nodes=>({start:{x:20,y:40},end:{x:980,y:40},entry:'s0',inputs:{count:5},
    nodes:nodes.map((n,i)=>({x:200+i*220,y:45,id:'s'+i,pass:i===nodes.length-1?'end':'s'+(i+1),...n}))})
  const save=async(name,nodes)=>(await workflows('save',{name,canvas:canvas(nodes),human:false,isolated:false})).find(r=>r.name===name).id
  const send=await save('approval test',[
    node('knowledge',{query,bind:'refs'}),
    node('webhook',{url:'http://127.0.0.1:1/unused',value:'{{refs.output}}'})])
  const {batch}=await workflows('run',{id:send})
  const rounds=async id=>{
    for(let i=0;i<100;i++){
      const r=await api('relay/rounds?project='+project+'&id='+id)
      if(r.status!=='running')return r
      await delay(50)
    }
    throw Error('flow timeout')
  }
  const paused=await rounds(batch)
  assert.equal(paused.status,'paused')
  const decide=(row,accept)=>api('flow/decision',{project,id:row.id,token:row.resume.token,accept})
  await doc('save-document',{...ref,title:query,body:'new evidence'})
  await assert.rejects(decide(paused,true),/知识库资料/)
  assert.equal((await rounds(batch)).status,'paused')
  await decide(paused,false)
  assert.equal((await rounds(batch)).status,'rejected')
  const id=await save('publication test',[node('report',{query,title:'sample',value:'{{input}}'})])
  const manage=(action,fields)=>api('flow/publication',{project,id,action,...fields})
  const {version}=await manage('status')
  const published=await manage('publish',{version})
  try {
    assert.equal(new URL(published.url).origin,url)
    const headers={authorization:'Bearer '+published.key,'content-type':'application/json'}
    const response=await fetch(published.url,{method:'POST',headers,body:'{"count":1}'})
    assert.equal(response.status,202)
    const job=await response.json()
    assert.equal(new URL(job.poll).origin,url)
    const get=()=>fetch(job.poll,{headers})
    await decide(await rounds(job.batch),true)
    assert.equal((await rounds(job.batch)).status,'done')
    await doc('save-document',{title:'unrelated',body:'other evidence'})
    const result=await (await get()).json()
    assert.match(result.output.report,/new evidence/)
    assert.doesNotMatch(JSON.stringify(result),/original evidence|documents/)
    await doc('remove-document',ref)
    const denied=await get()
    assert.equal(denied.status,409)
    assert.doesNotMatch(await denied.text(),/new evidence/)
  }finally{await manage('revoke',{publication:published.publication})}
})

test('manual image gates bind original bytes to one project and receipt, never to plain approvals',async()=>{
  const dir=join(root,'image-tasks')
  mkdirSync(dir)
  const {id:owner}=await api('projects',{cwd:dir})
  const logo=readFileSync(new URL('./assets/relay-logo.png',import.meta.url))
  const hash=createHash('sha256').update(logo).digest('hex')
  const details=async batch=>{
    for(let i=0;i<100;i++) {
      const row=await api('relay/rounds?project='+owner+'&id='+batch)
      if(row.status!=='running')return row
      await delay(40)
    }
    throw Error('Flow timeout')
  }
  const upload=(row,body=logo,p=owner,token=row.resume.token,origin=url)=>
    fetch(url+'/api/flow/image?project='+p+'&id='+row.id,{method:'POST',body,headers:{'x-workbench':'1',origin,'x-flow-token':token}})
  const download=(p,run)=>fetch(url+'/api/flow/image?project='+p+'&run='+run)
  const decide=(row,accept)=>api('flow/decision',{project:owner,id:row.id,token:row.resume.token,accept})
  await assert.rejects(api('flow/image-task',{project:owner,prompt:'   '}),/提示词/)
  const chat=await details((await api('flow/image-task',{project:owner,prompt:'原样 {{not.a.variable}}'})).batch)
  assert.equal(chat.resume.gate.prompt,'原样 {{not.a.variable}}')
  assert.equal(chat.resume.gate.image,true)
  await assert.rejects(decide(chat,true),/图片/)
  await decide(chat,false)
  assert.equal((await details(chat.id)).status,'rejected')
  assert.equal((await upload(chat)).ok,false)
  assert.equal((await download(owner,chat.resume.gate.run)).status,404)
  const steps=[{op:'approval',prompt:'确认继续'},{op:'image',prompt:'画一张 {{input.name}}',bind:'照片'},{op:'value',value:'{{照片.output.sha256}}'}]
  const canvas={entry:'s0',start:{x:20,y:40},end:{x:1250,y:40},inputs:{name:'风景照'},
    nodes:steps.map((n,i)=>({...n,id:'s'+i,pass:i===2?'end':'s'+(i+1),agent:'flow',fail:null,mode:'review',x:240+320*i,y:50}))}
  const [template]=await api('workflows',{project:owner,action:'save',name:'图片接力',human:false,isolated:false,canvas})
  const {batch}=await api('workflows',{project:owner,action:'run',id:template.id})
  const approval=await details(batch)
  assert.equal((await upload(approval)).ok,false)
  await decide(approval,true)
  const gate=await details(batch)
  const run=gate.resume.gate.run
  assert.equal(gate.resume.gate.prompt,'画一张 风景照')
  assert.equal((await upload(gate,logo,owner,gate.resume.token,'https://example.invalid')).status,403)
  assert.equal((await upload(gate,logo,project)).ok,false)
  assert.equal((await upload(gate,logo,owner,approval.resume.token)).ok,false)
  for(const bad of [Buffer.from('<svg onload="javascript:alert(1)"></svg>'),logo.subarray(0,logo.length-2),Buffer.concat([logo,Buffer.from('extra')])]) {
    assert.equal((await upload(gate,bad)).ok,false)
  }
  assert.equal((await details(batch)).resume.token,gate.resume.token)
  assert.equal((await download(owner,run)).status,404)
  assert.equal((await upload(gate)).ok,true)
  const done=await details(batch)
  assert.equal(done.status,'done')
  const [,image,next]=done.rounds[0].runs
  assert.equal(image.flowNode.output.sha256,hash)
  assert.equal(image.flowNode.output.run,run)
  assert.equal(next.flowNode.output,hash)
  assert.equal((await upload(gate)).ok,false)
  assert.equal((await download(project,run)).status,404)
  const response=await download(owner,run)
  assert.equal(response.headers.get('content-type'),'image/png')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),logo)
  assert.ok(!JSON.stringify(done).includes(logo.toString('base64')))
})
