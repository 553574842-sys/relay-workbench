import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs,{mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync,readdirSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hash,newer,releaseChannel,repository} from './release-channel.mjs'
import {createUpdater} from './release-manager.mjs'

const newerExe=Buffer.from('MZ-verified-test-data')
const oldExe=Buffer.from('MZ-original-test-data')
const version='v1.10.0'
const commit='c'.repeat(40)
const bundle='a'.repeat(64)
const info={schema:1,platform:'win-x64',version,commit,bundle,portable:true,sha256:hash(newerExe)}
const github='https://github.com/'+repository+'/releases/download/'+version+'/'
test('beta checks only published beta assets, orders numbers correctly and rejects damaged packages',async()=>{
  const tag='v1.3.0-beta.10',root='https://github.com/'+repository+'/releases/download/'+tag+'/'
  const files={'release.json':Buffer.from(JSON.stringify({...info,version:tag})),'RelayWorkbench.exe':newerExe}
  const assets=Object.entries(files).map(([name,bytes])=>({name,size:bytes.length,state:'uploaded',digest:'sha256:'+hash(bytes),browser_download_url:root+name}))
  const feed=[{tag_name:'v2.0.0',prerelease:false},{tag_name:'v2.0.1-beta.1',prerelease:true,draft:true},
    {tag_name:'v2.0.0-rc.1',prerelease:true},{tag_name:'v1.3.0-beta.9',prerelease:true},{tag_name:tag,prerelease:true,assets}]
  const beta=releaseChannel(async url=>{
    if(url==='https://api.github.com/repos/'+repository+'/releases?per_page=30')return Response.json(feed)
    assert.ok(url.startsWith(root))
    return new Response(files[url.slice(root.length)])
  })
  const release=await beta.check('v1.3.0-beta.2')
  assert.equal(release.version,tag)
  assert.equal(await beta.check(tag),null)
  assert.equal(newer('v1.3.0',tag),true)
  assert.throws(()=>newer('v1.3.0-beta.01',tag))
  assert.deepEqual(await beta.fetchPackage(release),newerExe)
  files['RelayWorkbench.exe']=oldExe
  await assert.rejects(beta.fetchPackage(release),/校验失败/)
})
function fake({manifest=info,change=()=>{},badDownload=false,status=200}={}){
  const files={'RelayWorkbench.exe':newerExe,'release.json':Buffer.from(JSON.stringify(manifest))}
  const assets=Object.entries(files).map(([name,body])=>({name,browser_download_url:github+name,digest:'sha256:'+hash(body),size:body.length,state:'uploaded'}))
  const release={tag_name:version,assets}
  change(release)
  return releaseChannel(async url=>{
    if(url==='https://api.github.com/repos/'+repository+'/releases/latest') return Response.json(release,{status})
    assert.ok(url.startsWith(github))
    const name=url.slice(github.length)
    return new Response(badDownload&&name.endsWith('.exe')?Buffer.alloc(newerExe.length):files[name])
  })
}
function sandbox(t){
  const root=mkdtempSync(join(tmpdir(),'relay-update-'))
  const dataDir=join(root,'data')
  mkdirSync(dataDir)
  const exe=join(root,'RelayWorkbench.exe')
  writeFileSync(exe,oldExe)
  const db=new DatabaseSync(join(dataDir,'workbench.sqlite'))
  db.exec("CREATE TABLE projects(name);INSERT INTO projects VALUES('original')")
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true})})
  const installed={exe,root:join(root,'updates'),version:'v1.2.0',bundle:'0'.repeat(64),commit:'b'.repeat(40),bind:true}
  const boot=(current={},channel=fake())=>createUpdater({db,dataDir,installed:{...installed,...current},channel})
  return {db,exe,dataDir,installed,boot}
}
test('stable release selection rejects bad checksums, alternate hosts, mismatched commits and personal builds',async()=>{
  assert.equal(newer('v1.9.0',version),false)
  assert.throws(()=>newer('nightly',version))
  assert.equal(await fake({status:404}).check('v1.0.0'),null)
  assert.equal(await fake({change:r=>r.prerelease=true}).check('v1.0.0'),null)
  for(const change of [r=>r.assets[0].digest='',r=>r.assets[1].browser_download_url='https://example.com/x',
    r=>r.assets[0].size=400*1024*1024,r=>r.assets.push(r.assets[0])])await assert.rejects(fake({change}).check('v1.0.0'))
  for(const fields of [{portable:false},{bundle:'no'},{schema:2},{commit:'abc+local'},{sha256:'x'},{version:'v2.0.0'}])
    await assert.rejects(fake({manifest:{...info,...fields}}).check('v1.0.0'))
  const broken=fake({badDownload:true})
  await assert.rejects(broken.fetchPackage(await broken.check('v1.0.0')),/校验失败/)
})

