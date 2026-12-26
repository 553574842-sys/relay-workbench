import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createWorkflows } from './workflows.mjs'
import { createScheduledReports } from './scheduled-reports.mjs'
import { createTaskCenter } from './task-center.mjs'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projects(id INTEGER PRIMARY KEY, cwd TEXT);
    INSERT INTO projects VALUES(1,'D:/alpha'),(2,'D:/beta');
    CREATE TABLE runs(id INTEGER PRIMARY KEY, project INTEGER, agent TEXT, task TEXT, status TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
  `)
  createWorkflows(db, () => [])
  createScheduledReports(db)
  const active = new Map()
  const center = createTaskCenter(db, active)
  function relay(id, project, status, setup = {}, cursor = null) {
    db.prepare("INSERT INTO relay_batches VALUES (?, ?, ?, NULL, 1, ?)").run(id, project,
      JSON.stringify([{task:'初始工作\nprivate payload'}]), status)
    db.prepare('INSERT INTO relay_checkpoints (batch,setup,cursor) VALUES (?,?,?)')
      .run(id, JSON.stringify(setup), JSON.stringify(cursor))
  }
  function run(id, project, agent, status, batch, stage, attempt = 0) {
    db.prepare('INSERT INTO runs (id,project,agent,task,status) VALUES (?,?,?,?,?)')
      .run(id, project, agent, '测试 sk-0123456789ABCDE', status)
    if (batch) db.prepare('INSERT INTO relay_members VALUES (?,?,?,?)').run(id,batch,stage,attempt)
  }
  return { db, center, active, relay, run }
}

test('all projects, including older standalone failures, with no duplicate relay nodes or retired reviews', t => {
  const { center, relay, run } = fixture(t)
  relay(6,1,'paused',{routes:{secret:'private payload'}},{stage:1,blocked:{message:'月度额度已用尽'}})
  run(1,1,'claude','failed',6,1)
  relay(11,2,'waiting',{workspace:{id:'test'}})
  run(2,2,'dsh','failed',11,1)
  run(3,2,'dsh','done',11,1,1)
  relay(12,1,'confirmed')
  run(4,1,'dsh','failed',12,1)
  relay(13,2,'revised',{workspace:{}})
  relay(14,1,'waiting')
  run(5,2,'codex','failed')
  for (let id=6; id<=70; id++) run(id,2,'codex','done')
  const items = center.list()
  assert.equal(center.waitingCount(),2)
  assert.deepEqual(items.map(i => [i.kind,i.id,i.project,i.status,i.target]),[
    ['relay',11,2,'waiting','review'],['relay',14,1,'waiting','canvas'],
    ['relay',6,1,'paused','canvas'],['run',5,2,'failed','run'],
  ])
  assert.equal(center.needsCount(),3)
  assert.deepEqual(items.filter(i=>i.action).map(i=>i.action),['审阅改动','确认结果','检查并续跑'])
  assert.equal(items[2].stage,1)
  assert.equal(items[2].reason,'月度额度已用尽')
  assert.deepEqual(items[2].agents,['claude'])
  assert.doesNotMatch(JSON.stringify(items),/private payload|sk-012345/)
})

test('live parallel review stays one task, then tracks the latest failed node after an approval', t => {
  const { db, center, active, relay, run } = fixture(t)
  relay(1,1,'running')
  run(1,1,'codex','failed',1,0)
  run(2,1,'codex','done',1,0,1)
  run(3,1,'dsh','running',1,1,1)
  run(4,1,'antigravity','running',1,2,1)
  run(5,2,'codex','running')
  assert.equal(center.list().length,2)
  assert.deepEqual(center.list().find(i=>i.kind==='relay').agents.sort(),['antigravity','dsh'])
  for (const id of [3,4]) active.set(id,{batch:1,approval:{message:'private payload'}})
  active.set(5,{approval:{}})
  assert.equal(center.waitingCount(),2)
  const pending = center.list().find(i=>i.kind==='relay')
  assert.equal(pending.target,'run')
  assert.equal(pending.run,4)
  assert.equal(pending.action,'批准工具调用')
  active.set(5,{grokBot:{}})
  active.get(4).approval.scope='command'
  assert.equal(center.list().find(i=>i.kind==='run').action,'导入回复')
  assert.equal(center.list().find(i=>i.kind==='relay').action,'批准命令')
  assert.equal(center.needsCount(),2)
  active.clear()
  db.exec("UPDATE runs SET status='done' WHERE id IN (3,5); UPDATE runs SET status='failed' WHERE id=4; UPDATE relay_batches SET status='failed'")
  assert.equal(center.waitingCount(),0)
  assert.equal(center.list().length,1)
  assert.equal(center.list()[0].stage,2)
})

test('report runs use their own detail route without returning report bodies or credentials', t => {
  const { db, center, run } = fixture(t)
  run(1,1,'dsh','failed')
  db.exec(`INSERT INTO report_workflows VALUES (1,2,'{"name":"日报","sourceToken":"private payload"}',NULL);
    INSERT INTO report_runs(id,workflow,trigger,created,status,steps,report,delivery_key)
      VALUES (1,1,'preview',1780000000000,'running','[]','private payload','private key')`)
  const items = center.list()
  assert.deepEqual(items.map(i => [i.kind,i.id,i.target]),[['report',1,'report'],['run',1,'run']])
  assert.doesNotMatch(JSON.stringify(items),/private/)
  db.exec("UPDATE report_runs SET status='done'")
  assert.equal(center.list().length,1)
})
