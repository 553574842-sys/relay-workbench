import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { createWorkbenchSettings } from './workbench-settings.mjs'
import { createExecutionSlots } from './execution-slots.mjs'
import { createAgentConnections, sameRelayRoute } from './agent-connections.mjs'

function database(t) {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('CREATE TABLE projects(id INTEGER PRIMARY KEY); INSERT INTO projects VALUES (1),(2)')
  return db
}

test('project overrides persist separately, inherit per field and reject invalid partial writes', t=>{
  const db=database(t)
  const a=createWorkbenchSettings(db)
  a.save({reworkLimit:2,sendKey:'enter',stepTimeout:15,parallelLimit:3,access_dsh:'review'})
  a.saveScoped(1,{reworkLimit:0,stepTimeout:5,access_dsh:'off',parallelLimit:1,defaultMode:'write'})
  a.saveScoped(2,{collapseSteps:true})
  const b=createWorkbenchSettings(db)
  assert.deepEqual(b.policy(1),{reworkLimit:0,stepTimeout:5,parallelLimit:1})
  assert.equal(b.view(2).values.reworkLimit,2)
  assert.equal(b.view(2).values.defaultMode,'review')
  const before=b.view(1)
  for(const data of [{stepTimeout:-1},{parallelLimit:999},{access_codex:'allowEverything'},{access_dsh:0},{bad:null}])
    assert.throws(()=>b.saveScoped(1,{reworkLimit:1,...data}))
  assert.deepEqual(b.view(1),before)
  b.save({sendKey:'ctrl',stepTimeout:10})
  assert.equal(b.view(1).values.sendKey,'ctrl')
  assert.equal(b.view(2).values.stepTimeout,10)
  assert.equal(b.view(1).values.stepTimeout,5)
  b.saveScoped(1,{stepTimeout:null,reworkLimit:null})
  assert.equal(b.view(1).values.stepTimeout,10)
  assert.equal(b.view(1).values.reworkLimit,2)
  assert.ok(!Object.hasOwn(b.view(1).local,'stepTimeout'))
  assert.equal(b.view(1).values.access_dsh,'off')
})

test('policy checks every participant before dispatch and never silently grants writes', t=>{
  const settings=createWorkbenchSettings(database(t))
  const steps=[{agent:'codex',mode:'write'},{agent:'dsh',mode:'review'}]
  settings.saveScoped(1,{access_dsh:'off'})
  assert.throws(()=>settings.check(1,steps),/停用/)
  settings.check(2,steps)
  settings.saveScoped(1,{access_dsh:null,access_codex:'review'})
  assert.throws(()=>settings.check(1,steps),/只读/)
  settings.check(1,[{agent:'codex',mode:'review'}])
  settings.check(2,steps)
})

test('four agents inherit only their own model on the same route, local resets restore the global pin',t=>{
  const db=database(t)
  const c=createAgentConnections(db,tmpdir())
  for(const agent of ['codex','claude','dsh','antigravity']){
    const resolve=id=>c.resolve(agent,tmpdir(),id)
    const set=(project,model,version=resolve(project).preference.version)=>
      c.setModel({agent,model,confirm:true,version},tmpdir(),project)
    const original=resolve()
    if(original.problem)throw original.problem
    set(undefined,'global-test-1')
    const old=resolve(2)
    assert.throws(()=>set(1,'other',old.preference.version))
    set(1,'project-a')
    assert.equal(resolve(2).pinnedModel,'global-test-1')
    const picked=resolve(1)
    assert.equal(picked.pinnedModel,'project-a')
    assert.equal(picked.id,original.id)
    assert.equal(picked.preference.scope,'project')
    assert.ok(!sameRelayRoute(old,picked))
    set(undefined,'global-test-2')
    assert.equal(resolve(2).pinnedModel,'global-test-2')
    assert.ok(sameRelayRoute(picked,resolve(1)))
    assert.equal(createAgentConnections(db,tmpdir()).resolve(agent,tmpdir(),1).pinnedModel,'project-a')
    set(1,'')
    assert.equal(resolve(1).pinnedModel,'global-test-2')
    set(undefined,'')
    assert.ok(sameRelayRoute(original,resolve(1)))
  }
})

test('slot queue enforces both limits, releases cancelled entries and permits unrelated projects',async()=>{
  let cap=2
  const pool=createExecutionSlots(()=>cap)
  const ctrl=new AbortController()
  const a=await pool.acquire(1,1,ctrl.signal)
  let queued=false
  const b=pool.acquire(1,1,ctrl.signal,()=>queued=true)
  assert.equal(queued,true)
  const c=await pool.acquire(2,1,ctrl.signal)
  const stop=new AbortController()
  const cancelled=pool.acquire(3,1,stop.signal)
  stop.abort()
  await assert.rejects(cancelled,/abort/i)
  let entered=false
  const waiting=pool.acquire(4,0,ctrl.signal).then(release=>{entered=true;return release})
  await Promise.resolve()
  assert.equal(entered,false)
  cap=3
  pool.drain()
  const d=await waiting
  assert.equal(entered,true)
  a()
  const second=await b
  second()
  c()
  d()
})
