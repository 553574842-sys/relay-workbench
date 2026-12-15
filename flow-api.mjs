import {randomBytes,randomUUID,createHash,timingSafeEqual} from 'node:crypto'

const digest=value=>createHash('sha256').update(value).digest()
export function createFlowAPI(db,workflows,flows,projectFor,address) {
  db.exec('CREATE TABLE IF NOT EXISTS flow_publications(id TEXT PRIMARY KEY,project INTEGER NOT NULL,workflow INTEGER NOT NULL UNIQUE REFERENCES workflows(id) ON DELETE CASCADE,version TEXT NOT NULL,digest BLOB NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS flow_calls(publication TEXT NOT NULL,batch INTEGER PRIMARY KEY REFERENCES relay_batches(id))')
  const fetchOne=db.prepare('SELECT * FROM flow_publications WHERE project=? AND workflow=?')
  const find=db.prepare('SELECT * FROM flow_publications WHERE id=?')
  const current=db.prepare("SELECT b.id FROM relay_batches b JOIN flow_calls c ON c.batch=b.id WHERE c.publication=? AND b.status IN ('paused','running','waiting')")
  const result=db.prepare('SELECT b.status FROM relay_batches b JOIN flow_calls c ON c.batch=b.id WHERE c.publication=? AND b.id=?')
  const last=db.prepare("SELECT value FROM flow_receipts WHERE batch=? AND path GLOB 'root/[0-9]*' AND path NOT LIKE '%:%' AND path NOT LIKE '%/send' ORDER BY run DESC LIMIT 1")
  const endpoint=id=>address+'/api/published/'+id
  function inspect(project,id) {
    const template=workflows.workflow(project.id,id)
    if(!template.canvas?.inputs) throw Error('请先打开画布，在开始节点填写 JSON 输入或添加流程节点后保存。')
    const info=flows.preview(project,template)
    if(info.writers.length||template.steps.some(s=>s.mode==='write')||template.isolated)
      throw Error('本机 API 只接受没有写入步骤、无需创建工作区的流程。')
    return {template,version:info.token}
  }
  function manage(project,data) {
    const id=Number(data.id)
    const existing=fetchOne.get(project.id,id)
    if(data.action==='revoke') {
      if(!existing||existing.id!==data.publication) throw Error('发布状态已变化。')
      db.prepare('DELETE FROM flow_publications WHERE id=?').run(existing.id)
      return {published:false}
    }
    if(existing&&data.action==='status') {
      let changed=true
      try {changed=inspect(project,id).version!==existing.version} catch {}
      return {published:true,publication:existing.id,url:endpoint(existing.id),changed}
    }
    const {template,version}=inspect(project,id)
    if(data.action==='status')return {published:false,name:template.name,input:template.canvas.inputs,version}
    if(data.action!=='publish'||existing||version!==data.version) throw Error('请重新核对当前模板和发布状态。')
    const publication=randomUUID(),key=randomBytes(32).toString('base64url')
    db.prepare('INSERT INTO flow_publications(id,project,workflow,version,digest) VALUES(?,?,?,?,?)')
      .run(publication,project.id,id,version,digest(key))
    return {published:true,publication,url:endpoint(publication),key}
  }

  async function handle(req,pathname,readBody,reply) {
    const match=/^\/api\/published\/([a-f0-9-]{36})(?:\/([1-9][0-9]*))?$/.exec(pathname)
    const key=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||'')?.[1]
    const row=match&&find.get(match[1])
    if(!key||!row||req.headers.origin||!timingSafeEqual(digest(key),row.digest))return reply({error:'请检查发布凭证。'},403)
    if(req.method==='GET'&&match[2]) {
      const batch=Number(match[2]),saved=result.get(row.id,batch)
      if(!saved)return reply({error:'未找到本次调用。'},404)
      const done=['done','confirmed'].includes(saved.status)
      if(done && !flows.documentsCurrent(row.project,batch))return reply({error:'引用的知识库资料已变化或原版本无法核对，请重新运行工作流。'},409)
      return reply({batch,status:saved.status,...(done&&{output:JSON.parse(last.get(batch)?.value??'null')?.output})})
    }
    if(req.method!=='POST'||match[2]||!/^application\/json\b/i.test(req.headers['content-type']||''))return reply({error:'需要 JSON 请求。'},400)
    try {
      const input=await readBody(req)
      if(!find.get(row.id))return reply({error:'已撤销。'},403)
      if(current.get(row.id))return reply({error:'上次调用尚未结束。'},409)
      const project=projectFor(row.project)
      const {template,version}=inspect(project,row.workflow)
      if(version!==row.version)return reply({error:'模板已变化，需重新发布。'},409)
      const {batch}=flows.start(project,template,input,null,row.id)
      db.prepare('INSERT INTO flow_calls(publication,batch) VALUES(?,?)').run(row.id,batch)
      return reply({batch,status:'pending',poll:endpoint(row.id)+'/'+batch},202)
    } catch {return reply({error:'请求无效、项目忙碌或发布配置已变化。'},400)}
  }
  return {manage,handle}
}
