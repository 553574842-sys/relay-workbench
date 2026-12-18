import {basename,dirname,join,resolve} from 'node:path'
import {copyFileSync,constants,existsSync,lstatSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {newer,releaseChannel,fileHash,hash,betaVersion} from './release-channel.mjs'

const digest=/^[a-f0-9]{64}$/
const databaseBusy=error=>error.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255)
function safeFile(file) {
  const info=lstatSync(file)
  if(!info.isFile()||info.isSymbolicLink()||info.size>200*1024*1024)throw Error('程序文件已变化，请重新核对。')
}
function verify(file,expected){
  safeFile(file)
  if(!digest.test(expected)||fileHash(file)!==expected)throw Error('程序校验失败，未替换。')
}
function ensure(folder){
  mkdirSync(folder,{recursive:true})
  if(lstatSync(folder).isSymbolicLink())throw Error('更新目录不能是链接。')
}
function exclusiveCopy(src,to,expected) {
  if(!existsSync(to))copyFileSync(src,to,constants.COPYFILE_EXCL)
  verify(to,expected)
}

export function installedPackage(bundle,commit) {
  const {WORKBENCH_EXE:exe,WORKBENCH_RELEASE:version,WORKBENCH_UPDATE_ROOT:root}=process.env
  if(!exe||!root||!version||!digest.test(bundle)||basename(dirname(process.execPath))!==bundle||
    resolve(process.argv[1]||'')!==join(dirname(process.execPath),'workbench','server.mjs'))return
  return {exe,root,version,bundle,commit,bind:process.env.WORKBENCH_BIND_DATA==='1',runtime:dirname(process.execPath)}
}

