import {createHmac,randomUUID,timingSafeEqual,createHash} from 'node:crypto'
import {normalizeData} from './flow-data.mjs'
import {compileCanvas} from './workflow-graph.mjs'

function text(value,max) {
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('请检查名称或内容长度。')
  return value.trim()
}
function configure(data) {
  const name=text(data.name,80)
  if(data.kind==='skill') {
    if(!['codex','claude','dsh','antigravity'].includes(data.agent))throw Error('请选择 Agent。')
    return {name,agent:data.agent,task:text(data.task,3000)}
  }
  if(data.kind==='tool')return {name,...normalizeData({op:'plugin',url:data.url,token:data.token,value:'{{input}}'})}
  if(data.kind==='github'){
    if(typeof data.repo!=='string'||typeof data.secret!=='string'||!/^[\w-][\w.-]{0,99}\/[\w.-]{1,100}$/.test(data.repo)||/^\.{1,2}$/.test(data.repo.split('/')[1])||!/^RELAY_EVENTS_[A-Z0-9_]{1,70}$/.test(data.secret))
      throw Error('填写 owner/repo 以及以 RELAY_EVENTS_ 开头的密钥环境变量名。')
    return {name,repo:data.repo,secret:data.secret}
  }
  throw Error('不支持的工具类型。')
}
export function signedEvent(headers,raw,config) {
  const key=process.env[config.secret]
  const supplied=headers['x-hub-signature-256']||''
  if(!key||key.length<24||!/^sha256=[0-9a-f]{64}$/.test(supplied)||
    !timingSafeEqual(createHmac('sha256',key).update(raw).digest(),Buffer.from(supplied.slice(7),'hex')))throw Error('未能核对事件签名。')
  const delivery=headers['x-github-delivery']
  if(!/^[a-zA-Z0-9-]{8,90}$/.test(delivery))throw Error('事件编号无效。')
  const type=headers['x-github-event']
  const payload=JSON.parse(raw.toString('utf8'))
  if(payload.repository?.full_name?.toLowerCase()!==config.repo.toLowerCase())throw Error('项目不匹配。')
  const change=type==='pull_request'
  if(!['issues','pull_request'].includes(type)||!['opened','reopened'].includes(payload.action))return null
  const item=change?payload.pull_request:payload.issue
  if(!Number.isSafeInteger(item?.number)||item.number<=0||typeof item.title!=='string')throw Error('任务内容无效。')
  const target=config.repo+' #'+item.number
  return {title:('GitHub '+(change?'PR ':'Issue ')+target+' · '+item.title.normalize('NFKC').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').replaceAll('@','＠').replace(/\s+/g,' ')).slice(0,236),
    url:'https://github.com/'+config.repo+(change?'/pull/':'/issues/')+item.number,delivery,hash:createHash('sha256').update(raw).digest('hex')}
}

export function createKit(db,{flows,updated,todoAdd,transact}) {
  db.exec("CREATE TABLE IF NOT EXISTS project_kit(id INTEGER PRIMARY KEY AUTOINCREMENT,project INTEGER NOT NULL REFERENCES projects(id),kind TEXT NOT NULL,config TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,version TEXT NOT NULL UNIQUE);"+
    "CREATE TABLE IF NOT EXISTS kit_deliveries(entry INTEGER,delivery TEXT,digest TEXT,todo INTEGER,url TEXT,PRIMARY KEY(entry,delivery),UNIQUE(entry,digest));"+
    "CREATE TABLE IF NOT EXISTS kit_notices(id INTEGER PRIMARY KEY,project INTEGER NOT NULL,kind TEXT NOT NULL,ref INTEGER NOT NULL,state TEXT NOT NULL,seen INTEGER DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);"+
    "CREATE INDEX IF NOT EXISTS kit_notice_seen ON kit_notices(seen,id);"+
    "CREATE TRIGGER IF NOT EXISTS kit_run AFTER UPDATE OF status ON runs WHEN NEW.status IN ('done','failed','interrupted') AND OLD.status!=NEW.status AND NOT EXISTS(SELECT 1 FROM relay_members WHERE run=NEW.id) BEGIN INSERT INTO kit_notices(project,kind,ref,state) VALUES(NEW.project,'run',NEW.id,NEW.status); END;"+
    "CREATE TRIGGER IF NOT EXISTS kit_relay AFTER UPDATE OF status ON relay_batches WHEN NEW.status!='running' AND OLD.status!=NEW.status BEGIN INSERT INTO kit_notices(project,kind,ref,state) VALUES(NEW.project,'relay',NEW.id,NEW.status); END;"+
    "CREATE TRIGGER IF NOT EXISTS kit_report AFTER UPDATE OF status ON report_runs WHEN NEW.status!='running' AND OLD.status!=NEW.status BEGIN INSERT INTO kit_notices(project,kind,ref,state) SELECT project,'report',NEW.id,NEW.status FROM report_workflows WHERE id=NEW.workflow; END;")
  const current=db.prepare('SELECT * FROM project_kit WHERE project=? AND id=? AND version=?')
  const notify=db.prepare("INSERT INTO kit_notices(project,kind,ref,state) VALUES(?,'todo',?,'created')")
  const count=db.prepare('SELECT count(*) AS n FROM kit_notices WHERE seen=0')
  const projectItems=db.prepare('SELECT * FROM project_kit WHERE project=? ORDER BY id DESC')
  function list(project) {
    return projectItems.all(project).map(({id,kind,config,enabled,version})=>{
      const item=JSON.parse(config)
      return {id,kind,enabled:Boolean(enabled),version,...item,
        ...(kind==='github'&&{ready:Boolean(process.env[item.secret]?.length>=24)})}
    })
  }
  function manage(project,data) {
    const {id,version,action}=data
    if(action==='list')return list(project.id)
    const item=id!=null&&current.get(project.id,Number(id),version||'')
    if(!item&&(id!=null||action!=='save'))throw Error('配置已删除或更改，请重新打开。')
    if(action==='save'){
      if(item&&item.kind!==data.kind)throw Error('类型无法更改。')
      const config=JSON.stringify(configure(data))
      if(item)db.prepare('UPDATE project_kit SET config=?,version=? WHERE id=?').run(config,randomUUID(),item.id)
      else db.prepare('INSERT INTO project_kit(project,kind,config,version) VALUES(?,?,?,?)').run(project.id,data.kind,config,randomUUID())
    }else if(action==='toggle'){
      db.prepare('UPDATE project_kit SET enabled=1-enabled,version=? WHERE id=?').run(randomUUID(),item.id)
    }else if(action==='remove'){
      db.prepare('DELETE FROM project_kit WHERE id=?').run(item.id)
    }else if(action==='use'&&item.enabled){
      const config=JSON.parse(item.config)
      if(item.kind==='skill'){
        const arg=typeof data.input==='string'?data.input.trim():''
        if(!arg&&config.task.includes('{{input}}'))throw Error('请填写本次任务内容。')
        const task=config.task.includes('{{input}}')?config.task.replaceAll('{{input}}',()=>arg):config.task+(arg?'\n'+arg:'')
        return {message:'@'+config.agent+' '+text(task,4000)}
      }
      if(item.kind!=='tool')throw Error('只能手动调用技能或工具。')
      const canvas={entry:'action',inputs:{},start:{x:25,y:65},end:{x:413,y:65},nodes:[
        {id:'action',agent:'flow',mode:'review',op:'plugin',...config,x:183,y:65,pass:'end',fail:null}
      ]}
      return flows.start(project,{...compileCanvas(canvas),name:config.name,human:false,kit:{id:item.id,version}},data.input)
    }else throw Error('配置未启用或操作无效。')
    updated()
    return list(project.id)
  }

  function receive(path,headers,raw) {
    const match=/^\/api\/events\/github\/([0-9a-f-]{36})$/.exec(path)
    const row=match&&db.prepare("SELECT * FROM project_kit WHERE enabled=1 AND kind='github' AND version=?").get(match[1])
    if(!row||headers.origin)throw Error('接收地址不匹配。')
    const info=signedEvent(headers,raw,JSON.parse(row.config))
    if(!info)return {ignored:true}
    const result=transact(()=>{
      const saved=db.prepare('INSERT OR IGNORE INTO kit_deliveries(entry,delivery,digest,url) VALUES(?,?,?,?)')
        .run(row.id,info.delivery,info.hash,info.url)
      if(!saved.changes)return {duplicate:true}
      const id=todoAdd(row.project,info.title,null,true)
      if(!id)return {duplicate:true}
      db.prepare('UPDATE kit_deliveries SET todo=? WHERE entry=? AND delivery=?').run(id,row.id,info.delivery)
      notify.run(row.project,id)
      return {created:true}
    })
    updated()
    return result
  }

  const notices=db.prepare("SELECT n.*,p.cwd,CASE WHEN t.id IS NOT NULL THEN d.url END url,t.title FROM kit_notices n JOIN projects p ON p.id=n.project LEFT JOIN kit_deliveries d ON n.kind='todo' AND n.ref=d.todo LEFT JOIN todos t ON t.project=n.project AND t.id=d.todo AND t.state!='deleted' WHERE n.id<? ORDER BY n.id DESC LIMIT 80")
  function inbox(data) {
    if(data.action==='read') {
      if(!Number.isSafeInteger(data.id))throw Error('通知编号无效。')
      db.prepare('UPDATE kit_notices SET seen=1 WHERE id=?').run(data.id)
      updated()
    }else if(data.action!=='list')throw Error('通知操作无效。')
    return {unread:count.get().n,items:notices.all(data.before??Number.MAX_SAFE_INTEGER)}
  }
  return {manage,receive,inbox,unread:()=>count.get().n}
}