test('idle upgrade and rollback keep the bound directory, backups and new records; no default network',async t=>{
  const {db,exe,installed,boot,dataDir}=sandbox(t)
  const updater=boot()
  assert.equal(updater.view().automatic,false)
  assert.equal(updater.tick(true),false)
  const candidate=await updater.manage({action:'check'})
  assert.equal(candidate.candidate,version)
  await assert.rejects(updater.manage({action:'install',confirm:true,sha256:'wrong'}))
  await assert.rejects(updater.manage({action:'install',sha256:candidate.sha256}))
  await updater.manage({action:'install',confirm:true,sha256:candidate.sha256})
  await assert.rejects(updater.manage({action:'install',confirm:true,sha256:candidate.sha256}),/已有待执行/)
  assert.equal(updater.tick(false),false)
  assert.equal(updater.tick(true),false)
  assert.deepEqual(readFileSync(exe),oldExe)
  assert.equal(updater.tick(true),true)
  assert.equal(readFileSync(join(installed.root,'data-location.txt'),'utf8'),dataDir)
  assert.deepEqual(readFileSync(exe),newerExe)
  const next=boot({version,bundle,commit})
  const backup=new DatabaseSync(next.view().backup,{readOnly:true})
  try{assert.equal(backup.prepare('SELECT name FROM projects').get().name,'original')}finally{backup.close()}
  db.exec("INSERT INTO projects VALUES('added after update')")
  await next.manage({action:'rollback',confirm:true,sha256:next.view().previousHash})
  next.tick(true)
  assert.equal(next.tick(true),true)
  assert.deepEqual(readFileSync(exe),oldExe)
  assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get().n,2)
  assert.equal(boot().view().automatic,false)
})
test('a rejected update request cannot install, roll back or enable automatic updates after unlock',async t=>{
  for(const action of ['install','auto','rollback']){
    const {dataDir,boot,exe}=sandbox(t)
    let updater=boot()
    let {sha256}=await updater.manage({action:'check'})
    if(action==='rollback'){
      await updater.manage({action:'install',confirm:true,sha256})
      updater.tick(true)
      assert.equal(updater.tick(true),true)
      updater=boot({version,bundle,commit})
      sha256=updater.view().previousHash
    }
    const writer=new DatabaseSync(join(dataDir,'workbench.sqlite'))
    try{
      writer.exec('BEGIN IMMEDIATE')
      await assert.rejects(updater.manage({action,confirm:true,sha256,enabled:true}),/数据库|locked/)
    }finally{writer.close()}
    assert.equal(updater.view().queued,undefined,action)
    assert.equal(updater.view().automatic,false)
    assert.equal(updater.tick(true),false)
    assert.equal(updater.tick(true),false)
    assert.deepEqual(readFileSync(exe),action==='rollback'?newerExe:oldExe)
    assert.equal((await updater.manage({action,confirm:true,sha256,enabled:true})).queued,action==='auto'?'install':action)
    assert.equal(updater.tick(true),false)
    assert.equal(updater.tick(true),true)
    assert.deepEqual(readFileSync(exe),action==='rollback'?oldExe:newerExe)
  }
})

test('the retry window expires before replacement even when the lock clears between checks',async t=>{
  const {db,exe,installed,dataDir}=sandbox(t)
  let time=1000
  const updater=createUpdater({db,dataDir,installed,channel:fake(),now:()=>time})
  const {sha256}=await updater.manage({action:'check'})
  await updater.manage({action:'install',sha256,confirm:true})
  const lock=lockExecutable(t,exe)
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),false)
  time+=61000
  lock(false)
  assert.equal(updater.tick(true),false)
  assert.equal(updater.view().queued,undefined)
  assert.equal(updater.working(),false)
  assert.match(updater.view().message,/超时/)
  assert.deepEqual(readFileSync(exe),oldExe)
})

