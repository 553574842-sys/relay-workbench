import {DatabaseSync} from 'node:sqlite'
import {randomUUID} from 'node:crypto'
import {lstatSync,realpathSync} from 'node:fs'
import {resolve,relative,isAbsolute} from 'node:path'
import {formatReport,matchArticles,readData,request} from './scheduled-reports.mjs'

export const dataNames={http:'HTTP 取数',sqlite:'SQLite 查询',knowledge:'查询知识库',report:'生成报告',webhook:'投递报告',plugin:'调用插件'}
export const sendsData=op=>op==='webhook'||op==='plugin'
function text(v,max,optional=false) {
  if(typeof v!=='string' || v.length>max || (!optional&&!v.trim())) throw Error('请检查数据节点的必填字段与长度。')
  return v.trim()
}
const validName=/^[\p{L}_][\p{L}_\p{N}]{0,62}$/u
export function normalizeData(node) {
  const {op}=node
  if(op==='knowledge') return {query:text(node.query,240)}
  if(op==='sqlite') {
    const file=text(node.file,250), table=text(node.table,64),column=text(node.column??'',64,true)
    const limit=node.limit??20
    if(!/\.(db|sqlite|sqlite3)$/i.test(file)||file.split(/[\\/]/).some(part=>!part||part.startsWith('.')||part.includes(':')))
      throw Error('请使用项目内数据库的相对路径。')
    if(!validName.test(table)||column&&!validName.test(column)||!Number.isInteger(limit)||limit<1||limit>100)
      throw Error('请使用实际表名和列名，最多读取 100 条。')
    return {file,table,column,limit,value:text(node.value??'',4000,true)}
  }
  if(op==='report') return {title:text(node.title,100),query:text(node.query??'',240,true),value:text(node.value,12000)}
  const address=text(node.url,2048)
  if(/[{}\r\n]/.test(address)) throw Error('请使用固定的接口地址，变量只能用于内容。')
  let url
  try { url=new URL(address) } catch { throw Error('接口地址无效。') }
  if(url.username||url.password||url.hash||[...url.searchParams.keys()].some(k=>/token|secret|pass|key|auth|signature/i.test(k))||
    !(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))
    throw Error('使用 HTTPS 或本机 HTTP 地址，凭证请使用环境变量。')
  const token=text(node.token??'',96,true)
  if(token&&!/^RELAY_FLOW_[A-Z0-9_]+$/.test(token)) throw Error('仅可指定 RELAY_FLOW_ 开头的专用密钥变量。')
  return {url:url.href,token,...(sendsData(op)&&{value:text(node.value,12000)})}
}

// Only ordinary project tables. Reject junctions, attached paths and virtual tables.
export function tableRows(cwd,node,value) {
  const root=realpathSync(cwd)
  let file=root
  for(const part of node.file.split(/[\\/]/)) {
    file=resolve(file,part)
    const info=lstatSync(file)
    if(info.isSymbolicLink()) throw Error('不读取链接文件或目录。')
  }
  const path=realpathSync(file)
  const rel=relative(root,path)
  const info=lstatSync(path)
  if(!rel||rel.startsWith('..')||isAbsolute(rel)||!info.isFile()||info.nlink!==1) throw Error('数据库必须在当前项目内。')
  const db=new DatabaseSync(path,{readOnly:true,allowExtension:false})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=500')
    const table=db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?").get(node.table)
    if(!table||/^sqlite_/i.test(table.name)) throw Error('找不到项目数据表。')
    const columns=db.prepare('SELECT name FROM pragma_table_info(?)').all(table.name)
    if(node.column&&!columns.some(c=>c.name===node.column)) throw Error('找不到筛选列。')
    if(node.column&&typeof value!=='string'&&!Number.isFinite(value)) throw Error('筛选值需要文本或数字。')
    const where=node.column?' WHERE "'+node.column+'"=?':''
    const query=db.prepare('SELECT * FROM main."'+table.name+'"'+where+' LIMIT ?')
    const rows=[]
    let bytes=0
    for(const row of query.iterate(...(node.column?[value]:[]),node.limit)) {
      if(Object.values(row).some(v=>v instanceof Uint8Array)) throw Error('不支持二进制字段。')
      bytes+=Buffer.byteLength(JSON.stringify(row))
      if(bytes>64000) throw Error('查询数据过大，请缩小范围。')
      rows.push({...row})
    }
    return rows
  } finally {db.close()}
}

function sanitize(data,token) {
  const secret=token&&process.env[token]
  return JSON.parse(JSON.stringify(data,(key,value)=>{
    if(/password|secret|token|cookie|api.?key|authorization|密钥|密码/i.test(key))return '[已隐藏]'
    return secret&&typeof value==='string'?value.replaceAll(secret,'[已隐藏]'):value
  }))
}
export function createDataNodes(db,fetcher=fetch) {
  db.exec('CREATE TABLE IF NOT EXISTS flow_deliveries(batch INTEGER NOT NULL, path TEXT NOT NULL, ticket TEXT UNIQUE, status INTEGER, PRIMARY KEY(batch,path))')
  const docs=db.prepare('SELECT id,title,body FROM report_documents WHERE project=? ORDER BY id DESC')
  const lookup=(project,q)=>q?matchArticles(docs.all(project),text(q,240)):[]
  const begin=db.prepare('INSERT OR IGNORE INTO flow_deliveries(batch,path,ticket) VALUES(?,?,?)')
  const complete=db.prepare('UPDATE flow_deliveries SET status=? WHERE ticket=?')
  return async function perform(target,batch,key,node,value,bind) {
    const {op,token,url}=node
    if(op==='sqlite') return sanitize(tableRows(target.cwd,node,value))
    if(op==='knowledge') return lookup(target.id,bind(node.query))
    if(op==='report') {
      const title=text(bind(node.title),100)
      const sources=lookup(target.id,bind(node.query))
      return {title,report:formatReport({name:title},value,sources),sources:sources.map(({id,title})=>({id,title}))}
    }
    if(op==='http') {
      const res=await request(fetcher,url,{method:'GET',token},'取数')
      return sanitize(await readData(res),token)
    }
    if(!sendsData(op)) throw Error('不支持的数据节点。')
    const ticket=randomUUID()
    if(!begin.run(batch,key,ticket).changes) throw Error('此节点已尝试投递，恢复时不会自动重复发送，请先向接收端核对。')
    const res=await request(fetcher,url,{method:'POST',token,headers:{'content-type':'application/json','idempotency-key':ticket},
      body:JSON.stringify(value)},node.task)
    complete.run(res.status,ticket)
    if(op==='plugin'&&res.status!==204)return sanitize(await readData(res),token)
    await res.body?.cancel().catch(()=>{})
    return {status:res.status,ticket}
  }
}
