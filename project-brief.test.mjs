import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createProjectBrief,createTodoChecks,localFollowup} from './project-brief.mjs'
import {extractDecisions} from './conversation-learning.mjs'

test('verbatim grounded decision keeps conditions with rationale, rejects fabricated clauses',()=>{
  const line='项目使用 SQLite，因为需要离线使用。'
  const result=extractDecisions(line,[line])
  assert.equal(result.length,1)
  assert.equal(result[0].text,line.slice(0,-1))
  assert.equal(result[0].modelSelected,true)
  assert.equal(extractDecisions(line,['项目使用 SQLite，因为性能更高。']).some(item=>item.modelSelected),false)
  assert.deepEqual(extractDecisions('比如'+line,['比如'+line]),[])
})
test('a pinned todo beats 100 recent distractors, no leaked titles or permission changes',()=>{
  for(const agent of ['codex','claude','dsh','antigravity']){
    const run={id:1,agent,status:'done'}
    const recent=Array.from({length:100},(_,id)=>({id:id+1,title:'other',source:null}))
    assert.equal(localFollowup(run,recent),null)
    const pinned={id:101,title:'never include a private title',pinned:1}
    recent[0].source=1
    assert.match(localFollowup(run,recent).text,/#1 /)
    const result=localFollowup(run,[...recent,pinned])
    assert.match(result.text,/#101 /)
    assert.ok(result.text.toLowerCase().startsWith('@'+agent))
    assert.doesNotMatch(result.text,/private|确认应用/)
  }
})
test('successive checks advance through the original open work without repeating or closing it',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE runs(id INTEGER PRIMARY KEY,project,status);
    CREATE TABLE todos(id INTEGER PRIMARY KEY,project,state,pinned,source);
    CREATE TABLE memory_todo_revisions(todo INTEGER PRIMARY KEY,revision);
    INSERT INTO runs VALUES(1,1,'done'),(2,1,'done'),(3,2,'done');
    INSERT INTO todos VALUES(1,1,'open',0,1),(2,1,'open',0,2),(3,1,'open',0,2),
      (4,2,'open',1,3),(5,1,'done',1,2),(6,1,'deleted',1,2),(7,1,'open',0,NULL);`)
  const checks=createTodoChecks(db)
  const add=db.prepare("INSERT INTO runs VALUES(?,1,'done')")
  const task=id=>'核对待办 #'+id+' 的来源和当前进度，列出尚未完成的步骤。'
  let run=3
  const check=(id,suffix='')=>{
    add.run(++run)
    checks.record(run,task(id)+suffix)
  }
  const next=()=>{
    const {todos,sources}=createTodoChecks(db).remaining(1)
    return localFollowup({id:run,status:'done',agent:'dsh'},todos,sources)?.text
  }
  assert.equal(checks.remaining(1),null)
  for(let i=8;i<=25;i++)db.prepare("INSERT INTO todos VALUES(?,1,'open',1,NULL)").run(i)
  check(25)
  for(let i=24;i>=8;i--){
    assert.equal(next(),'@DSH '+task(i))
    check(i)
  }
  db.exec("INSERT INTO runs VALUES(100,2,'done')")
  assert.equal(checks.remaining(2),null)
  assert.equal(next(),'@DSH '+task(3))
  check(3)
  assert.equal(next(),'@DSH '+task(2))
  check(2)
  assert.equal(next(),undefined)
  assert.equal(db.prepare("SELECT count(*) n FROM todos WHERE project=1 AND state='open'").get().n,22)
  db.exec("INSERT INTO memory_todo_revisions VALUES(25,2)")
  assert.equal(next(),'@DSH '+task(25))
  check(25)
  assert.equal(next(),undefined)
  check(2,' 保留额外说明')
  assert.equal(checks.remaining(1),null)
  check(4)
  assert.equal(checks.remaining(1),null)
  check(25)
  db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(run)
  assert.equal(checks.remaining(1),null)
})

test('suggestion feedback is scoped, deduplicated and tied to a subsequent run in the same project',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1),(2);
    CREATE TABLE todos(id,project,state,pinned);
    INSERT INTO todos VALUES(1,1,'open',1),(2,2,'open',1),(3,1,'done',0);
    CREATE TABLE relay_members(run PRIMARY KEY,batch); CREATE TABLE relay_batches(id,project,status);
    INSERT INTO relay_batches VALUES(6,1,'paused'),(11,2,'waiting');
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project,status,agent);
    INSERT INTO runs VALUES(1,1,'done','codex'),(2,2,'done','dsh');`)
  const briefs=createProjectBrief(db)
  const {token}=briefs.issue(1,1,{kind:'draft',text:'sensitive'})
  const action=(action,sent)=>briefs.event(1,{token,action,run:1,sent})
  assert.equal(briefs.event(2,{token,action:'shown',run:1}),false)
  assert.equal(action('adopted'),false)
  action('shown'); action('shown'); action('adopted')
  assert.equal(action('sent',2),false)
  db.exec("INSERT INTO runs VALUES(3,1,'done','codex')")
  assert.equal(action('sent',3),false)
  const data={message:'sensitive',suggestion:{run:1,token}}
  assert.equal(briefs.submitted(1,data,2),false)
  assert.equal(briefs.submitted(1,{...data,message:'edited'},3),false)
  assert.equal(briefs.submitted(1,{...data,handoff:1},3),false)
  assert.ok(briefs.submitted(1,data,3))
  assert.equal(briefs.submitted(1,data,3),false)
  const brief=briefs.read(1)
  assert.equal(brief.next,1)
  assert.equal(brief.total,1)
  assert.equal(brief.suggestions.shown,1)
  assert.equal(brief.suggestions.finished,1)
  assert.equal(briefs.read(2).suggestions.shown,0)
  assert.deepEqual(briefs.read(2).suggestions.periods,{})
  assert.deepEqual(brief.suggestions.periods.recent,
    {days:1,shown:1,adopted:1,sent:1,finished:1,failed:0,rejected:0,revised:0,stopped:0})
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM suggestion_feedback').all()).includes('sensitive'))
})

