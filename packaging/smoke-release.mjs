import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,mkdirSync,realpathSync,writeFileSync,copyFileSync,existsSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawn,execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {createConnection,createServer} from 'node:net'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {hash,fileHash} from '../release-channel.mjs'

import {cleanAgentEnvironment,verifyInstalledAgents} from './installed-agents.mjs'

const realAgents=process.argv[4]==='--installed-agents'
const betaInstall=process.argv[4]==='--beta-cycle'
const [folder,commit,previousFolder,previousCommit]=process.argv.slice(2,realAgents||betaInstall?4:undefined)
function build(directory,revision){
  const exe=resolve(directory,'RelayWorkbench.exe')
  const manifest=JSON.parse(readFileSync(resolve(directory,'release.json'),'utf8'))
  assert.equal(manifest.portable,true)
  assert.equal(manifest.commit,revision)
  assert.match(revision,/^[a-f0-9]{40}$/)
  assert.equal(fileHash(exe),manifest.sha256)
  assert.match(manifest.bundle,/^[a-f0-9]{64}$/)
  return {manifest,exe,commit:revision}
}
const current=build(folder,commit)
const initial=betaInstall?build(process.argv[5],commit):previousFolder?build(previousFolder,previousCommit):current
const installPath=betaInstall&&join(process.env.LOCALAPPDATA,'Programs','RelayWorkbenchBeta','RelayWorkbench.exe')
if(betaInstall){
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted','Installer tests require a disposable Windows runner')
  assert.match(initial.manifest.version,/-beta\.[0-9]+$/)
  assert.match(current.manifest.version,/-beta\.[0-9]+$/)
  assert.equal(existsSync(installPath),false)
  assert.equal(existsSync(join(process.env.LOCALAPPDATA,'RelayWorkbenchBeta')),false)
}
const listener=createServer().listen(0,'127.0.0.1')
await once(listener,'listening')
const port=betaInstall?'18739':String(listener.address().port)
await new Promise(r=>listener.close(r))
const origin='http://127.0.0.1:'+port
// The .NET launcher expands 8.3 names before hashing its data directory.
const data=mkdtempSync(join(realpathSync.native(tmpdir()),'relay-desktop-smoke-'))
const identity=hash(resolve(betaInstall?join(process.env.LOCALAPPDATA,'RelayWorkbenchBeta','data'):data).toUpperCase())
const cwd=join(data,'sample')
mkdirSync(cwd)
async function api(path,input){
  const response=await fetch(origin+'/api/'+path,input?{method:'POST',headers:{origin,'x-workbench':'1','content-type':'application/json'},body:JSON.stringify(input)}:{})
  const body=await response.json()
  assert.ok(response.ok,path+' · '+body.error)
  return body
}
// Fixture executables never contact providers or reuse desktop account settings.
const fixture=fileURLToPath(new URL('./fixture-agent.mjs',import.meta.url))
const env=realAgents?cleanAgentEnvironment(data,port):{...process.env,WORKBENCH_DATA:data,WORKBENCH_PORT:port,WORKBENCH_CC_SWITCH_DB:join(data,'empty.db'),
  WORKBENCH_CODEX:fixture,WORKBENCH_CLAUDE:fixture,WORKBENCH_AGY:fixture,WORKBENCH_DSH:fixture,
  WORKBENCH_GROKBOT:join(data,'absent.exe'),CODEX_HOME:join(data,'codex'),CLAUDE_CONFIG_DIR:join(data,'claude'),
  DSH_HOME:join(data,'dsh'),HOME:data}
