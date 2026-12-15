import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createContextBudgets,allocateContext,formatContext,originalPage,requestedPage} from './context-budget.mjs'

test('capacity overrides follow the route, model and agent and do not change a connection',()=>{
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE runs(id INTEGER PRIMARY KEY); INSERT INTO runs VALUES (2)')
  const b=createContextBudgets(db)
  const route={id:'sample',model:'v1'}
  const current=()=>b.profile('claude',route)
  const p=current()
  assert.equal(p.limit,65536)
  assert.throws(()=>b.save(p,'stale',8192))
  assert.throws(()=>b.save(p,p.key,-2))
  b.save(p,p.key,8192)
  assert.equal(current().limit,4096)
  for(const other of [b.profile('claude',{...route,model:'v2'}),b.profile('dsh',route),b.profile('claude',{...route,id:'another'})])
    assert.equal(other.manual,undefined)
  b.record(2,{bytes:123})
  assert.deepEqual(b.read(2),{bytes:123})
  assert.equal(b.read(1),null)
  b.save(p,p.key,null)
  assert.deepEqual(current(),p)
  db.close()
})

test('requested and pinned todos and verified failures outrank old output, UTF-8 count matches payload',()=>{
  const original='测🌐'.repeat(6000)
  const raw=[{run:2,testFailure:{failedCases:['first'],log:'log'}},{run:4,output:original,task:'write'},
    {projectHistory:{pinned:{files:'src/main.js'},summaries:[{id:4,summary:original}]}},
    {openTodos:Array.from({length:50},(_,id)=>({id,title:'普通任务'.repeat(10),pinned:id===40})),omittedTodos:11},
    {retrievedMemory:[{kind:'memory',id:42,excerpt:original}]}]
  const constraints={active:[{id:2,text:'保留原色'}],version:'active'}
  const {entries,detail}=allocateContext(raw,constraints,{limit:4096},'继续',{requested:49})
  const text=formatContext(entries,constraints)
  assert.equal(Buffer.byteLength(text),detail.bytes)
  assert.ok(detail.bytes+detail.taskBytes<=detail.limit)
  const todo=entries.find(e=>e.openTodos)
  assert.deepEqual(todo.openTodos.slice(0,2).map(t=>t.id),[49,40])
  assert.equal(todo.openTodos.length+todo.omittedTodos,61)
  assert.match(text,/保留原色/)
  assert.match(text,/failedCases/)
  assert.match(text,/main.js/)
  assert.doesNotMatch(text,/retrievedMemory/)
  assert.ok(detail.omitted.some(s=>s.includes('记忆 #42')))
  assert.equal(raw[1].output,original)
  const cut=allocateContext([raw[1]],constraints,{limit:4096},'继续')
  assert.ok(cut.entries[0].output.isWellFormed())
  assert.ok(cut.detail.bytes+cut.detail.taskBytes<=4096)
  assert.ok(cut.detail.omitted.some(s=>s.includes('原文')))
})

test('required context stays intact with a visible soft budget overrun',()=>{
  const raw=[{run:1,handoffReport:{summary:'原样保留'.repeat(1000)}},{personalPreferences:['可选']}]
  const cut=allocateContext(raw,{active:[]},{limit:2048},'任务',{edited:[1]})
  assert.ok(cut.detail.protectedOverrun>0)
  assert.deepEqual(cut.entries,[raw[0]])
  assert.ok(cut.detail.omitted.some(m=>m.includes('仅交接编辑稿')))
})

test('bounded original output pages use explicit ranges, matched quotes and one specific authorization',()=>{
  const text='🌐'.repeat(8000)+'回执 3145'
  assert.equal(originalPage(1,text,'末尾').to,text.length)
  assert.equal(originalPage(1,text,'“回执”').text.endsWith('3145'),true)
  assert.equal(originalPage(1,text,'“未出现”'),null)
  assert.equal(originalPage(1,text,'从第 15002 字').text.isWellFormed(),true)
  assert.equal(originalPage(1,text,'从第 99999 字'),null)
  const request='<relay-read>{"run":9,"from":"tail"}</relay-read>'
  assert.equal(requestedPage(request,9),'tail')
  assert.equal(requestedPage(request.replace('"tail"','12001'),9),12001)
  assert.equal(requestedPage('example '+request,9),undefined)
  assert.throws(()=>requestedPage(request,10))
  assert.throws(()=>requestedPage(request,undefined))
  assert.throws(()=>requestedPage(request.replace('"tail"','-1'),9))
  assert.throws(()=>requestedPage(request.replace('9,','9,"project":2,'),9))
})
