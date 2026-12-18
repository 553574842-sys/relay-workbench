// Shipped inside the verified beta runtime. Called by the downloaded desktop
// executable with the startup mutex held and the old service stopped.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { betaVersion, fileHash, hash, newer } from './release-channel.mjs'
import { createUpdater } from './release-manager.mjs'

const { RELAY_BETA_EXE:exe, RELAY_BETA_DATA:dataDir, RELAY_BETA_ROOT:root,
  RELAY_BETA_PACKAGE:source, RELAY_BETA_SHA:sha256, RELAY_BETA_COMMIT:commit } = process.env
let db
try {
  const version=readFileSync(join(import.meta.dirname,'beta-version.txt'),'utf8')
  const bundle=basename(dirname(process.execPath))
  const key=hash(resolve(exe).toUpperCase())
  const database=join(dataDir,'workbench.sqlite')
  if (!betaVersion(version) || !existsSync(database) || basename(root)!==key ||
      realpathSync.native(exe).toLowerCase()!==resolve(exe).toLowerCase())
    throw Error('找不到匹配的测试版安装记录。请核对原安装目录。')
  db=new DatabaseSync(database)
  const row=db.prepare('SELECT state FROM relay_updates WHERE install=?').get(key)
  const old=JSON.parse(row?.state || '{}').current
  if(!old || !betaVersion(old.version) || old.sha256!==fileHash(exe))
    throw Error('旧版程序与安装记录不一致，已停止。')
  if(!newer(version,old.version))throw Error('已安装相同或更新的版本。请从开始菜单启动，回退请使用版本管理。')
  const bytes=readFileSync(source)
  const channel={
    check:async()=>({version,bundle,commit,sha256,size:bytes.length}),
    fetchPackage:async()=>bytes,
  }
  const updater=createUpdater({db,dataDir,installed:{...old,exe,root,bind:true},channel})
  const found=await updater.manage({action:'check'})
  if(found.sha256!==sha256)throw Error(found.message)
  await updater.manage({action:'install',sha256,confirm:true})
  updater.tick(true)
  if(!updater.tick(true))throw Error(updater.view().queued?'当前程序或项目数据仍在使用，请稍后再试。':updater.view().message)
}catch(error){
  process.stdout.write(String(error.message).slice(0,300))
  process.exitCode=1
}finally{db?.close()}
