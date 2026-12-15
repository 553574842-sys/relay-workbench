import assert from 'node:assert/strict'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {createAgentConnections} from './agent-connections.mjs'
import {confirmAcpModel} from './acp.mjs'
import {tmpdir} from 'node:os'

test('pinning requires an exact connection, changes the session identity and leaves other routes alone',()=>{
  const db=new DatabaseSync(':memory:')
  const prior=process.env.OPENAI_BASE_URL
  try {
    const routes=createAgentConnections(db,tmpdir())
    const resolve=agent=>routes.resolve(agent,tmpdir())
    const first=resolve('codex'), other=resolve('claude')
    const request={agent:'codex',version:first.preference.version,model:'test-model-1',confirm:true}
    for(const bad of [{confirm:false},{version:'other'},{model:'--flag'},{model:'sk-not-a-model'},{model:'model 2'},{model:'default'}])
      assert.throws(()=>routes.setModel({...request,...bad},tmpdir()))
    routes.setModel(request,tmpdir())
    const picked=resolve('codex')
    assert.notEqual(picked.revision,first.revision)
    assert.equal(picked.id,first.id)
    assert.equal(picked.pinnedModel,request.model)
    assert.equal(picked.suggestionsCompatible,false)
    assert.equal(resolve('claude').revision,other.revision)
    assert.throws(()=>routes.setModel(request,tmpdir()))
    process.env.OPENAI_BASE_URL='http://127.0.0.1:1/fixture'
    assert.equal(resolve('codex').problem?.code,'model')
    if(prior===undefined)delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL=prior
    routes.setModel({...request,version:picked.preference.version,model:''},tmpdir())
    assert.equal(resolve('codex').revision,first.revision)
  } finally {
    if(prior===undefined)delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL=prior
    db.close()
  }
})

test('ACP must acknowledge a model before it sees the user task',async()=>{
  const session={configOptions:[{category:'model',id:'llm',currentValue:'one',options:[{value:'two'}]}]}
  let calls=0
  const request=async(method,params)=>{
    calls++
    assert.equal(method,'session/set_config_option')
    assert.deepEqual(params,{sessionId:'a',configId:'llm',value:'two'})
    return {configOptions:[{id:'llm',currentValue:'two'}]}
  }
  await confirmAcpModel(request,'a',session,'one')
  await confirmAcpModel(request,'a',session,'two')
  await assert.rejects(confirmAcpModel(request,'a',session,'other'),/未确认/)
  await assert.rejects(confirmAcpModel(async()=>({}),'a',session,'two'),/未确认/)
  await assert.rejects(confirmAcpModel(request,'a',{},'two'),/未确认/)
  assert.equal(calls,1)
})
