import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createCompanion} from './companion.mjs'
import {once} from 'node:events'
import {EventEmitter} from 'node:events'

const rows=[{project:2,id:15,status:'running',kind:'relay',stage:1,agents:['codex','private name'],
  cwd:'private folder',title:'private text',reason:'private log'},
  {project:3,id:16,status:'paused',kind:'run',agents:['dsh']}]
async function fixture(t,action){
  let now=Date.now()
  const service=createCompanion({list:()=>rows,now:()=>now})
  t.after(()=>service.close())
  assert.equal(service.active(),false)
  await assert.rejects(service.open({address:'0.0.0.0',project:2}))
  const opts={address:'127.0.0.1',project:2,action}
  const {origin,code}=await service.open(opts)
  await assert.rejects(service.open(opts))
  const post=(path,headers={},body)=>fetch(origin+path,{method:'POST',body,headers:{origin,...headers}})
  async function pair(){
    const response=await post('/pair',{'x-relay-pair':code})
    assert.ok(response.ok)
    const {token}=await response.json()
    return {authorization:'Bearer '+token}
  }
  return {service,post,pair,code,expire:()=>{now+=900001}}
}

test('a paired device sees only the selected project status, no main API or approval capability',async t=>{
  const {service,post,pair,code,expire}=await fixture(t)
  assert.equal((await post('/status')).status,403)
  assert.equal((await post('/pair',{'x-relay-pair':code,origin:'https://unrelated.invalid'})).status,403)
  const headers=await pair()
  assert.equal(service.info().code,null)
  assert.equal((await post('/pair',{'x-relay-pair':code})).status,409)
  for(const path of ['/api/state','/api/approve','/api/relay/decision','/status?project=3','/execute'])
    assert.ok(!(await post(path,headers)).ok)
  assert.equal((await post('/status',headers,'{}')).status,403)
  const result=await (await post('/status',headers)).json()
  assert.deepEqual(result.tasks,[{id:15,status:'running',kind:'relay',stage:2,agents:['codex']}])
  assert.ok(!JSON.stringify(result).includes('private'))
  expire()
  assert.equal((await post('/status',headers)).status,403)
  assert.equal(service.info().enabled,false)
})

test('only a single in-flight action can spend a grant and revocation prevents execution',async t=>{
  const gate=new EventEmitter()
  let started=0
  const {service,post,pair}=await fixture(t,{label:'once',execute:async valid=>{
    gate.emit('started')
    await once(gate,'resume')
    if(valid()) started++
  }})
  const headers=await pair()
  const ready=once(gate,'started')
  const first=post('/execute',headers).catch(()=>null)
  await ready
  assert.equal((await post('/execute',headers)).status,403)
  service.close()
  gate.emit('resume')
  await first
  assert.equal(started,0)
  assert.equal(service.active(),false)
})

test('a reconnect checks the pairing without authenticating, renewing or spending its grant',async t=>{
  const {service,post,code,expire}=await fixture(t,{label:'once',execute:async()=>assert.fail('unexpected action')})
  assert.equal((await post('/session')).status,403)
  const pair=await (await post('/pair',{'x-relay-pair':code})).json()
  assert.equal(pair.remainingMs,900000)
  assert.notEqual(pair.token,pair.session)
  const deadline=service.info().expires
  const check=await post('/session')
  assert.equal(check.headers.get('cache-control'),'no-store')
  assert.deepEqual(await check.json(),{session:pair.session})
  assert.equal((await post('/session',{origin:'https://unrelated.invalid'})).status,403)
  for(const path of ['/status','/execute','/leave']) {
    assert.equal((await post(path,{authorization:'Bearer '+pair.session})).status,403)
  }
  assert.equal(service.info().expires,deadline)
  assert.equal(service.info().spent,false)
  assert.equal((await post('/status',{authorization:'Bearer '+pair.token})).status,200)
  expire()
  assert.equal((await post('/session')).status,403)
})

test('repeated invalid codes close the pairing window',async t=>{
  const {service,post}=await fixture(t)
  for(let i=0;i<5;i++)await post('/pair',{'x-relay-pair':'wrong'}).catch(()=>{})
  assert.equal(service.info().enabled,false)
})
