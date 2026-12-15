import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, appendFileSync, readdirSync, rmSync} from 'node:fs'
import {zstdCompressSync} from 'node:zlib'
import {createSessionHistory} from './session-history.mjs'

function sample(t){
  const home=mkdtempSync(join(realpathSync.native(tmpdir()),'relay-acp-test-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=(...parts)=>{const p=join(home,...parts);mkdirSync(p,{recursive:true});return p}
  const cwd=dir('只读 测试'),id=randomUUID(),other=dir('other')
  const native={dsh:dir('dsh'),antigravity:dir('agy')}
  const history=createSessionHistory({native,codex:dir('codex'),claude:dir('claude'),dataDir:dir('data')})
  return {history,cwd,id,dir,other}
}
function frame(...rows){return zstdCompressSync(Buffer.from(rows.map(r=>JSON.stringify(r)+'\n').join('')))}

test('DSH concatenated sessions preserve roles, task evidence and working directory and ignore hidden context',async t=>{
  const {history,cwd,id,dir,other}=sample(t)
  const path=join(dir('dsh','sessions','group',id),'session.v4.jsonl.zstd')
  const time=Date.now()
  const meta={type:'session',version:4,id,cwd,delegationDepth:0}
  const user=(seq,kind,text)=>({type:'user/message',seq,time,data:{role:'user',source:{kind},content:[{type:'text',text}]}})
  writeFileSync(path,frame(meta,{type:'turn/start',seq:1,time},user(2,'runtime-context','hidden prompt'),user(3,'user','待办：检查异常恢复。')))
  const [item]=(await history.list()).items
  assert.equal(item.cwd,cwd)
  assert.equal((await history.nativeActivity(cwd,new Set()))[0].state,'running')
  assert.deepEqual(await history.nativeActivity(other,new Set()),[])
  assert.deepEqual(await history.nativeActivity(null,new Set([id])),[])
  appendFileSync(path,frame({type:'assistant/message',seq:4,time,data:{message:{role:'assistant',content:[
    {type:'reasoning',text:'hidden thought'},{type:'text',text:'reply api_key=hidden'}]}}},{type:'turn/end',seq:5,time}))
  await assert.rejects(history.read(item),/更新/)
  const original=readFileSync(path)
  const [next]=(await history.list()).items
  const {page,restore,fork}=await history.read({...next,fromOffset:3})
  assert.equal(fork,undefined)
  assert.equal(restore.length,2)
  assert.equal(page.todos.length,1)
  assert.equal(page.todos[0].offset,3)
  assert.doesNotMatch(JSON.stringify(page),/hidden/)
  assert.equal((await history.nativeActivity(cwd,new Set()))[0].state,'stopped')
  assert.deepEqual(readFileSync(path),original)
  await assert.rejects(history.learn(next,other,{accept(){}}),/当前项目/)
  const bad=randomUUID()
  writeFileSync(join(dir('dsh','sessions','group',bad),'session.v4.jsonl.zstd'),frame({...meta,id:bad,delegationDepth:1},user(1,'user','child')))
  assert.equal((await history.list()).items.length,1)
})

function varint(n){const bytes=[];while(n>=128){bytes.push(n%128|128);n=Math.floor(n/128)}return Buffer.from([...bytes,n])}
function pb(...rows){
  return Buffer.concat(rows.flatMap(([tag,value])=>{
    if(typeof value==='number')return [varint(tag*8),varint(value)]
    const buf=Buffer.from(value)
    return [varint(tag*8+2),varint(buf.length),buf]
  }))
}

test('Antigravity live WAL stays intact, unknown tools and nonmatching project metadata stay out',async t=>{
  const {history,cwd,id,dir,other}=sample(t)
  const folder=dir('agy','conversations')
  const path=join(folder,id+'.db')
  const db=new DatabaseSync(path)
  try{
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE trajectory_meta(cascade_id TEXT,trajectory_type INTEGER, source INTEGER);
      CREATE TABLE trajectory_metadata_blob(id TEXT,data BLOB);
      CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,step_format INTEGER,metadata BLOB,step_payload BLOB)`)
    db.prepare('INSERT INTO trajectory_meta VALUES(?,4,17)').run(id)
    const uri=pathToFileURL(cwd).href
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES('main',?)").run(pb([1,pb([1,uri])],[6,id],[7,uri]))
    const add=(idx,type,data)=>db.prepare('INSERT INTO steps VALUES(?,?,3,0,?,?)').run(idx,type,
      pb([1,pb([1,Math.floor(Date.now()/1000)])]),pb([1,type],[type===14?19:20,data]))
    add(0,14,pb([2,'待办：复查工作区。'],[3,'hidden context']))
    add(1,15,pb([3,'hidden thought'],[7,'hidden arguments']))
    assert.equal((await history.nativeActivity(null,new Set()))[0].state,'running')
    assert.equal((await history.nativeActivity(other,new Set())).length,0)
    add(2,15,pb([1,'hidden'],[8,'done']))
    const before=readdirSync(folder).map(f=>readFileSync(join(folder,f)))
    const [item]=(await history.list()).items
    assert.equal(item.agent,'antigravity')
    assert.equal((await history.nativeActivity(cwd,new Set()))[0].state,'stopped')
    const {page}=await history.read(item)
    assert.deepEqual(page.messages.map(r=>r.text),['待办：复查工作区。','done'])
    assert.doesNotMatch(JSON.stringify(page),/hidden/)
    assert.deepEqual(readdirSync(folder).map(f=>readFileSync(join(folder,f))),before)
    db.prepare('UPDATE trajectory_metadata_blob SET data=?').run(pb([1,pb([1,uri])],[6,id],[7,pathToFileURL(other).href]))
    assert.equal((await history.list()).items.length,0)
    await assert.rejects(history.read(item))
  }finally{db.close()}
})
