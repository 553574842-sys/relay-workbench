import {DatabaseSync} from 'node:sqlite'
import {lstat, readdir, mkdtemp, readFile, copyFile, unlink, rmdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {zstdDecompress} from 'node:zlib'
import {promisify} from 'node:util'

const decompress=promisify(zstdDecompress)
const sidPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const mb=1024*1024
const utf8=new TextDecoder('utf-8',{fatal:true})

async function directory(path,warnings){
  try{return await readdir(path,{withFileTypes:true})}
  catch(error){if(error.code!=='ENOENT')warnings.add('部分会话目录无法读取');return []}
}
export async function acpSources({dsh,antigravity},warnings){
  const sources=[]
  if(dsh){
    const root=join(dsh,'sessions')
    for(const folder of await directory(root,warnings)){
      if(!folder.isDirectory())continue
      const group=join(root,folder.name)
      for(const session of await directory(group,warnings)){
        if(session.isDirectory()&&sidPattern.test(session.name))
          sources.push({agent:'dsh',file:join(group,session.name,'session.v4.jsonl.zstd'),sid:session.name})
      }
    }
  }
  if(antigravity){
    const dir=join(antigravity,'conversations')
    for(const file of await directory(dir,warnings)){
      const sid=file.name.slice(0,-3)
      if(file.isFile()&&file.name.endsWith('.db')&&sidPattern.test(sid))
        sources.push({agent:'antigravity',file:join(dir,file.name),sid})
    }
  }
  return sources
}

export async function acpStamp({file,agent}){
  const files=[await lstat(file)]
  if(agent==='antigravity'){
    try{files.push(await lstat(file+'-wal'))}catch(e){if(e.code!=='ENOENT')throw e}
  }
  if(files.some(f=>!f.isFile()))throw Error('会话文件不可用。')
  return {size:files.reduce((sum,f)=>sum+f.size,0),updated:Math.max(...files.map(f=>f.mtimeMs)),wal:files.length>1,
    key:files.map(f=>[f.ino,f.size,f.mtimeMs,f.ctimeMs].join(':')).join('/')}
}

function turn(){
  const result={rows:[],state:'unknown',updatedAt:0,title:''}
  let length=0
  function status(state,time){
    if(!Number.isFinite(time)||time<=0||time>Date.now()+30000)return
    result.state=state
    result.updatedAt=time
  }
  function add(offset,role,text,time){
    if(!text||!Number.isSafeInteger(offset)||offset<0||offset<=(result.rows.at(-1)?.offset??-1))return
    if(!Number.isFinite(time)||time<=0||time>Date.now()+30000)return
    length+=text.length
    if(result.rows.length>=30000||length>32*mb)throw Error('会话过长。')
    result.rows.push({offset,role,text,time:new Date(time).toISOString()})
  }
  return {result,status,add}
}

async function dshLog({file,sid}){
  const data=await readFile(file)
  const {result,status,add}=turn()
  let meta,carry=Buffer.alloc(0),length=0
  function consume(line){
    if(!line.length)return
    const row=JSON.parse(utf8.decode(line))
    if(!meta){
      if(row.type!=='session'||row.version!==4||row.id!==sid||row.delegationDepth!==0||row.isSeeded)return false
      meta=row
      return
    }
    if(row.type==='session')throw Error('重复的会话头。')
    if(row.type==='turn/start')status('running',row.time)
    if(row.type==='turn/end')status('stopped',row.time)
    const user=row.type==='user/message'
    if(!user&&row.type!=='assistant/message')return
    const msg=user?row.data:row.data?.message
    if(!msg||user&&msg.source?.kind!=='user'||msg.role!==(user?'user':'assistant')||!Array.isArray(msg.content))return
    const text=msg.content.filter(b=>b?.type==='text'&&typeof b.text==='string').map(b=>b.text).join('\n')
    add(row.seq,msg.role,text,row.time)
  }
  // Each append can be a separate Zstandard frame, and UTF-8 lines may span frames.
  for(let start=0;start<data.length;){
    const {buffer,engine}=await decompress(data.subarray(start),{info:true,maxOutputLength:32*mb})
    if(!engine.bytesWritten||Number.isNaN(engine.bytesWritten))throw Error('会话压缩块无效。')
    start+=engine.bytesWritten
    length+=buffer.length
    if(length>192*mb)throw Error('会话过长。')
    const chunk=carry.length?Buffer.concat([carry,buffer]):buffer
    let begin=0
    for(let i=chunk.indexOf(10);i>=0;i=chunk.indexOf(10,begin)){
      if(consume(chunk.subarray(begin,i))===false)return
      begin=i+1
    }
    carry=chunk.subarray(begin)
    if(carry.length>32*mb)throw Error('单条记录过长。')
  }
  if(carry.length&&consume(carry)===false)return
  if(meta)return {...result,cwd:meta.cwd}
}

// Read only the known message and directory fields of the CLI's protobufs.
// Tool arguments, thinking blocks, render snapshots and generated metadata
// are separate fields and must never become conversation text.
function values(bytes,field){
  if(!Buffer.isBuffer(bytes))return []
  const out=[]
  let i=0
  function integer(){
    let n=0
    for(let shift=0;shift<70&&i<bytes.length;shift+=7){
      const c=bytes[i++]
      n+=(c&127)*2**shift
      if(c<128)return n
    }
    throw Error('无效的消息字段。')
  }
  while(i<bytes.length){
    const tag=integer(), wire=tag%8, key=Math.floor(tag/8)
    if(key<=0||key>=2**29)throw Error('无效的消息编号。')
    if(wire===0){const n=integer();if(key===field)out.push(n);continue}
    const n=wire===2?integer():wire===1?8:wire===5?4:-1
    if(n<0||n>bytes.length-i)throw Error('消息格式不受支持。')
    if(key===field)out.push(bytes.subarray(i,i+n))
    i+=n
  }
  return out
}
function one(b,k){
  const vs=values(b,k)
  return vs.length===1?vs[0]:undefined
}
const str=b=>Buffer.isBuffer(b)?utf8.decode(b):''
function time(b){
  const secs=one(b,1)
  return typeof secs==='number'?secs*1000+Math.floor((one(b,2)||0)/1e6):0
}

function readAgy(db,sid){
  db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;BEGIN')
  const entries=db.prepare('SELECT cascade_id,trajectory_type,source FROM trajectory_meta LIMIT 2').all()
  const t=entries[0]
  if(entries.length!==1||t.cascade_id!==sid||t.trajectory_type!==4||t.source!==17)return
  const data=db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main' AND length(data)<1048576").get()?.data
  if(!data)return
  const meta=Buffer.from(data)
  const url=str(one(meta,7))
  if(str(one(meta,6))!==sid||!url.startsWith('file:///')||url!==str(one(one(meta,1),1)))return
  const cwd=fileURLToPath(url)
  const {result,status,add}=turn()
  for(const row of db.prepare(`SELECT idx,step_type,status,step_format,metadata,
    CASE WHEN step_type IN (14,15) AND length(step_payload)<=16777216 THEN step_payload END AS body
    FROM steps ORDER BY idx`).iterate()){
    if(row.step_format!==0)throw Error('未知的会话格式。')
    const info=Buffer.from(row.metadata||[])
    const start=time(one(info,1))
    const end=time(one(info,8))||time(one(info,7))||start
    const user=row.step_type===14
    if(!user&&row.step_type!==15){
      if([6,7].includes(row.status))status('unknown',end)
      else if(result.state==='running')status('running',end)
      continue
    }
    if(!row.body)throw Error('会话消息过大或未完成。')
    const payload=Buffer.from(row.body)
    if(one(payload,1)!==row.step_type)throw Error('消息类型不匹配。')
    const m=one(payload,user?19:20)
    if(user){
      status('running',start)
      add(row.idx+1,'user',str(one(m,2)).replace(/^\/(?:plan|code) (?=User task:\n)/,''),start)
    }else if(row.status===3&&values(m,7).length===0&&str(one(m,8))){
      add(row.idx+1,'assistant',str(one(m,8)),end)
      status('stopped',end)
    }else if([6,7].includes(row.status))status('unknown',end)
    else status('running',end)
  }
  return {...result,cwd}
}

async function agyLog(source,stamp){
  // A read-only SQLite connection can still touch the WAL shared-memory file.
  // Open only a short-lived private copy of the main file and committed WAL.
  const tmp=await mkdtemp(join(tmpdir(),'relay-activity-'))
  const copy=join(tmp,'snapshot.db')
  let db
  try{
    await copyFile(source.file,copy)
    if(stamp.wal)await copyFile(source.file+'-wal',copy+'-wal')
    db=new DatabaseSync(copy,{readOnly:true,allowExtension:false})
    return readAgy(db,source.sid)
  }finally{
    db?.close()
    for(const suffix of ['-shm','-wal','-journal',''])await unlink(copy+suffix).catch(e=>{if(e.code!=='ENOENT')throw e})
    await rmdir(tmp)
  }
}
export async function readAcpLog(source,stamp){
  if(stamp.size>256*mb)throw Error('会话超过读取上限。')
  const log=source.agent==='dsh'?await dshLog(source):await agyLog(source,stamp)
  if((await acpStamp(source)).key!==stamp.key)throw Error('会话正在更新，请重新读取。')
  return log
}
