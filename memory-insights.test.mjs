import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {memoryInsights} from './memory-insights.mjs'

test('usage metrics keep legacy reports, rejected claims, cross-project records and unconfirmed relays distinct',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE project_memory_versions(id,project);
    CREATE TABLE runs(id,agent,status,project,created,handoff);
    CREATE TABLE run_reports(run,report);
    CREATE TABLE relay_members(run,batch);
    CREATE TABLE relay_batches(id,status,project);
    INSERT INTO project_memory_versions VALUES (10,1),(20,2);
    INSERT INTO runs VALUES(1,'a','done',1,0,NULL),(2,'b','done',1,0,1),(3,'a','failed',1,0,2),
      (4,'a','done',2,0,NULL),(5,'a','running',1,0,NULL),(6,'b','done',1,0,NULL);
    INSERT INTO relay_batches VALUES(1,'waiting',1);
    INSERT INTO relay_members VALUES(1,1),(2,1);`)
  const add=db.prepare('INSERT INTO run_reports VALUES(?,?)')
  const memoryUsage={sent:[10],reported:[10]}
  add.run(1,JSON.stringify({memoryUsage}))
  add.run(2,JSON.stringify({memoryUsage,citationAudit:{verified:[{id:10}]}}))
  add.run(3,JSON.stringify({memoryUsage,citationAudit:{invalid:1,verified:[]}}))
  add.run(4,JSON.stringify({memoryUsage}))
  add.run(6,JSON.stringify({memoryUsage:{sent:[20],reported:[20]}}))
  const {history,metrics:m}=memoryInsights(db,1)
  assert.equal(m.runs,4)
  assert.deepEqual([m.sent,m.declared,m.audited,m.verified,m.invalid,m.unverified],[3,3,2,1,1,1])
  assert.deepEqual([m.transferred,m.transfers,m.tasks,m.successfulTasks,m.awaiting],[1,2,1,0,1])
  assert.deepEqual(Object.keys(history),['10'])
  assert.deepEqual(history[10].recent.map(r=>r.run),[3,2,1])
  assert.equal(memoryInsights(db,2).metrics.sent,0)
  db.exec("UPDATE relay_batches SET status='confirmed'")
  assert.equal(memoryInsights(db,1).metrics.successfulTasks,1)
})
