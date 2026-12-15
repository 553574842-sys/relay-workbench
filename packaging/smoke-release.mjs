import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,mkdirSync,rmSync,realpathSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {hash,fileHash} from '../release-channel.mjs'

const [folder,commit]=process.argv.slice(2)
const exe=resolve(folder,'RelayWorkbench.exe')
const manifest=JSON.parse(readFileSync(resolve(folder,'release.json'),'utf8'))
assert.equal(manifest.portable,true)
assert.equal(manifest.commit,commit)
assert.equal(fileHash(exe),manifest.sha256)
assert.match(manifest.bundle,/^[a-f0-9]{64}$/)
const listener=createServer().listen(0,'127.0.0.1')
await once(listener,'listening')
const port=String(listener.address().port)
await new Promise(r=>listener.close(r))
const origin='http://127.0.0.1:'+port
// The .NET launcher expands 8.3 names before hashing its data directory.
const data=mkdtempSync(join(realpathSync.native(tmpdir()),'relay-desktop-smoke-'))
const identity=hash(resolve(data).toUpperCase())
const cwd=join(data,'sample')
mkdirSync(cwd)
async function api(path,input){
  const response=await fetch(origin+'/api/'+path,input?{method:'POST',headers:{origin,'x-workbench':'1','content-type':'application/json'},body:JSON.stringify(input)}:{})
  const body=await response.json()
  assert.ok(response.ok,body.error)
  return body
}
async function boot(){
  // The server outlives its launcher. Captured pipes would remain open until server shutdown.
  const launcher=spawn(exe,['--no-open'],{windowsHide:true,stdio:'ignore',timeout:65000,env:{...process.env,WORKBENCH_DATA:data,WORKBENCH_PORT:port}})
  assert.equal((await once(launcher,'exit'))[0],0)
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
try {
  await boot()
  const {id:project}=await api('projects',{cwd})
  await api('todo',{project,action:'add',title:'Verify restart'})
  await stop()
  await boot()
  assert.ok((await api('state?project='+project)).todos.some(t=>t.title==='Verify restart'&&t.state==='open'))
  console.log('Portable desktop OK',commit,manifest.bundle)
}finally{
  await stop()
  rmSync(data,{recursive:true,maxRetries:5,retryDelay:500})
}