test('a blocked cancellation immediately drops the switch and persists the opt-out on unlock',async t=>{
  const {dataDir,boot,exe}=sandbox(t)
  const updater=boot()
  await updater.manage({action:'auto',enabled:true,confirm:true})
  const writer=new DatabaseSync(join(dataDir,'workbench.sqlite'))
  try {
    writer.exec('BEGIN IMMEDIATE')
    const state=await updater.manage({action:'cancel'})
    assert.equal(state.queued,undefined)
    assert.equal(state.automatic,false)
    assert.equal(updater.tick(true),false)
    assert.equal(updater.working(),true)
  }finally{writer.close()}
  assert.equal(updater.tick(true),false)
  assert.equal(updater.working(),false)
  assert.equal(boot().view().automatic,false)
  assert.deepEqual(readFileSync(exe),oldExe)
})

test('expiry during backup rolls back the switch record before the executable moves',async t=>{
  const {db,dataDir,installed,exe,boot}=sandbox(t)
  let time=1000
  const updater=createUpdater({db,dataDir,installed,channel:fake(),now:()=>time})
  const {sha256}=await updater.manage({action:'check'})
  await updater.manage({action:'install',sha256,confirm:true})
  const exec=db.exec.bind(db)
  t.mock.method(db,'exec',sql=>{
    if(sql==='BEGIN IMMEDIATE')time+=61000
    return exec(sql)
  })
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),false)
  assert.equal(db.isTransaction,false)
  assert.deepEqual(readFileSync(exe),oldExe)
  assert.match(boot().view().message,/超时/)
  assert.equal(boot().view().previous,undefined)
})

function lockExecutable(t,exe){
  const original=fs.renameSync
  let locked=true
  const move=t.mock.method(fs,'renameSync',(source,target)=>{
    if(locked && target===exe)throw Object.assign(Error('desktop open'),{code:'EBUSY'})
    return original(source,target)
  })
  syncBuiltinESMExports()
  t.after(()=>{move.mock.restore();syncBuiltinESMExports()})
  return value=>{locked=value}
}

test('a blocked upgrade or rollback backs up all later writes before retrying',async t=>{
  const {db,exe,dataDir,boot}=sandbox(t)
  const snapshots=()=>readdirSync(join(dataDir,'updates')).filter(name=>name.endsWith('.sqlite'))
  const rows=file=>{
    const copy=new DatabaseSync(file,{readOnly:true})
    try{return copy.prepare('SELECT name FROM projects ORDER BY rowid').all().map(r=>r.name)}
    finally{copy.close()}
  }
  const lock=lockExecutable(t,exe)
  const updater=boot()
  const candidate=await updater.manage({action:'check'})
  await updater.manage({action:'install',confirm:true,sha256:candidate.sha256})
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),false)
  assert.equal(snapshots().length,1,'a retry without changes must reuse the snapshot')
  assert.deepEqual(readFileSync(exe),oldExe)
  assert.equal(updater.tick(false),false)
  db.exec("INSERT INTO projects VALUES('during upgrade')")
  lock(false)
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),true)
  const next=boot({version,bundle,commit})
  const prior=next.view().backup
  assert.deepEqual(rows(prior),['original','during upgrade'])
  lock(true)
  await next.manage({action:'rollback',confirm:true,sha256:next.view().previousHash})
  assert.equal(next.tick(true),false)
  assert.equal(next.tick(true),false)
  const other=new DatabaseSync(join(dataDir,'workbench.sqlite'))
  try{other.exec("INSERT INTO projects VALUES('during rollback')")}finally{other.close()}
  lock(false)
  assert.equal(next.tick(true),true)
  const last=boot()
  assert.notEqual(last.view().backup,prior)
  assert.deepEqual(rows(prior),['original','during upgrade'])
  assert.deepEqual(rows(last.view().backup),['original','during upgrade','during rollback'])
  assert.deepEqual(readFileSync(exe),oldExe)
})

test('a concurrent commit between backup and replacement postpones the switch, a damaged snapshot is not reused',async t=>{
  const {db,exe,boot,dataDir}=sandbox(t)
  const updater=boot()
  const {sha256}=await updater.manage({action:'check'})
  await updater.manage({action:'install',sha256,confirm:true})
  const exec=db.exec.bind(db)
  let race=true
  t.mock.method(db,'exec',sql=>{
    if(race && sql==='BEGIN IMMEDIATE'){
      race=false
      const other=new DatabaseSync(join(dataDir,'workbench.sqlite'))
      try{other.exec("INSERT INTO projects VALUES('during backup')")}finally{other.close()}
    }
    return exec(sql)
  })
  assert.equal(updater.tick(true),false)
  assert.equal(updater.tick(true),false)
  assert.deepEqual(readFileSync(exe),oldExe)
  assert.equal(updater.view().queued,'install')
  const lock=lockExecutable(t,exe)
  const folder=join(dataDir,'updates')
  const old=new Set(readdirSync(folder))
  assert.equal(updater.tick(true),false)
  const fresh=readdirSync(folder).find(name=>!old.has(name))
  assert.ok(fresh)
  writeFileSync(join(folder,fresh),'truncated')
  lock(false)
  assert.equal(updater.tick(true),true)
  const copy=new DatabaseSync(boot({version,bundle,commit}).view().backup,{readOnly:true})
  try{assert.equal(copy.prepare('SELECT count(*) AS n FROM projects').get().n,2)}finally{copy.close()}
})

