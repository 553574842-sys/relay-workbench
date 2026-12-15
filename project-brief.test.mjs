import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createProjectBrief,localFollowup} from './project-brief.mjs'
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
test('suggestion feedback is scoped, deduplicated and tied to a subsequent run in the same project',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY);
    INSERT INTO projects VALUES(1),(2);
    CREATE TABLE todos(id,project,state,pinned);
    INSERT INTO todos VALUES(1,1,'open',1),(2,2,'open',1),(3,1,'done',0);
    CREATE TABLE relay_batches(id,project,status);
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
  assert.ok(action('sent',3))
  const brief=briefs.read(1)
  assert.equal(brief.next,1)
  assert.equal(brief.total,1)
  assert.equal(brief.suggestions.shown,1)
  assert.equal(brief.suggestions.finished,1)
  assert.equal(briefs.read(2).suggestions.shown,0)
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM suggestion_feedback').all()).includes('sensitive'))
})
