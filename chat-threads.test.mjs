import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createChatThreads } from './chat-threads.mjs'
import { parseDispatch, assertImagePrompt } from './assets/dispatch.mjs'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER,task TEXT,status TEXT);
    CREATE TABLE relay_members(run INTEGER PRIMARY KEY,batch INTEGER);
    CREATE TABLE relay_batches(id INTEGER PRIMARY KEY,name TEXT,status TEXT);
    INSERT INTO runs VALUES(1,1,'旧任务','done'),(2,2,'其他项目','done'),(3,1,'接力一','done'),(4,1,'接力二','done'),(5,1,'继续','done');
    INSERT INTO relay_members VALUES(3,11),(4,11);
    INSERT INTO relay_batches VALUES(11,'审阅','waiting');
  `)
  return {db,chat:createChatThreads(db)}
}

test('legacy standalone tasks and relays have independent threads and scoped continuations',t=>{
  const {chat}=fixture(t)
  assert.deepEqual(chat.list(1).map(x=>x.id),[5,3,1])
  assert.equal(chat.root(1,4),3)
  assert.throws(()=>chat.attach(1,5,2))
  assert.throws(()=>chat.attach(2,5,1))
  chat.attach(1,5,1)
  assert.equal(chat.root(1,5),1)
  assert.deepEqual(chat.list(1).map(x=>x.count),[2,2])
})

test('task management keeps review evidence intact and protects waiting tasks',t=>{
  const {db,chat}=fixture(t)
  const change=(action,data={})=>chat.manage(1,{id:1,action,...data})
  assert.throws(()=>change('archive',{id:3}))
  assert.throws(()=>change('delete',{id:3,confirm:true}))
  assert.throws(()=>change('rename',{id:2,name:'跨项目'}))
  assert.throws(()=>change('delete'))
  change('rename',{name:'重命名'})
  change('archive')
  assert.throws(()=>chat.active(1,1))
  change('delete',{confirm:true})
  assert.throws(()=>chat.active(1,1))
  change('restore')
  assert.equal(chat.active(1,1),1)
  assert.equal(createChatThreads(db).list(1).find(r=>r.id===1).title,'重命名')
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get().n,5)
})

test('all turns in a long thread retain one root across reloads',t=>{
  const {db,chat}=fixture(t)
  for(let id=6;id<=70;id++) {
    db.prepare("INSERT INTO runs VALUES(?,1,'继续','done')").run(id)
    chat.attach(1,id,id===6?1:id-1)
  }
  assert.equal(createChatThreads(db).list(1)[0].count,66)
})

test('the same dispatch grammar handles optional @, aliases, and actual step permissions',()=>{
  const parse=message=>parseDispatch({message,mode:'write'})
  const steps=parse('@Codex 改动 → Claude Code 复核 → @DSH 测试 → AGY 验收')
  assert.deepEqual(steps.map(s=>[s.agent,s.mode]),[['codex','write'],['claude','review'],['dsh','review'],['antigravity','review']])
  assert.deepEqual(parse('@Codex 改动 → @Claude 检查'),parse('@Codex 改动 → Claude 检查'))
  assert.throws(()=>parse('@GrokBot 下载'),/只读/)
  assert.equal(parse('@Codex keep a → b').length,1)
})

test('manual image requests cannot silently absorb the next stage',()=>{
  assert.throws(()=>parseDispatch({message:'@Midjourney 画图 → @Claude 检查'}),/手动导入/)
  assert.throws(()=>parseDispatch({message:'@Codex 复核 → Midjourney 画图'}),/手动导入/)
  assert.throws(()=>assertImagePrompt('海报 → Claude 配文'),/手动导入/)
  assert.doesNotThrow(()=>assertImagePrompt('画出 A → B'))
})