test('a real SQLite writer delays replacement and a timed out update stays cancelled after unlock',async t=>{
  for(const timeout of [false,true]){
    const {db,exe,installed,dataDir,boot}=sandbox(t)
    db.exec('PRAGMA journal_mode=WAL')
    let time=1000
    const updater=createUpdater({db,dataDir,installed,channel:fake(),now:()=>time})
    await updater.manage({action:'auto',enabled:true,confirm:true})
    const writer=new DatabaseSync(join(dataDir,'workbench.sqlite'))
    try {
      writer.exec("BEGIN IMMEDIATE;INSERT INTO projects VALUES('new work')")
      assert.equal(updater.tick(true),false)
      assert.equal(updater.tick(true),false)
      assert.equal(updater.view().queued,'install')
      assert.deepEqual(readFileSync(exe),oldExe)
      if(timeout){
        time+=61000
        assert.equal(updater.tick(true),false)
        assert.equal(updater.view().queued,undefined)
        assert.equal(updater.view().automatic,false)
        assert.match(updater.view().message,/数据库仍在使用/)
      }
      writer.exec('COMMIT')
    } finally {writer.close()}
    assert.equal(updater.tick(true),!timeout)
    assert.equal(updater.working(),false)
    if(timeout){
      assert.deepEqual(readFileSync(exe),oldExe)
      assert.equal(boot().view().automatic,false)
      assert.match(boot().view().message,/数据库仍在使用/)
    }else{
      assert.deepEqual(readFileSync(exe),newerExe)
      const copy=new DatabaseSync(boot({version,bundle,commit}).view().backup,{readOnly:true})
      try{assert.equal(copy.prepare('SELECT count(*) AS n FROM projects').get().n,2)}finally{copy.close()}
    }
  }
})

test('an unwritable switch record or failed commit leaves the verified original in place',async t=>{
  for(const blocked of ['record','commit']){
    const {db,exe,boot}=sandbox(t)
    const updater=boot()
    const {sha256}=await updater.manage({action:'check'})
    await updater.manage({action:'install',confirm:true,sha256})
    if(blocked==='record'){
      db.exec(`CREATE TRIGGER reject_switch BEFORE INSERT ON relay_updates
        WHEN json_extract(NEW.state,'$.current.version')='v1.10.0'
        BEGIN SELECT RAISE(ABORT,'record unavailable'); END;`)
    }else{
      const exec=db.exec.bind(db)
      t.mock.method(db,'exec',sql=>{
        if(sql==='COMMIT')throw Error('commit unavailable')
        return exec(sql)
      })
    }
    updater.tick(true)
    assert.equal(updater.tick(true),false)
    assert.deepEqual(readFileSync(exe),oldExe)
    assert.equal(db.isTransaction,false)
    assert.equal(boot().view().previous,undefined)
    assert.match(boot().view().message,/无法切换版本/)
  }
})

test('automatic updating requires opt-in, supports cancellation and checks both cached and running programs',async t=>{
  const {exe,installed,boot}=sandbox(t)
  const updater=boot()
  assert.equal((await updater.manage({action:'auto',enabled:true,confirm:true})).queued,'install')
  assert.equal((await updater.manage({action:'cancel'})).automatic,false)
  await updater.manage({action:'install',sha256:hash(newerExe),confirm:true})
  writeFileSync(join(installed.root,'packages',hash(newerExe)+'.exe'),'damaged')
  updater.tick(true)
  assert.equal(updater.tick(true),false)
  assert.match(updater.view().message,/校验失败/)
  assert.deepEqual(readFileSync(exe),oldExe)
  writeFileSync(join(installed.root,'packages',hash(newerExe)+'.exe'),newerExe)
  await updater.manage({action:'install',sha256:hash(newerExe),confirm:true})
  writeFileSync(exe,'replacement')
  updater.tick(true)
  assert.equal(updater.tick(true),false)
  assert.equal(readFileSync(exe,'utf8'),'replacement')
})