// The launched executable is the only destination. Requests cannot choose a URL, path or file.
export function createUpdater({db,dataDir,installed,channel=releaseChannel(),now=Date.now}) {
  if(!installed)return {enabled:false,working:()=>false,view:()=>({enabled:false}),tick:()=>false,
    manage:()=>{throw Error('请从正式桌面程序打开版本管理。')}}
  const {exe,root,version,bundle,commit,bind,runtime}=installed
  const key=hash(resolve(exe).toUpperCase())
  const shelf=join(root,'packages')
  const archive=sha=>{if(!digest.test(sha))throw Error('更新记录无效。');return join(shelf,sha+'.exe')}
  db.exec('CREATE TABLE IF NOT EXISTS relay_updates (install TEXT PRIMARY KEY, state TEXT NOT NULL)')
  const save=db.prepare('INSERT OR REPLACE INTO relay_updates VALUES(?,?)')
  const state=JSON.parse(db.prepare('SELECT state FROM relay_updates WHERE install=?').get(key)?.state||'{}')
  let checking=false,queued,found,deadline,pendingSave=false
  function persist(next=state){
    save.run(key,JSON.stringify(next))
    Object.assign(state,next)
    pendingSave=false
  }
  function saveWhenReady(){
    try { persist() }
    catch(error){
      if(!databaseBusy(error))throw error
      pendingSave=true
    }
  }
  const base={version,bundle,commit}
  const original=fileHash(exe)
  if(state.current?.sha256!==original) {
    if(state.current)state.message='当前程序由其他方式更新，旧回退入口已停用。'
    state.current={...base,sha256:original}
    delete state.previous
    persist()
  }
  const view=()=>({enabled:true,...base,automatic:state.automatic===true,checked:state.checked,checking,
    previous:state.previous?.version,previousHash:state.previous?.sha256,
    candidate:found?.version,sha256:found?.sha256,source:found?.commit,queued:queued?.action,
    message:state.message,backup:state.backup})
  function queue(action,info) {
    queued={action,info}
    deadline=null
  }
  async function check(automatic) {
    checking=true
    found=undefined
    try {
      const release=await channel.check(version)
      state.checked=now()
      if(!release) { state.message='未发现可安装的更高版本。';return }
      if(betaVersion(release.version)!==betaVersion(version)||!newer(release.version,version)||!digest.test(release.bundle)||!digest.test(release.sha256)||
          !/^[0-9a-f]{40}$/.test(release.commit)) throw Error('发布版本信息无效。')
      const bytes=await channel.fetchPackage(release)
      if(bytes.length!==release.size||hash(bytes)!==release.sha256||bytes[0]!==77||bytes[1]!==90)throw Error('安装包校验失败。')
      ensure(root);ensure(shelf)
      const file=archive(release.sha256)
      if(!existsSync(file))writeFileSync(file,bytes,{flag:'wx'})
      verify(file,release.sha256)
      const {version:tag,bundle:next,sha256,commit:source}=release
      found={version:tag,bundle:next,sha256,commit:source}
      state.message='新版已下载，程序和发布清单校验通过。'
    }catch(e){
      state.checked=now()
      state.message='检查未完成。'+String(e.message).slice(0,200)
    }finally{checking=false;saveWhenReady()}
    if(found&&automatic&&state.automatic)queue('install',found)
  }
  async function manage(input) {
    const {action,confirm,sha256}=input
    if(checking)throw Error('正在检查更新，请稍后重试。')
    if(action==='cancel'){
      queued=undefined
      state.automatic=false
      state.message='已取消待执行的版本切换，自动更新已关闭。'
      saveWhenReady()
    } else if(queued)throw Error('已有待执行操作，请先取消。')
    else if(action==='auto'&&typeof input.enabled==='boolean'&&confirm===true){
      // Do not start a download or schedule a switch before the opt-in is durable.
      persist({...state,automatic:input.enabled,message:input.enabled?'已启用自动更新。':'已关闭自动更新。'})
      if(input.enabled)await check(true)
    } else if(action==='check')await check(false)
    else if(['install','rollback'].includes(action)&&confirm===true){
      const info=action==='install'?found:state.previous
      if(!info||info.sha256!==sha256)throw Error('待安装版本已变化，请重新核对。')
      verify(archive(sha256),sha256)
      persist(action==='rollback'?{...state,automatic:false}:state)
      queue(action,info)
    } else throw Error('请核对版本并确认操作。')
    return view()
  }
  function preserveData(){
    const path=join(root,'data-location.txt')
    if(bind) {
      if(!existsSync(path))writeFileSync(path,resolve(dataDir),{flag:'wx'})
      safeFile(path)
      if(readFileSync(path,'utf8')!==resolve(dataDir))throw Error('原数据目录与本次绑定不符。')
    }
    if(runtime){
      const tool=join(runtime,'tools','ai-usagebar.exe')
      if(existsSync(tool)) {
        const dest=join(root,'tools')
        ensure(dest)
        for(const file of ['ai-usagebar.exe','ai-usagebar-LICENSE.txt']){
          const src=join(runtime,'tools',file), to=join(dest,file)
          if(!existsSync(to))exclusiveCopy(src,to,fileHash(src))
        }
      }
    }
  }
  // Windows may keep the desktop executable open for several retries. A
  // project can still change in this interval, including through another
  // SQLite connection. Reuse a backup only for the exact same database state.
  const revision=db.prepare(`SELECT total_changes() || ':' || data_version || ':' || schema_version AS id
    FROM pragma_data_version, pragma_schema_version`)
  function backupIdentity(file) {
    const info=lstatSync(file,{bigint:true,throwIfNoEntry:false})
    return info?.isFile() && info.size>0n
      ? [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':') : null
  }
  function currentBackup() {
    const id=revision.get().id
    const cached=queued.backup
    if(cached?.revision===id && backupIdentity(cached.file)===cached.identity)return cached
    const folder=join(dataDir,'updates')
    ensure(folder)
    const file=join(folder,'before-'+randomUUID()+'.sqlite')
    db.prepare('VACUUM INTO ?').run(file)
    const identity=backupIdentity(file)
    if(!identity)throw Error('未能确认项目备份，已保留当前版本。')
    return queued.backup={file,identity,revision:id}
  }
  function checkDeadline() {
    if(now()>=deadline)throw Error(queued.waitingForDatabase?'项目数据库仍在使用，等待超时，请稍后重试。':'等待版本切换超时，请稍后重试。')
  }
  function replace(next) {
    ensure(root);ensure(shelf)
    const source=archive(next.sha256)
    verify(source,next.sha256)
    verify(exe,original)
    exclusiveCopy(exe,archive(original),original)
    preserveData()
    const stage=join(dirname(exe),'.relay-'+randomUUID()+'.tmp')
    const previous=state.current
    let staged=false
    try {
      copyFileSync(source,stage,constants.COPYFILE_EXCL)
      staged=true
      verify(stage,next.sha256)
      const backup=currentBackup()
      verify(exe,original)
      // Exclude other writers until the file swap and its record agree.
      db.exec('BEGIN IMMEDIATE')
      try {
        if(revision.get().id!==backup.revision || backupIdentity(backup.file)!==backup.identity)
          throw Object.assign(Error('项目数据或备份已变化，请重试。'),{code:'EBUSY'})
        const switched={...state,previous,current:next,backup:backup.file,
          message:'已切换到 '+next.version+'。原项目数据已保留。'}
        save.run(key,JSON.stringify(switched))
        // total_changes includes our own write even if a file lock forces rollback.
        backup.revision=revision.get().id
        checkDeadline()
        renameSync(stage,exe)
        staged=false
        db.exec('COMMIT')
        Object.assign(state,switched)
        pendingSave=false
        queued=undefined
      } catch(error) {
        if(db.isTransaction)db.exec('ROLLBACK')
        if(!staged){
          // A failed database commit must not leave an unrecorded upgrade.
          copyFileSync(archive(original),stage,constants.COPYFILE_EXCL)
          staged=true
          verify(stage,original)
          verify(exe,next.sha256)
          renameSync(stage,exe)
          staged=false
        }
        throw error
      }
    } finally { if(staged)unlinkSync(stage) }
  }
  function tick(idle) {
    if(checking)return false
    if(pendingSave && !queued){saveWhenReady();return false}
    if(!queued){
      if(state.automatic&&now()-(state.checked||0)>86400000)void check(true)
      return false
    }
    if(!idle){deadline=null;delete queued.waitingForDatabase;return false}
    if(!deadline){deadline=now()+60000;return false}
    try{
      checkDeadline()
      replace(queued.info)
      return true
    }catch(e){
      if((databaseBusy(e)||['EBUSY','EACCES','EPERM'].includes(e.code))&&now()<deadline){
        queued.waitingForDatabase=databaseBusy(e)
        return false
      }
      state.message='无法切换版本。'+(databaseBusy(e)?'项目数据库仍在使用，请稍后重试。':String(e.message).slice(0,200))
      state.automatic=false
      queued=undefined
      saveWhenReady()
      return false
    }
  }
  return {enabled:true,manage,view,tick,working:()=>checking||!!queued||pendingSave}
}
