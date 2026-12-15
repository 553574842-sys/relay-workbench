import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createProjectMemory } from './project-memory.mjs'
import { currentSummaries } from './project-history.mjs'
import { createSemanticMemory } from './semantic-memory.mjs'

function fixture(t, embed) {
  const db = new DatabaseSync(':memory:')
  const semantic = createSemanticMemory({ embed })
  t.after(() => { semantic.close(); db.close() })
  db.exec(`
    CREATE TABLE projects(id INTEGER PRIMARY KEY);
    CREATE TABLE todos(id INTEGER PRIMARY KEY,project INTEGER,state TEXT,evidence TEXT);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER,status TEXT,context TEXT);
    INSERT INTO projects VALUES(1),(2);
    INSERT INTO todos VALUES(1,1,'open',''),(2,2,'done','');
  `)
  const memory = createProjectMemory(db, semantic)
  function create(project, text, accept = true) {
    const [draft] = memory.update(project, {action:'create',text,sources:[{kind:'todo',id:project}]})
    if (accept) memory.update(project,{action:'accept',id:draft.id})
    return draft.id
  }
  async function ask(project, query) {
    await memory.prepare(project,query)
    return memory.recall(project,query)
  }
  return {db, memory, create, ask}
}
test('duplicate proof, explicit conflict replacement, expiry and restoration keep immutable sources', t=>{
  const {db,memory,create}=fixture(t)
  db.exec("INSERT INTO todos VALUES(3,1,'open','')")
  const id=create(1,'草稿备份保留 7 天。',false)
  const update=(action,data={})=>memory.update(1,{action,...data})
  const merged=update('create',{text:'草稿备份保留 7 天',sources:[{kind:'todo',id:3}]})
  assert.equal(merged.length,1)
  assert.deepEqual(merged[0].sources.map(s=>s.id),[1,3])
  update('accept',{id})
  const newer=create(1,'草稿备份保留 3 天',false)
  assert.deepEqual(memory.list(1)[0].conflicts,[id])
  assert.throws(()=>update('accept',{id:newer}))
  assert.throws(()=>update('accept',{id:newer,replace:[id+100]}))
  assert.equal(update('accept',{id:newer,replace:[id]})[1].replacement,newer)
  assert.equal(memory.recall(1,'草稿备份')[0].id,newer)
  update('lifetime',{id:newer,days:7})
  const before=memory.revision(1)
  db.prepare('UPDATE memory_lifecycle SET expires=1 WHERE memory=?').run(newer)
  assert.notEqual(memory.revision(1),before)
  assert.deepEqual(memory.recall(1,'草稿备份'),[])
  const [candidate]=update('restore',{id:newer})
  assert.equal(candidate.status,'candidate')
  assert.equal(candidate.restored_from,newer)
  assert.equal(candidate.version,2)
  assert.throws(()=>memory.update(2,{action:'restore',id:newer}))
  assert.deepEqual(memory.recall(1,'草稿备份'),[])
  update('accept',{id:candidate.id})
  assert.equal(memory.recall(1,'草稿备份')[0].id,candidate.id)
  update('delete',{id:candidate.id})
  assert.throws(()=>update('restore',{id:newer}))
  db.exec("UPDATE todos SET state='deleted' WHERE id=3")
  assert.throws(()=>update('restore',{id}))
})

const vector = (axis = 0) => Array.from({length:1024},(_,i)=>Number(i===axis))

test('draft synonyms are scoped to semantic input and never change the retained text or its source',async t=>{
  const sent=[]
  const {memory,create,ask}=fixture(t,async texts=>{sent.push(...texts);return texts.map(()=>vector())})
  const id=create(1,'云端草稿备份保留 30 天')
  const q='未提交的稿件副本能存放几天？'
  const [hit]=await ask(1,q)
  assert.equal(hit.id,id)
  assert.equal(hit.title,'云端草稿备份保留 30 天')
  assert.ok(sent.includes('草稿副本能存放几天？'))
  assert.equal(memory.explain(1,q)[0].selected,true)
  assert.equal(memory.explain(1,'待办 #1',true)[0].selected,false)
  assert.deepEqual(await ask(1,'发票副本能存放几天？'),[])
  memory.update(1,{action:'delete',id})
  assert.equal(memory.explain(1,q)[0].selected,false)
})

