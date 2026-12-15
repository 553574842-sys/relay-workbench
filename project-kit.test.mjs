import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {randomUUID,createHmac} from 'node:crypto'
import {createKit} from './project-kit.mjs'

function fixture(t){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec(`CREATE TABLE projects(id INTEGER PRIMARY KEY,cwd TEXT);
    INSERT INTO projects VALUES(1,'one'),(2,'two');
    CREATE TABLE todos(id INTEGER PRIMARY KEY,project INTEGER,title TEXT,state TEXT);
    CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER,status TEXT);
    CREATE TABLE relay_members(run INTEGER);
    CREATE TABLE relay_batches(id INTEGER PRIMARY KEY,project INTEGER,status TEXT);
    CREATE TABLE report_workflows(id INTEGER PRIMARY KEY,project INTEGER);
    CREATE TABLE report_runs(id INTEGER PRIMARY KEY,workflow INTEGER,status TEXT);`)
  const kit=createKit(db,{updated(){},transact:fn=>fn(),todoAdd:(p,title)=>db.prepare("INSERT INTO todos(project,title,state) VALUES(?,?,'open')").run(p,title).lastInsertRowid})
  return {db,kit,call:(action,item={},project=1)=>kit.manage({id:project},{...item,action})}
}
test('skills stay in the current project and respect edits, literal input and disable',t=>{
  const {call}=fixture(t)
  const [a]=call('save',{kind:'skill',name:'核对',task:'核对 {{input}}',agent:'claude'})
  assert.throws(()=>call('use',a,2))
  assert.throws(()=>call('use',a))
  assert.deepEqual(call('use',{...a,input:'$&'}),{message:'@claude 核对 $&'})
  const [b]=call('save',{...a,task:'核对文档'})
  assert.throws(()=>call('use',a))
  const [off]=call('toggle',b)
  assert.throws(()=>call('use',off))
  assert.deepEqual(call('remove',off),[])
  assert.throws(()=>call('save',{kind:'tool',name:'API',url:'https://example.com',token:'unsafe'}))
})
test('GitHub signed delivery checks repo, origin and signature and never duplicates or restores deleted tasks',t=>{
  const {db,kit,call}=fixture(t)
  const secret='RELAY_EVENTS_'+randomUUID().replaceAll('-','').toUpperCase()
  process.env[secret]=randomUUID()
  t.after(()=>{delete process.env[secret]})
  const [entry]=call('save',{kind:'github',name:'Issues',repo:'sample/tools',secret})
  const url='/api/events/github/'+entry.version
  const body=Buffer.from(JSON.stringify({action:'opened',issue:{number:2,title:'问题 @codex'},repository:{full_name:'Sample/Tools'}}))
  const headers={'x-github-event':'issues','x-github-delivery':randomUUID(),'x-hub-signature-256':'sha256='+createHmac('sha256',process.env[secret]).update(body).digest('hex')}
  const post=(other={},raw=body)=>kit.receive(url,{...headers,...other},raw)
  assert.throws(()=>post({origin:'https://example.com'}))
  assert.throws(()=>post({},Buffer.concat([body,Buffer.from(' ')])))
  const [other]=call('save',{...entry,id:undefined,repo:'sample/different'},2)
  assert.throws(()=>kit.receive('/api/events/github/'+other.version,headers,body))
  assert.equal(post().created,true)
  assert.equal(post().duplicate,true)
  assert.equal(kit.unread(),1)
  const [item]=kit.inbox({action:'list'}).items
  assert.equal(item.project,1)
  assert.equal(item.url,'https://github.com/sample/tools/issues/2')
  assert.ok(!item.title.includes('@'))
  db.exec("UPDATE todos SET state='deleted'")
  assert.equal(post({'x-github-delivery':randomUUID()}).duplicate,true)
  assert.equal(kit.inbox({action:'read',id:item.id}).items[0].url,null)
  assert.equal(kit.unread(),0)
  call('toggle',entry)
  assert.throws(()=>post())
})
test('notifications aggregate reports, stand-alone tasks and relays without duplicate member messages',t=>{
  const {db,kit}=fixture(t)
  db.exec(`INSERT INTO runs VALUES(1,1,'running'),(2,2,'running');
    INSERT INTO relay_members VALUES(2);
    INSERT INTO relay_batches VALUES(3,2,'running');
    INSERT INTO report_workflows VALUES(6,2);
    INSERT INTO report_runs VALUES(4,6,'running');
    UPDATE runs SET status='done';
    UPDATE runs SET status='done';
    UPDATE relay_batches SET status='paused';
    UPDATE report_runs SET status='failed';`)
  assert.equal(kit.unread(),3)
  const {items}=kit.inbox({action:'list'})
  assert.deepEqual(items.map(r=>[r.kind,r.ref,r.project]),[['report',4,2],['relay',3,2],['run',1,1]])
  assert.equal(kit.inbox({action:'list',before:items[1].id}).items.length,1)
})
