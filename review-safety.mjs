// One failure window per effective connection. An ordinary run cannot close an open circuit.
const faults = new Set(['rate','network','upstream','monthly_quota','quota'])
const threshold = 3, period = 10 * 60 * 1000

export function providerHealth(db, clock = Date.now) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_health (
    agent TEXT NOT NULL, revision TEXT NOT NULL, incidents TEXT NOT NULL,
    PRIMARY KEY (agent,revision)
  )`)
  const query=db.prepare('SELECT incidents FROM provider_health WHERE agent=? AND revision=?')
  const save=db.prepare('INSERT OR REPLACE INTO provider_health VALUES(?,?,?)')
  const clear=db.prepare('DELETE FROM provider_health WHERE agent=? AND revision=?')
  function recent(agent,revision) {
    const all = JSON.parse(query.get(agent,revision)?.incidents || '[]')
    return all.length >= threshold ? all : all.filter(item=>item.at>clock()-period)
  }
  function block(agent,revision) {
    const list = recent(agent,revision)
    if(list.length < threshold) return
    const last = list.at(-1)
    return {code:'provider_paused',last:last.code,at:last.at,count:list.length,
      message:'同一连接 10 分钟内连续失败 3 次，已暂停后续请求。请在 Agent 与连接中验证原连接，成功后再继续。'}
  }
  function record(agent,revision,{code,success,probe=false}) {
    if (!revision || ['localtest','grokbot'].includes(agent)) return
    if (success && probe) return clear.run(agent,revision)
    if (block(agent,revision)) return
    if (success) return clear.run(agent,revision)
    if (!faults.has(code)) return
    save.run(agent,revision,JSON.stringify([...recent(agent,revision),{code,at:clock()}]))
  }
  return {block,record}
}

export function reviewPosition(declared) {
  const detail = declared?.review
  const reason = typeof detail?.reason === 'string' ? detail.reason.trim().slice(0,800) : ''
  if(!reason || !['approve','revise'].includes(detail?.vote)) return {vote:'unknown',reason:'未提供明确的审查意见，请核对运行记录。'}
  return {vote:detail.vote,reason}
}

// The caller supplies only successful reviewers from the last attempt and the current Git tree.
export function reviewArbitration(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS review_resolutions (
    batch INTEGER NOT NULL, snapshot TEXT NOT NULL, note TEXT NOT NULL,
    resolved TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(batch,snapshot)
  )`)
  const get=db.prepare('SELECT note,resolved FROM review_resolutions WHERE batch=? AND snapshot=?')
  const put=db.prepare('INSERT INTO review_resolutions(batch,snapshot,note) VALUES(?,?,?)')
  function inspect(batch,review,runs) {
    const reviewers=runs.filter(r=>r.position && r.workspace?.tree===review.tree && r.tests==='passed')
    if(!reviewers.length || reviewers.length===2 && reviewers.every(r=>r.position.vote==='approve')) return null
    const snapshot=JSON.stringify([review.token,review.tree,reviewers.map(r=>[r.id,r.position])])
    const votes=new Set(reviewers.map(r=>r.position.vote))
    const title=reviewers.length!==2 || votes.has('unknown') ? '审查意见不完整' : votes.size>1 ? '两位审查者意见不一致' : '两位审查者均建议返工'
    return {title,snapshot,resolution:get.get(batch,snapshot)}
  }
  function resolve(batch,review,runs,data) {
    const state=inspect(batch,review,runs)
    if(!state || state.resolution || state.snapshot!==data.snapshot || data.token!==review.token)
      throw Error('审查意见已变化，请重新打开当前审阅。')
    const note=typeof data.note==='string'?data.note.trim():''
    if(data.confirm!==true || !note || note.length>500) throw Error('请核对意见并填写保留当前改动的理由，限 500 字。')
    put.run(batch,state.snapshot,note)
    return inspect(batch,review,runs)
  }
  function check(batch,review,runs) {
    const issue=inspect(batch,review,runs)
    if(issue && !issue.resolution) throw Error(issue.title+'，请先决定是否返工，或记录保留当前改动的理由。')
  }
  return {inspect,resolve,check}
}
