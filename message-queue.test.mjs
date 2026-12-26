import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createChatThreads } from './chat-threads.mjs'
import { createMessageQueue } from './message-queue.mjs'
import { createRecovery } from './session-recovery.mjs'
import { parseDispatch } from './assets/dispatch.mjs'
import { setImmediate as flush } from 'node:timers/promises'

function setup(t) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY,cwd TEXT);
    INSERT INTO projects VALUES(1,'alpha'),(2,'beta');
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER,task TEXT,agent TEXT DEFAULT 'codex',
      mode TEXT DEFAULT 'review',status TEXT DEFAULT 'running',created TEXT,output TEXT);
    CREATE TABLE relay_members(run INTEGER PRIMARY KEY,batch INTEGER);
    CREATE TABLE relay_batches(id INTEGER PRIMARY KEY,name TEXT,status TEXT);
    INSERT INTO runs(id,project,task) VALUES(1,1,'first'),(2,2,'other');`)
  const chats=createChatThreads(db)
  const control={stamp:'original',calls:[]}
  const queue=createMessageQueue(db,{
    updated(){},idle:()=>true,prepare:()=>control.block,
    snapshot(project,data) {
      const [step]=parseDispatch(data)
      return {agent:step.agent,step,stamp:control.stamp}
    },
    dispatch(project,thread,step,consume) {
      db.exec('BEGIN')
      try {
        const id=db.prepare('INSERT INTO runs(project,task,agent,mode) VALUES(?,?,?,?)')
          .run(project,step.task,step.agent,step.mode).lastInsertRowid
        consume(id)
        if(control.fail) throw Error('failed to commit')
        chats.attach(project,id,thread)
        db.exec('COMMIT')
        control.calls.push(step)
      } catch(err) { db.exec('ROLLBACK'); throw err }
    },
  })
  const view=()=>queue.show(1)[0]
  const change=(action,data={})=>queue.manage(1,{version:view()?.version,thread:1,action,...data})
  const add=task=>change('add',{message:'@Codex '+task,mode:'review',anchor:1})
  const finish=async (id=1,status='done')=>{
    db.prepare('UPDATE runs SET status=? WHERE id=?').run(status,id)
    queue.tick()
    await flush()
  }
  return {db,control,queue,view,change,add,finish,chats}
}

test('invalid Grok queue additions and edits never replace the last valid message',t=>{
  const {change,view}=setup(t)
  const data={message:'@GrokBot 请下载最新文件并检查',mode:'review',anchor:1}
  assert.throws(()=>change('add',data),/无法下载或操作文件/)
  assert.equal(view(),undefined)
  change('add',{...data,message:'@GrokBot 请检查下载页面'})
  const original=view()
  assert.throws(()=>change('edit',{...data,id:original.items[0].id}),/无法下载或操作文件/)
  assert.deepEqual(view(),original)
})

test('queue scopes edits, preserves permissions and claims each turn exactly once',async t=>{
  const {queue,change,add,view,control,finish,chats}=setup(t)
  add('one')
  const old=view()
  add('two')
  assert.throws(()=>change('delete',{id:old.items[0].id,version:old.version}),/已更新/)
  assert.throws(()=>queue.manage(2,{thread:1,action:'delete',id:view().items[0].id}),/原任务/)
  assert.deepEqual(queue.show(2),[])
  assert.throws(()=>change('edit',{id:view().items[0].id,message:'@Claude something'}),/Agent/)
  change('up',{id:view().items[1].id})
  change('edit',{id:view().items[0].id,message:'@Codex amended',mode:'write'})
  add('delete')
  change('delete',{id:view().items.at(-1).id})
  queue.tick()
  assert.equal(control.calls.length,0)
  await finish()
  queue.tick()
  await flush()
  assert.deepEqual(control.calls,[{task:'amended',mode:'review',agent:'codex'}])
  await finish(3)
  assert.equal(control.calls[1].task,'one')
  assert.equal(chats.root(1,4),1)
  assert.equal(view(),undefined)
})

test('completion crossing a queue request does not lose the message or deliver to a later turn',async t=>{
  const {control,queue,add,finish}=setup(t)
  await finish()
  add('at-boundary')
  queue.tick()
  await flush()
  assert.deepEqual(control.calls.map(c=>c.task),['at-boundary'])
  assert.throws(()=>add('stale'),/轮次/)
})

test('an edit during async recall retires the stale send and configuration drift freezes the queue',async t=>{
  const {control,queue,view,add,change,finish}=setup(t)
  let release
  control.block=new Promise(resolve=>{release=resolve})
  add('first')
  await finish()
  change('edit',{id:view().items[0].id,message:'@Codex updated'})
  release()
  await flush()
  assert.equal(control.calls.length,0)
  control.stamp='different'
  queue.tick()
  await flush()
  assert.match(view().reason,/连接/)
  assert.throws(()=>change('resume'),/连接/)
  control.stamp='original'
  change('resume')
  queue.tick()
  await flush()
  assert.equal(control.calls[0].task,'updated')
})

test('failure, interruption and restart require deliberate resume, and a rolled-back claim keeps the message',async t=>{
  const {db,control,queue,add,view,change,finish}=setup(t)
  add('retained')
  await finish(1,'failed')
  assert.match(view().reason,/未正常/)
  change('resume')
  queue.recover()
  assert.match(view().reason,/重启/)
  queue.tick()
  assert.equal(control.calls.length,0)
  change('resume')
  control.fail=true
  await finish(1,'interrupted')
  assert.match(view().reason,/failed to commit/)
  assert.equal(view().items.length,1)
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get().n,2)
  control.fail=false
  change('resume')
  queue.tick()
  await flush()
  assert.equal(control.calls.length,1)
})

test('a multi-stage relay cannot dispatch follow-ups while waiting for a human decision',async t=>{
  const {db,queue,add,change,view,control}=setup(t)
  db.exec("INSERT INTO relay_batches VALUES(11,'example','running'); INSERT INTO relay_members VALUES(1,11)")
  add('later')
  db.exec("INSERT INTO runs(id,project,task,status) VALUES(3,1,'review','done'); INSERT INTO relay_members VALUES(3,11)")
  queue.tick()
  db.exec("UPDATE relay_batches SET status='waiting'")
  queue.tick()
  assert.match(view().reason,/接力/)
  assert.throws(()=>change('resume'),/确认/)
  db.exec("UPDATE relay_batches SET status='confirmed'")
  queue.tick()
  assert.equal(control.calls.length,0)
  change('resume')
  queue.tick()
  await flush()
  assert.equal(control.calls.length,1)
})

test('recovery preserves partial output, isolates projects and never reopens a superseded turn',t=>{
  const {db,chats}=setup(t)
  const recovery=createRecovery(db)
  recovery.watch(1,'route')
  recovery.checkpoint(new Map([[1,{output:'saved'}]]))
  assert.equal(recovery.list().length,0)
  db.exec("UPDATE runs SET status='interrupted'")
  assert.equal(db.prepare('SELECT output FROM runs WHERE id=1').get().output,'saved')
  assert.equal(recovery.get(1,1).stamp,'route')
  assert.equal(recovery.get(2,1),undefined)
  assert.throws(()=>recovery.clear(2,1))
  db.exec("INSERT INTO runs(id,project,task) VALUES(3,1,'newer')")
  chats.attach(1,3,1)
  assert.equal(recovery.list().length,0)
  assert.throws(()=>recovery.clear(1,1))
  recovery.watch(2,'other')
  recovery.clear(2,2)
  assert.throws(()=>recovery.clear(2,2))
})
