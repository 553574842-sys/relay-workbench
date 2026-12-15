import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,readFileSync,writeFileSync,rmSync,mkdirSync} from 'node:fs'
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