if(betaInstall){delete env.WORKBENCH_PORT;delete env.WORKBENCH_DATA}
let running
async function boot(target,reopen=false){
  running=target
  const {exe,commit,manifest}=target
  // The server outlives its launcher. Captured pipes would remain open until server shutdown.
  const launcher=spawn(reopen?installPath:exe,betaInstall&&!reopen?['--install','--no-open']:['--no-open'],
    {windowsHide:true,stdio:'ignore',cwd:data,timeout:120000,env})
  assert.equal((await once(launcher,'exit'))[0],0)
  if(betaInstall)assert.equal(fileHash(installPath),manifest.sha256)
  const response=await fetch(origin+'/api/instance')
  assert.equal(response.headers.get('x-relay-data'),identity)
  const service=await response.json()
  assert.equal(service.bundle,manifest.bundle)
  assert.equal(service.sourceVersion,commit)
  const manager=await api('release')
  assert.equal(manager.enabled,true)
  assert.equal(manager.automatic,false)
  assert.equal(manager.version,manifest.version)
}
async function stop(){
  const {manifest}=running
  const response=await fetch(origin+'/api/instance').catch(()=>null)
  if(!response)return
  assert.equal(response.headers.get('x-relay-data'),identity)
  assert.equal(response.headers.get('x-relay-bundle'),manifest.bundle)
  await api('upgrade',{bundle:manifest.bundle,identity})
  for(let i=0;i<60;i++){
    await delay(200)
    if(!await fetch(origin+'/api/instance').catch(()=>null))return
  }
  throw Error('Service did not stop')
}
function sampleProject(){
  const git=(...args)=>execFileSync('git',args,{env,cwd,windowsHide:true,stdio:'pipe'})
  git('init','-q')
  writeFileSync(join(cwd,'fixture.mjs'),'export default 0\n')
  writeFileSync(join(cwd,'fixture.test.mjs'),"import test from 'node:test';import assert from 'node:assert/strict';import value from './fixture.mjs';test('fixture smoke',()=>assert.equal(value,1))\n")
  git('add','.')
  git('-c','user.name=Relay Test','-c','user.email=fixture@example.test','commit','-qm','Smoke')
}
async function smokeRelay(project){
  const agentRows=betaInstall||running===current ? await api('agents') : await api('agents/scan',{})
  for(const name of ['codex','claude','dsh','antigravity']){
    const row=agentRows.find(r=>r.agent===name)
    assert.equal(row.status,'configured')
    assert.equal(row.version,'0.0.1-fixture')
    assert.equal(realpathSync.native(row.file),realpathSync.native(fixture))
  }
  const nodes=['codex','claude','localtest'].map((agent,i)=>({
    id:'n'+i,agent,x:250*(i+1),y:100,mode:i?'review':'write',task:'Offline fixture '+agent,
    ...(i===2?{suite:'node'}:{}),pass:i===2?'end':'n'+(i+1),fail:null,
  }))
  const templates=await api('workflows',{project,action:'save',name:'Portable relay',mode:'write',human:true,isolated:true,
    canvas:{entry:'n0',nodes,start:{x:20,y:100},end:{x:1050,y:100}}})
  const {batch}=await api('workflows',{project,action:'run',id:templates[0].id})
  for(let i=0;i<160;i++){
    await delay(300)
    const state=await api('state?project='+project)
    const row=state.relays.find(r=>r.id===batch)
    if(row.status==='running')continue
    assert.equal(row.status,'waiting',JSON.stringify(state.runs.map(r=>[r.agent,r.status,r.error?.slice(0,125)])))
    return batch
  }
  throw Error('Relay timeout')
}
async function verifyPending(project,id){
  const state=await api('state?project='+project)
  assert.ok(state.todos.some(t=>t.title==='Verify restart'&&t.state==='open'))
  assert.equal(state.relays.find(r=>r.id===id)?.status,'waiting')
  const review=await api('relay/review',{project,id})
  assert.ok(review.runs.some(r=>r.tests==='passed' && r.agent==='localtest'))
  assert.equal(readFileSync(join(cwd,'fixture.mjs'),'utf8').trim(),'export default 0')
  assert.equal(review.files.length,1)
  assert.equal(review.files[0].path,'fixture.mjs')
  assert.match(review.token,/^[a-f0-9]{64}$/)
  return review.token
}

async function verifyFixture(){
  sampleProject()
  await boot(initial)
  const {id:project}=await api('projects',{cwd})
  await api('todo',{project,action:'add',title:'Verify restart'})
  const id=await smokeRelay(project)
  const token=await verifyPending(project,id)
  await stop()
  if(betaInstall){
    await boot(current)
    await api('agents')
    const release=await api('release')
    assert.equal(release.previousHash,initial.manifest.sha256)
    const snapshot=new DatabaseSync(release.backup,{readOnly:true})
    try{
      assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check,'ok')
      assert.equal(snapshot.prepare('SELECT status FROM relay_batches WHERE id=?').get(id).status,'waiting')
    }finally{snapshot.close()}
    assert.equal(await verifyPending(project,id),token)
    await api('todo',{project,action:'add',title:'After beta upgrade'})
    const queued=await api('release',{action:'rollback',confirm:true,sha256:release.previousHash})
    assert.equal(queued.queued,'rollback')
    for(let i=0;i<160;i++){
      if(!await fetch(origin+'/api/instance').catch(()=>null))break
      await delay(500)
    }
    assert.equal(fileHash(installPath),initial.manifest.sha256)
    await boot(initial,true)
    await api('agents')
    assert.equal(await verifyPending(project,id),token)
    assert.ok((await api('state?project='+project)).todos.some(t=>t.title==='After beta upgrade'))
    console.log('Per-user installer, versioned upgrade, database integrity, rollback and retained review OK')
    return
  }
  const file=join(data,'workbench.sqlite'), backup=join(data,'snapshot.sqlite')
  const db=new DatabaseSync(file)
  try { db.prepare('VACUUM INTO ?').run(backup) } finally { db.close() }
  await boot(current)
  assert.equal(await verifyPending(project,id),token)
  await api('todo',{project,action:'add',title:'Only after backup'})
  // Hold a speculative browser connection across shutdown. It must not keep
  // the previous server or database alive when the new build restarts.
  const idle=createConnection({port:Number(port),host:'127.0.0.1'})
  try {
    await once(idle,'connect')
    const closed=new Promise(resolve=>idle.once('close',()=>resolve(true)))
    idle.on('error',()=>{})
    await stop()
    assert.ok(await Promise.race([closed,delay(2000,false,{ref:false})]),'Browser connection retained by old build')
  } finally { idle.destroy() }
  for(const suffix of ['-wal','-shm'])assert.equal(existsSync(file+suffix),false,'Database still open')
  copyFileSync(backup,file)
  await boot(current)
  assert.equal(await verifyPending(project,id),token)
  assert.ok(!(await api('state?project='+project)).todos.some(t=>t.title==='Only after backup'))
  console.log('Portable desktop OK',initial.commit,'to',commit,'fixture scan, simulated CLIs, real node tests, pending review, restored backup')
}

let failure
try {
  if(realAgents) {
    await boot(current)
    await verifyInstalledAgents({data,env,api,restart:async()=>{await stop();await boot(current)}})
  } else await verifyFixture()
}catch(error){
  failure=error
}
try {
  if(running)await stop()
  assert.equal(realpathSync.native(data),data)
  await rm(data,{recursive:true,maxRetries:5,retryDelay:500})
  assert.equal(existsSync(data),false,'Temporary smoke directory was not removed')
}catch(error){
  // A background installation may correctly veto shutdown after a failed check.
  if(failure)throw new AggregateError([failure,error],'Verification and cleanup both failed')
  throw error
}
if(failure)throw failure