test('suggestion comparison counts local display days, not elapsed time, and scopes pending and failed outcomes',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1),(2);
    CREATE TABLE todos(id,project,state,pinned);
    CREATE TABLE relay_members(run PRIMARY KEY,batch); CREATE TABLE relay_batches(id,project,status);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project,status,agent);
    INSERT INTO runs VALUES(1,1,'done','codex'),(2,2,'done','dsh'),(3,1,'done','codex'),
      (4,1,'failed','claude'),(5,1,'interrupted','dsh'),(6,1,'running','codex');`)
  const briefs=createProjectBrief(db)
  const add=db.prepare(`INSERT INTO suggestion_feedback(project,origin,token,kind,shown,adopted,sent_run)
    VALUES(?,?,?,'draft',datetime('now','localtime','start of day',?,'utc'),?,?)`)
  for(const [i,[age,sent]] of [[0,6],[0,5],[29,4],[30,3],[59,null],[60,null]].entries()){
    add.run(1,1,String(i),'-'+age+' days',sent?'adopted':null,sent)
  }
  add.run(2,2,'separate','-2 days',null,null)
  const m=briefs.read(1).suggestions
  assert.equal(m.shown,6)
  assert.equal(m.firstDay,db.prepare("SELECT date('now','localtime','-60 days') AS day").get().day)
  assert.deepEqual(m.periods.recent,{days:2,shown:3,adopted:3,sent:3,finished:0,failed:1,rejected:0,revised:0,stopped:1})
  assert.deepEqual(m.periods.previous,{days:2,shown:2,adopted:1,sent:1,finished:1,failed:0,rejected:0,revised:0,stopped:0})
  db.exec("UPDATE runs SET status='done' WHERE id=6")
  assert.equal(briefs.read(1).suggestions.periods.recent.finished,1)
  assert.equal(briefs.read(2).suggestions.periods.recent.shown,1)
  assert.equal(briefs.read(2).suggestions.periods.previous,undefined)
})

test('resumed work tracks the entire relay until its outcome or human decision',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1),(2);
    CREATE TABLE todos(id,project,state,pinned);
    CREATE TABLE relay_batches(id INTEGER PRIMARY KEY,project,status);
    CREATE TABLE relay_members(run INTEGER PRIMARY KEY,batch);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project,status,agent);
    INSERT INTO runs VALUES(7,1,'failed','dsh');`)
  const brief=createProjectBrief(db)
  const {token}=brief.issue(1,7,{kind:'resume',text:'继续修复待办 #18'})
  const proof={run:7,token}
  assert.ok(brief.event(1,{...proof,action:'shown'}))
  assert.ok(brief.event(1,{...proof,action:'adopted'}))
  db.exec(`INSERT INTO runs VALUES(8,1,'done','codex'),(9,1,'failed','dsh');
    INSERT INTO relay_batches VALUES(3,1,'failed');
    INSERT INTO relay_members VALUES(8,3),(9,3);`)
  const submit=(todo,note='')=>brief.submitted(1,{suggestion:proof,note},8,todo)
  assert.equal(submit({source:6,id:18}),false)
  assert.equal(submit({source:7,id:15}),false)
  assert.equal(submit({source:7,id:18},'edited'),false)
  assert.ok(submit({source:7,id:18}))
  for(const [status,expected] of Object.entries({failed:'failed',running:null,paused:null,waiting:null,
    interrupted:'stopped',rejected:'rejected',revised:'revised',confirmed:'finished',done:'finished'})){
    db.prepare('UPDATE relay_batches SET status=? WHERE id=3').run(status)
    const summary=brief.read(1).suggestions
    assert.equal(summary.sent,1)
    assert.equal(summary.finished,Number(expected==='finished'))
    for(const key of ['finished','failed','stopped','rejected','revised'])
      assert.equal(summary.periods.recent[key],Number(expected===key),status)
  }
  db.exec("UPDATE relay_batches SET project=2 WHERE id=3")
  assert.equal(brief.read(1).suggestions.finished,0)
  assert.equal(brief.read(2).suggestions.sent,0)
})