test('semantic fallback only scores live project rows and resolves source status on every read',async t=>{
  const submitted=[]
  const {db,memory,create,ask}=fixture(t,async texts=>{
    submitted.push(...texts)
    return texts.map(()=>vector())
  })
  const first=create(1,'交付以前应取得两人批准')
  const other=create(2,'另一工程的三人审批')
  create(1,'审核中的候选规则',false)
  const query='谁可以放行变更？ 返回简短答复。'
  assert.equal((await ask(1,'两人批准'))[0].id,first)
  assert.equal(submitted.length,0)
  const [hit]=await ask(1,query)
  assert.equal(hit.match,'semantic')
  assert.equal(hit.id,first)
  assert.equal(hit.sources[0].status,'open')
  assert.deepEqual(submitted,['谁可以放行变更？','交付以前应取得两人批准'])
  assert.equal((await ask(2,query))[0].id,other)
  db.exec("UPDATE todos SET state='done' WHERE id=1")
  assert.equal((await ask(1,query))[0].sources[0].status,'done')
  const [updated]=memory.update(1,{action:'revise',id:first,text:'交付以前应取得四人批准'})
  memory.update(1,{action:'accept',id:updated.id})
  assert.equal((await ask(1,query))[0].id,updated.id)
  db.exec("UPDATE todos SET state='deleted' WHERE id=1")
  assert.deepEqual(await ask(1,query),[])
  assert.equal((await ask(2,query))[0].id,other)
})

test('an entry removed while embedding is in progress cannot return from cache',async t=>{
  let release
  const started=Promise.withResolvers()
  const {create,memory,ask}=fixture(t,async texts=>{
    await new Promise(resolve=>{release=resolve;started.resolve()})
    return texts.map(()=>vector())
  })
  const id=create(1,'发布限制三人批准')
  const pending=ask(1,'谁可以放行变更？')
  await started.promise
  memory.update(1,{action:'delete',id})
  release()
  assert.deepEqual(await pending,[])
  assert.deepEqual(await ask(1,'谁可以放行变更？'),[])
})

test('semantic fallback rejects unrelated, tied, mis-scoped and unavailable matches',async t=>{
  const {create,ask}=fixture(t,async texts=>texts.map(text=>vector(text.includes('彩虹')?1:0)))
  create(1,'草稿备份保存 17 天')
  assert.deepEqual(await ask(1,'彩虹是什么颜色？'),[])
  assert.deepEqual(await ask(1,'图片的副本多久可以归档？'),[])
  create(1,'另一个保管规则为十天')
  assert.deepEqual(await ask(1,'文件过多久会被清除？'),[])
  const offline=fixture(t,async()=>{throw Error('offline')})
  const id=offline.create(1,'草稿备份保存 17 天')
  assert.deepEqual(await offline.ask(1,'没写完的副本多久归档？'),[])
  assert.equal((await offline.ask(1,'草稿备份'))[0].id,id)
})

test('old context snapshots cannot carry obsolete claims through a later search or summary', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projects(id INTEGER PRIMARY KEY);
    CREATE TABLE todos(id INTEGER PRIMARY KEY,project INTEGER,state TEXT,evidence TEXT);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER,status TEXT,context TEXT);
    INSERT INTO projects VALUES(1),(2);
    INSERT INTO todos VALUES(1,1,'done','manual'),(2,2,'open','');
  `)
  const memory = createProjectMemory(db)
  const sources = [{kind:'todo', id:1}]
  const [draft] = memory.update(1,{action:'create',text:'草稿保存 17 天',sources})
  memory.update(1,{action:'accept',id:draft.id})
  const [hit] = memory.recall(1,'草稿')
  const save = (id, entry) => db.prepare("INSERT INTO runs VALUES (?,1,'done',?)").run(id,JSON.stringify([entry]))
  save(1,{retrievedMemory:[{...hit,sources}]}) // Pre-upgrade, no source state.
  save(2,{retrievedMemory:[{kind:'run',id:1}]})
  save(3,{projectHistory:{summaries:[{runs:[2]}]}})
  save(4,{run:3})
  save(5,{retrievedMemory:[hit]})
  save(6,{})
  const stale = memory.staleRun(1)
  assert.deepEqual([1,2,3,4,5,6].map(stale), [true,true,true,true,false,false])
  const key = memory.revision(1)
  db.exec("UPDATE todos SET state='done' WHERE id=2")
  assert.equal(memory.revision(1),key)
  db.exec("UPDATE todos SET state='open' WHERE id=1; UPDATE todos SET state='done' WHERE id=1")
  assert.notEqual(memory.revision(1),key)
  assert.equal(memory.staleRun(1)(5),true)
  const [valid] = memory.recall(1,'草稿')
  save(7,{retrievedMemory:[valid]})
  assert.equal(memory.staleRun(1)(7),false)
  memory.update(1,{action:'delete',id:draft.id})
  assert.equal(memory.staleRun(1)(7),true)
  assert.equal(memory.staleRun(1)(6),false)
  assert.deepEqual(memory.recall(1,'草稿'),[])
})

test('a manually rewritten mixed summary stays archived intact if its source boundaries are lost', () => {
  const mixed = { id:1, runs:[4,5], summary:'旧结论和新结论合并后的笔记' }
  const current = { id:2, runs:[6], summary:'其他任务' }
  const summaries = [mixed,current]
  assert.deepEqual(currentSummaries(summaries, id => id === 4), [current])
  assert.equal(summaries[0].summary,'旧结论和新结论合并后的笔记')
})
