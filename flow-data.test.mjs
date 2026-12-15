import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {normalizeData,createDataNodes} from './flow-data.mjs'
import {executeProgram,FlowPause} from './flow-logic.mjs'
import {createFlowAPI} from './flow-api.mjs'

function store(t) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE report_documents(id INTEGER PRIMARY KEY,project INTEGER,title TEXT,body TEXT); INSERT INTO report_documents VALUES (1,1,'A','amount 11'),(2,2,'B','amount 15')")
  return db
}

test('fixed data endpoints, project databases and parameterized filters only',()=>{
  const node={op:'sqlite',file:'demo/data.db',table:'业务',column:'key',limit:10}
  assert.equal(normalizeData(node).table,'业务')
  for(const patch of [{file:'../data.db'},{file:'.relay/data.db'},{table:'t;select 1'},{column:'x"'},{limit:150}])
    assert.throws(()=>normalizeData({...node,...patch}))
  for(const url of ['file:///data','https://{{input.addr}}/','http://a.invalid/','https://a.invalid/?key=abc','https://u:p@a.invalid'])
    assert.throws(()=>normalizeData({op:'http',url}))
  assert.throws(()=>normalizeData({op:'http',url:'https://a.invalid',token:'OTHER_PROVIDER'}))
})

test('document matches and reports carry only current project citations',async t=>{
  const data=createDataNodes(store(t))
  const lookup=(op,id=1)=>data({id},2,'x',{op,title:'样本',query:'amount'},[1],x=>x)
  assert.deepEqual((await lookup('knowledge')).map(x=>x.id),[1])
  const result=await lookup('report')
  assert.match(result.report,/amount 11/)
  assert.doesNotMatch(result.report,/amount 15/)
  assert.equal((await lookup('report',3)).sources.length,0)
})

test('never post without a decision and do not replay a delivery with unknown result',async t=>{
  let calls=0
  const data=createDataNodes(store(t),async(url,opts)=>{
    assert.equal(opts.redirect,'error')
    assert.ok(opts.headers['idempotency-key'])
    calls++
    return new Response('{"secret":"hidden","id":7}')
  })
  const step={op:'plugin',agent:'flow',value:'{{input}}',url:'https://api.invalid',task:'调用插件'}
  const program={templates:{0:{steps:[step]}},input:{m:'Hello'}}
  const hooks={read(){},write(ctx,e){return e},check(){},error(){},gate(){throw new FlowPause()},
    data:(ctx,value,bind)=>data({id:1},7,ctx.key,ctx.step,value,bind)}
  await assert.rejects(executeProgram(program,hooks),FlowPause)
  assert.equal(calls,0)
  hooks.gate=(_ctx,prompt,last)=>({output:last,approved:true})
  assert.deepEqual(await executeProgram(program,hooks),{secret:'[已隐藏]',id:7})
  await assert.rejects(executeProgram(program,hooks),/重复发送/)
  assert.equal(calls,1)
})

test('webhook rejection and unknown receipts stop the canvas without repeating a delivery or changing plugin output',async t=>{
  const db=store(t)
  let count=0
  const data=createDataNodes(db,async(url,opts)=>{
    count++
    if(url.endsWith('/lost'))throw Error('private-response')
    if(url.endsWith('/html'))return new Response('<html>private-response</html>')
    if(url.endsWith('/accepted'))return Response.json({errcode:0,detail:'private-response'},{status:202})
    return new Response('{"success":false,"reason":"private-response"}')
  })
  const send=(path,op='webhook')=>data({id:1},17,path,{op,url:'https://example.invalid/'+path,task:'投递'}, {title:'test'})
  for (const path of ['lost','html','reject']){
    await assert.rejects(send(path),e=>{
      assert.match(e.message,path==='reject'?/拒绝/:/结果未知/)
      assert.doesNotMatch(e.message,/private-response/)
      return true
    })
    await assert.rejects(send(path),/不会自动重复发送/)
  }
  const result=await send('accepted')
  assert.equal(result.status,202)
  assert.ok(result.ticket)
  assert.doesNotMatch(JSON.stringify(result),/private-response/)
  assert.deepEqual(await send('custom','plugin'),{success:false,reason:'private-response'})
  assert.equal(count,5)
})

test('a publication is scoped to a version and caller, can still be revoked after editing',async t=>{
  const db=store(t)
  db.exec("CREATE TABLE workflows(id INTEGER PRIMARY KEY); INSERT INTO workflows VALUES (4);CREATE TABLE relay_batches(id INTEGER PRIMARY KEY,status TEXT); INSERT INTO relay_batches VALUES(10,'paused');CREATE TABLE flow_receipts(batch INTEGER,path TEXT,value TEXT,run INTEGER)")
  let version='a',write=false
  const api=createFlowAPI(db,{workflow:()=>({canvas:{inputs:{}},steps:[{mode:write?'write':'review'}]})},
    {preview:()=>({writers:[],token:version}),start:()=>({batch:10})},id=>({id}),'http://127.0.0.1:8739')
  const manage=(action,extra={})=>api.manage({id:1},{id:4,action,...extra})
  const {publication,key,url}=manage('publish',{version})
  assert.ok(!JSON.stringify(manage('status')).includes(key))
  const path=new URL(url).pathname
  const invoke=(suffix='',token=key)=>api.handle({headers:{authorization:'Bearer '+token,'content-type':'application/json'},method:suffix?'GET':'POST'},path+suffix,()=>({}), (json,status=200)=>({json,status}))
  assert.equal((await invoke('','bad')).status,403)
  version='b'
  assert.equal((await invoke()).status,409)
  version='a'
  assert.equal((await invoke()).status,202)
  assert.equal((await invoke()).status,409)
  assert.equal((await invoke('/2')).status,404)
  assert.deepEqual((await invoke('/10')).json,{batch:10,status:'paused'})
  write=true
  assert.ok(manage('status').changed)
  manage('revoke',{publication})
  assert.equal((await invoke('/10')).status,403)
  assert.throws(()=>manage('publish',{version}))
})
