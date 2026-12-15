import {test} from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {EventEmitter} from 'node:events'
import assert from 'node:assert/strict'
import {createAgentResources,sampleChildren} from './agent-resources.mjs'

test('idle sleep preserves active approvals and live processes, wakes only the requested project',async()=>{
  const db=new DatabaseSync(':memory:')
  db.exec("CREATE TABLE runs(id,project,agent,status); CREATE TABLE run_reports(run,report); INSERT INTO runs VALUES(9,1,'codex','done')")
  let time=0, held=true
  const cleared=[]
  const idle=createAgentResources(db,{busy:id=>id===1&&held,discard:id=>cleared.push(id),
    interval:0,now:()=>time,sample:async()=>new Map([[777,{bytes:2048,cpuMs:200}]])})
  try {
    idle.touch(1)
    idle.touch(2)
    await idle.manage(1,{action:'timer',minutes:1})
    await assert.rejects(idle.manage(1,{action:'timer',minutes:0}))
    time=60001
    idle.tick()
    assert.equal(idle.asleep(1),false)
    await assert.rejects(idle.manage(1,{action:'sleep'}))
    const child=Object.assign(new EventEmitter(),{pid:777,exitCode:null,signalCode:null})
    idle.watch({project:1,id:9,agent:'codex'},child)
    held=false
    const info=await idle.manage(1,{action:'read'})
    assert.equal(info.processes[0].bytes,2048)
    assert.equal((await idle.manage(2,{action:'read'})).processes.length,0)
    child.emit('exit')
    idle.tick()
    assert.deepEqual(cleared,[1])
    assert.equal(idle.asleep(2),false)
    await idle.manage(2,{action:'sleep'})
    await idle.manage(1,{action:'wake'})
    assert.equal(idle.asleep(1),false)
    assert.equal(idle.asleep(2),true)
    assert.equal((await idle.manage(1,{action:'read'})).recent[0].id,9)
    idle.touch(2)
    assert.equal(idle.asleep(2),false)
  } finally {idle.close();db.close()}
})

test('rejects invalid process identifiers before sampling',async()=>{
  assert.equal((await sampleChildren([0,undefined,-1,'123',null])).size,0)
})
