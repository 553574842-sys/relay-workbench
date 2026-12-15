import { randomUUID } from 'node:crypto'
import { applicationFiles, reverseGitReview, validateOriginalWorkspace } from './git-workspace.mjs'

export function createReviewTools(db, {workflows, storage, checkIdle, updated}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_reads (
      batch INTEGER REFERENCES relay_batches(id), token TEXT, file INTEGER,
      PRIMARY KEY(batch,token,file)
    );
    CREATE TABLE IF NOT EXISTS review_applications (
      batch INTEGER PRIMARY KEY REFERENCES relay_batches(id), token TEXT NOT NULL,
      original TEXT NOT NULL, applied TEXT, applied_at TEXT, undone_at TEXT
    );
  `)
  const read = db.prepare('SELECT file FROM review_reads WHERE batch=? AND token=?')
  const application = db.prepare('SELECT * FROM review_applications WHERE batch=? AND token=?')
  const alternatives = db.prepare(`
    SELECT b.id,b.name,b.status, json_extract(g.summary,'$.tree') AS tree,
      json_array_length(g.summary,'$.files') AS files,a.undone_at AS undone
    FROM relay_batches b JOIN relay_checkpoints c ON b.id=c.batch
    JOIN relay_git_reviews g ON b.id=g.batch LEFT JOIN review_applications a ON a.batch=b.id
    WHERE b.project=? AND b.id!=? AND b.status IN ('waiting','confirmed','rejected','revised')
      AND json_extract(c.setup,'$.workspace.base')=? AND json_extract(g.summary,'$.token') IS NOT NULL
    ORDER BY b.id DESC`)
  const trace = db.prepare(`
    SELECT r.id,r.agent,r.mode,p.report,p.edits FROM relay_members m JOIN runs r ON r.id=m.run
      JOIN run_reports p ON p.run=m.run WHERE m.batch=? AND r.project=? ORDER BY r.id`)
  const undone = db.prepare(`SELECT a.batch FROM relay_batches b JOIN review_applications a ON b.id=a.batch
    WHERE b.project=? AND a.undone_at IS NOT NULL`)
  const approvals = new Map()

  function describe(project,relay,review) {
    const {id,setup:{workspace}}=relay
    const sources = new Map(review.files.map(file => [file.path,[]]))
    const record=application.get(id,review.token)
    const paths=(list,path)=>list?.some(p=>typeof p==='string' && (p.replaceAll('\\','/').replace(/^\.\//,'')===path ||
      p.replaceAll('\\','/')===workspace.root.replaceAll('\\','/')+'/'+path))
    for(const row of trace.all(id,project.id)){
      const report=JSON.parse(row.report)
      const edits=JSON.parse(row.edits||'[]').map(edit=>edit.path)
      const delta=new Set(report.observedChanges||[])
      for(const [path,list] of sources){
        const basis=paths(edits,path)?'tool':delta.has(path)?'snapshot':row.mode==='write'&&paths(report.files,path)?'claimed':null
        if(basis)list.push({run:row.id,agent:row.agent,basis})
      }
    }
    return {
      sources:[...sources.values()], read:read.all(id,review.token).map(r=>r.file),
      alternatives:alternatives.all(project.id,id,workspace.base),
      application:record?.applied_at?{applied:record.applied_at,undone:record.undone_at}:null
    }
  }
  function before(origin,id,review) {
    if (!review.files.length) return
    db.prepare('INSERT OR IGNORE INTO review_applications(batch,token,original) VALUES(?,?,?)')
      .run(id,review.token,JSON.stringify(applicationFiles(origin,review)))
  }
  function applied(origin,id,review) {
    if (!review.files.length) return
    db.prepare('UPDATE review_applications SET applied=?,applied_at=CURRENT_TIMESTAMP WHERE batch=? AND token=? AND applied IS NULL')
      .run(JSON.stringify(applicationFiles(origin,review)),id,review.token)
  }
  function manage(project,data) {
    const {id,token,action}=data
    if (!Number.isSafeInteger(id))throw Error('接力编号无效。')
    const relay=workflows.getCheckpoint(project.id,id)
    const workspace=relay.setup.workspace
    if(!workspace||!['waiting','confirmed','rejected','revised'].includes(relay.status))throw Error('当前记录不可审阅。')
    const review=workflows.gitReview(id,action==='undo')
    if(!token||review.token!==token)throw Error('审阅快照已变化，请重新打开。')
    if(action==='read'){
      const {file,checked}=data
      if(!Number.isSafeInteger(file)||!review.files[file]||typeof checked!=='boolean')throw Error('请重新选择文件。')
      db.prepare(checked?'INSERT OR IGNORE INTO review_reads(batch,token,file) VALUES(?,?,?)':
        'DELETE FROM review_reads WHERE batch=? AND token=? AND file=?').run(id,token,file)
      return {read:read.all(id,token).map(r=>r.file)}
    }
    if(!['preview-undo','undo'].includes(action))throw Error('未知审阅操作。')
    checkIdle(project)
    const record=application.get(id,token)
    if(relay.status!=='confirmed'||!record?.applied||record.undone_at)throw Error('没有可撤销的应用记录。')
    const origin=validateOriginalWorkspace(project,workspace)
    const expected=JSON.parse(record.applied)
    if(action==='preview-undo'){
      const files=applicationFiles(origin,review).map((hash,index)=>({path:review.files[index].path,changed:expected[index]!==hash}))
      const blocked=files.some(f=>f.changed)
      const ticket=blocked?null:randomUUID()
      approvals.set(id,{ticket,expires:Date.now()+300000})
      return {files,ticket,origin,blocked}
    }
    const approval=approvals.get(id)
    if(!data.ticket||approval?.ticket!==data.ticket||approval.expires<Date.now())throw Error('请先核对本次撤销范围。')
    approvals.delete(id)
    reverseGitReview(origin,workspace,review,storage,expected,JSON.parse(record.original))
    db.prepare('UPDATE review_applications SET undone_at=CURRENT_TIMESTAMP WHERE batch=? AND token=?').run(id,token)
    updated()
    return {undone:true,exact:JSON.stringify(applicationFiles(origin,review))===record.original}
  }
  function decorate(project,rows) {
    const ids=new Set(undone.all(project).map(r=>r.batch))
    return rows.map(r=>ids.has(r.id)?{...r,undone:true}:r)
  }
  return {describe,manage,before,applied,decorate}
}
