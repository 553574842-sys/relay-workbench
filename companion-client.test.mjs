import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createCompanion } from './companion.mjs'

// Run the exact script returned by the paired listener. Drive visibility and
// connectivity events explicitly so that out-of-order replies are reproducible.
async function phone(t) {
  const list=()=>[{project:1,kind:'relay',id:74,status:'waiting',agents:['codex']}]
  const service=createCompanion({list})
  t.after(()=>service.close())
  let starts=0
  const {origin,code}=await service.open({project:1,address:'127.0.0.1',
    action:{label:'启动分工 #7 一次',execute:async()=>{starts++;return '已启动接力 #74。'}}})
  const html=await (await fetch(origin)).text()
  const nodes=new Map(),events={},requests=[]
  function element(){return {replaceChildren(){this.textContent=''},append(){}}}
  function get(id){
    if(!nodes.has(id))nodes.set(id,element())
    return nodes.get(id)
  }
  const register=(name,handler)=>{events[name]=handler}
  const context={
    document:{getElementById:get,querySelector:get,createElement:element,addEventListener:register},
    window:{addEventListener:register},AbortSignal,clearTimeout,
    setTimeout:(fn,ms)=>setTimeout(fn,ms).unref(),
    fetch:(url,options)=>{
      requests.push(url)
      return fetch(origin+url,{...options,headers:{origin,...options.headers}})
    },
  }
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1],context)
  get('code').value=code
  await get('form').onsubmit({preventDefault(){}})
  assert.equal(get('project').textContent,'项目 #1')
  return {context,events,requests,get,starts:()=>starts}
}

for(const accepted of [true,false])test('mobile never replays an interrupted start, accepted='+accepted,async t=>{
  const {context,events,requests,get,starts}=await phone(t)
  const send=context.fetch
  context.fetch=async (url,params)=>{
    if(url!=='/execute')return send(url,params)
    if(accepted)await (await send(url,params)).json()
    throw Error('connection interrupted')
  }
  await context.refresh('/execute')
  assert.equal(get('activity').hidden,true)
  assert.equal(get('rows').textContent,'')
  await events.online()
  assert.equal(get('activity').hidden,false)
  assert.equal(get('execute').hidden,true)
  assert.match(get('result').textContent,accepted?/已启动接力 #74/:/不会重复启动/)
  await context.refresh('/execute')
  assert.equal(starts(),Number(accepted))
  assert.deepEqual(requests,accepted?['/pair','/status','/execute','/session','/status']:['/pair','/status','/session','/status'])
})

test('late pre-disconnect replies stay hidden and a different pairing receives no credentials',async t=>{
  const {context,events,requests,get}=await phone(t)
  const pending=context.refresh()
  events.offline()
  await pending
  assert.equal(get('activity').hidden,true)
  assert.equal(get('project').textContent,'')
  const seen=[]
  context.fetch=async (url,params)=>{
    seen.push([url,Object.keys(params.headers)])
    return Response.json({session:'different'})
  }
  await events.online()
  await events.online()
  assert.deepEqual(seen,[['/session',[]]])
  assert.deepEqual(requests,['/pair','/status','/status'])
  assert.match(get('message').textContent,/本次连接已结束/)
})
