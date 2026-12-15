import test from 'node:test'
import assert from 'node:assert/strict'
import {agentProtocol,protocolSummary,requestApproval,decideApproval} from './agent-protocol.mjs'
import {ProjectTestFailure,MissingProjectTestEvidence} from './project-tests.mjs'

function setup(agent,mode='review') {
  const live={controller:new AbortController()}
  const {summary,event}=protocolSummary(agent)
  const messages=[],saved=[]
  const options={signal:live.controller.signal,connection:{secrets:['secret-opaque']},mode,
    delta(){}, progress:v=>messages.push(v),saveSession:v=>saved.push(v),onEvent:event,
    approve:request=>requestApproval(live,request,()=>{})}
  return {live,options,summary,messages,saved}
}

test('approval identifies one specific action, including two consecutive identical requests',async()=>{
  const {live,options,summary}=setup('codex','write')
  const run=agentProtocol({codex:async opt=>{
    const first=opt.approve('same secret-opaque','command')
    const old=live.approval.id
    const second=opt.approve('same secret-opaque','command')
    assert.equal(await first,false)
    const current=live.approval.id
    assert.notEqual(current,old)
    assert.doesNotMatch(live.approval.message,/secret-opaque/)
    for(const request of [old,undefined,null,'']) assert.throws(()=>decideApproval(live,{request,accept:true}))
    assert.throws(()=>decideApproval(live,{request:current,accept:'true'}))
    decideApproval(live,{request:current,accept:true})
    assert.equal(await second,true)
    assert.throws(()=>decideApproval(live,{request:current,accept:true}))
    return {output:'ok'}
  }})
  await run.codex(options)
  assert.deepEqual([summary.accepted,summary.denied],[1,1])
  assert.equal(live.approval,null)
})

test('read-only operations, unknown scopes and hidden actions cannot get a positive decision',async()=>{
  for(const [agent,mode,scope,input] of [
    ['codex','review','command','cmd'],['claude','write','tool','write'],['dsh','review','dsh-tool','arbitrary'],
    ['dsh','review','test-cache','cache'],['dsh','write','command','cmd'],['antigravity','write','tool',''],
    ['codex','write','file',' '],['antigravity','write','tool','x'.repeat(32001)]
  ]) {
    const {options,summary}=setup(agent,mode)
    options.approve=()=>assert.fail('unauthorized request')
    const run=agentProtocol({[agent]:async opt=>{
      assert.equal(await opt.approve(input,scope),false)
      return {output:'ok'}
    }})
    await run[agent](options)
    assert.equal(summary.denied,1)
  }
  const {options,live}=setup('dsh')
  options.verifyTests=true
  await agentProtocol({dsh:async opt=>{
    const allowed=opt.approve('test cache','test-cache')
    decideApproval(live,{request:live.approval.id,accept:true})
    assert.equal(await allowed,true)
    return {output:'done'}
  }}).dsh(options)
})

test('old sessions, fresh sessions and ACP capabilities have distinct outcomes with no private data in the summary',async()=>{
  for(const [agent,session,method,kind] of [
    ['codex',null,null,'new'],['claude','prior',null,'resumed'],['dsh','prior','load','loaded'],
    ['antigravity','prior','resume','resumed'],['antigravity','prior','restart','restarted']
  ]) {
    const {options,summary,messages,saved}=setup(agent)
    let stale
    const run=agentProtocol({[agent]:async opt=>{
      stale=opt
      opt.saveSession(session || 'new-id',method)
      opt.progress('secret-opaque')
      return {output:'ok',testExecution:{command:'npm test',exitCode:0}}
    }})
    const result=await run[agent]({...options,session})
    stale.saveSession('late')
    stale.progress('late')
    assert.equal(saved.length,1)
    assert.equal(result.testExecution.exitCode,0)
    assert.deepEqual(summary.sessions,[kind])
    assert.equal(summary.progressCount,1)
    assert.doesNotMatch(JSON.stringify([summary,messages]),/prior|new-id|late|secret-opaque/)
  }
})

test('abort and timeout fail closed, no manual write or unauthorized fork',async()=>{
  const {live,options}=setup('grokbot')
  const kit=agentProtocol({grokbot:async()=>({output:'manual'}),dsh:async()=>({output:'analysis'})})
  await assert.rejects(kit.grokbot({...options,mode:'write'}))
  await assert.rejects(kit.dsh({...options,fork:{id:'x'}}))
  assert.equal((await kit.grokbot(options)).output,'manual')
  assert.equal(await requestApproval(live,{id:'a'},()=>{},10),false)
  const pending=requestApproval(live,{id:'b'},()=>{})
  live.controller.abort()
  assert.equal(await pending,false)
  assert.equal((await kit.dsh(options)).cancelled,true)
})

test('transport errors, test failures and missing evidence retain their original types',async()=>{
  for(const [cause,expected] of [[new Error('HTTP 429'),'rate'],[new Error('ECONNREFUSED'),'network'],
    [new ProjectTestFailure('failed',{}),'tests_failed'],[new MissingProjectTestEvidence('missing'),'tests_unverified']]){
    const {options,summary}=setup('dsh')
    const run=agentProtocol({dsh:async()=>{throw cause}})
    await assert.rejects(run.dsh(options),e=>e===cause)
    assert.equal(summary.fault,expected)
  }
})
