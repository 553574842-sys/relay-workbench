// Only locally issued reports and same-project membership count. Older reports
// without a citation audit are unknown, never silently counted as correct.
export function memoryInsights(db,project) {
  const rows=db.prepare(`SELECT r.id,r.agent,r.status,r.created,r.handoff,p.agent AS previous,
    json_extract(rr.report,'$.memoryUsage') AS usage,json_extract(rr.report,'$.citationAudit') AS audit,
    b.id AS batch,b.status AS outcome
    FROM runs r LEFT JOIN run_reports rr ON rr.run=r.id
    LEFT JOIN runs p ON r.handoff=p.id AND r.project=p.project
    LEFT JOIN relay_members m ON m.run=r.id LEFT JOIN relay_batches b ON b.id=m.batch AND b.project=r.project
    WHERE r.project=? AND r.status!='running' ORDER BY r.id DESC`)
  const known=new Set(db.prepare('SELECT id FROM project_memory_versions WHERE project=?').all(project).map(row=>row.id))
  const metrics={runs:0,sent:0,reported:0,declared:0,audited:0,verified:0,invalid:0,unverified:0,
    transfers:0,transferred:0,success:0,terminal:0,tasks:0,successfulTasks:0,awaiting:0}
  const history={},tasks=new Map()
  for(const row of rows.iterate(project)){
    const usage=JSON.parse(row.usage||'null'), audit=JSON.parse(row.audit||'null')
    metrics.runs++
    const sent=[...new Set((usage?.sent||[]).filter(id=>known.has(id)))]
    if(audit?.invalid>0 || audit?.unexpected>0) metrics.invalid++
    if(!sent.length) continue
    metrics.sent++
    const declared=sent.filter(id=>usage.reported?.includes(id))
    const verified=declared.filter(id=>audit?.verified?.some(ref=>ref.id===id))
    if(Array.isArray(usage.reported)) metrics.reported++
    if(declared.length) metrics.declared++
    if(audit) {
      metrics.audited++
      if(verified.length) metrics.verified++
      if(declared.length>verified.length) metrics.unverified++
    }
    if(row.previous && row.previous!==row.agent) {
      metrics.transfers++
      if(verified.length && row.status==='done') metrics.transferred++
    }
    if(row.status==='done') metrics.success++
    if(['done','failed'].includes(row.status)) metrics.terminal++
    tasks.set(row.batch ? 'batch'+row.batch : 'run'+row.id, row.outcome || row.status)
    for(const id of sent){
      const item=history[id]??={sent:0,declared:0,verified:0,recent:[]}
      item.sent++
      if(declared.includes(id)) item.declared++
      if(verified.includes(id)) item.verified++
      if(item.recent.length<30) item.recent.push({run:row.id,agent:row.agent,status:row.status,date:row.created,
        declared:declared.includes(id),verified:verified.includes(id),audited:!!audit,handoff:row.previous||null})
    }
  }
  for(const status of tasks.values()){
    if(['confirmed','done','failed'].includes(status)) metrics.tasks++
    if(['confirmed','done'].includes(status)) metrics.successfulTasks++
    if(status==='waiting') metrics.awaiting++
  }
  return {metrics,history}
}