test('feedback from different panes survives delayed delivery and a restored draft',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1);
    CREATE TABLE todos(id,project,state,pinned);
    CREATE TABLE relay_batches(id,project,status);
    CREATE TABLE relay_members(run PRIMARY KEY,batch);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project,status,agent);
    INSERT INTO runs VALUES(1,1,'done','codex');`)
  const brief=createProjectBrief(db)
  const draft=text=>({message:text,suggestion:{run:1,token:brief.issue(1,1,{kind:'draft',text}).token}})
  const left=draft('first suggestion'),right=draft('other suggestion')
  for(const action of ['shown','adopted'])assert.ok(brief.event(1,{...left.suggestion,action}))
  db.exec("INSERT INTO runs VALUES(2,1,'done','codex')")
  assert.equal(brief.submitted(1,right,2),false)
  assert.equal(brief.read(1).suggestions.sent,0)
  for(const action of ['shown','adopted'])assert.ok(brief.event(1,{...right.suggestion,action}))
  assert.equal(brief.read(1).suggestions.sent,1)
  const restarted=createProjectBrief(db)
  db.exec("INSERT INTO runs VALUES(3,1,'done','codex')")
  assert.equal(restarted.submitted(1,{...left,message:'changed'},3),false)
  assert.ok(restarted.submitted(1,left,3))
  assert.equal(restarted.read(1).suggestions.sent,2)
  assert.equal(restarted.read(1).suggestions.finished,2)
  assert.ok(!JSON.stringify(db.prepare('select * from suggestion_feedback').all()).includes('suggestion'))
})
