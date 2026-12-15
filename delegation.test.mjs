import test from 'node:test'
import assert from 'node:assert/strict'
import {delegationDesk,delegationRequest,parsePlan,planningPrompt} from './delegation.mjs'

const request={goal:'修复计数',planner:'codex',team:['codex','dsh'],write:true}
const steps=[{agent:'codex',task:'改计数',check:'核对 0'}, {agent:'dsh',task:'跑完整测试',check:'输出退出码'}]

test('planner output only defines user-visible tasks and acceptance checks',()=>{
  const config=delegationRequest(request)
  assert.match(planningPrompt(config,[{text:'保存记录'}]),/保存记录/)
  const parse=steps=>parsePlan(JSON.stringify({steps}),config.team)
  assert.deepEqual(parse(steps),steps)
  for(const extra of [{mode:'write'},{agent:'claude'},{route:'native'},{check:''},{task:'a'.repeat(601)}])
    assert.throws(()=>parse([steps[0],{...steps[1],...extra}]))
  assert.throws(()=>parse([steps[1]]))
  assert.throws(()=>parse([steps[0],steps[0]]))
  assert.throws(()=>parsePlan(JSON.stringify({steps,confirm:true}),config.team))
  assert.throws(()=>parsePlan('fake response',config.team))
  assert.throws(()=>delegationRequest({...request,team:['__proto__']}))
  assert.throws(()=>delegationRequest({...request,write:1}))
})

test('project, route, user confirmation and single-use plan restrictions',()=>{
  for(const write of [true,false]) {
    const desk=delegationDesk()
    const {token}=desk.put(3,{...request,write},steps,'v1',{})
    const args={confirm:true,steps,token}
    assert.throws(()=>desk.approve(2,args,'v1'))
    assert.throws(()=>desk.approve(3,args,'v2'))
    for(const extra of [{confirm:1},{token:'fake'},{write:true},{human:false},{isolated:false},{route:'other'}])
      assert.throws(()=>desk.approve(3,{...args,...extra},'v1'))
    const plan=desk.approve(3,{...args,steps:[steps[0],{...steps[1],check:'两项通过'}]},'v1')
    assert.equal(plan.template.isolated,write)
    assert.equal(plan.template.human,true)
    assert.equal(plan.template.delegation.edited,true)
    assert.equal(plan.steps[0].mode,write?'write':'review')
    assert.equal(plan.steps[1].mode,'review')
    assert.match(plan.steps[1].task,/两项通过/)
    desk.discard(2,token)
    assert.ok(desk.peek(3))
    desk.discard(3,token)
    assert.throws(()=>desk.approve(3,args,'v1'))
  }
})
