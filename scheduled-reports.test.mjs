import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createScheduledReports, nextReportTime } from './scheduled-reports.mjs'

function fixture(t, options) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE projects(id INTEGER PRIMARY KEY); INSERT INTO projects VALUES (1), (2);')
  return { db, worker: createScheduledReports(db, options) }
}

const baseConfig = {
  name: '每日收入', source: 'https://data.example.test/sales', webhook: 'https://receiver.example.test/report',
  query: '收入', time: '09:00', zone: 'Asia/Hong_Kong', enabled: true,
}

async function finished(worker, id) {
  for (let count = 0; count < 150; count++) {
    const run = worker.detail(1, id)
    if (run.status !== 'running') return run
    await wait(10)
  }
  assert.fail('Report did not complete')
}

test('schedules at the requested local time and skips duplicated times after a run', () => {
  const before = Date.parse('2026-12-03T00:59:00Z')
  const at = nextReportTime('09:00', 'Asia/Hong_Kong', before)
  assert.equal(new Date(at).toISOString(), '2026-12-03T01:00:00.000Z')
  const repeatedHour = Date.parse('2026-11-01T05:30:00Z')
  assert.equal(new Date(nextReportTime('01:30', 'America/New_York', repeatedHour, true)).toISOString(), '2026-11-02T06:30:00.000Z')
})

test('previews locally and delivers once on schedule with project-scoped citations', async t => {
  const posts = []
  const { worker } = fixture(t, {
    fetcher: async (url, request) => {
      if (request.method === 'GET') return Response.json([{ city: '香港', amount: 1200 }])
      posts.push(JSON.parse(request.body))
      assert.equal(request.headers['idempotency-key'], posts.at(-1).id)
      return new Response('', { status: 200 })
    },
  })
  worker.saveDocument(1, { title: '收入定义', body: '收入按每日报表口径。' })
  worker.saveDocument(2, { title: '其他项目收入', body: '不允许被另一个项目引用。' })
  const workflow = worker.save(1, baseConfig)
  const preview = await finished(worker, worker.preview(1, workflow.id).id)
  assert.equal(preview.steps.at(-1).status, 'skipped')
  assert.match(preview.report, /1200/)
  assert.match(preview.report, /收入定义/)
  assert.doesNotMatch(preview.report, /其他项目/)
  assert.equal(posts.length, 0)
  assert.throws(() => worker.preview(2, workflow.id), /先保存/)
  worker.tick(workflow.nextAt - 1)
  assert.equal(worker.list(1).runs.length, 1)
  worker.tick(workflow.nextAt)
  worker.tick(workflow.nextAt)
  const scheduleRun = await finished(worker, worker.list(1).runs[0].id)
  assert.equal(scheduleRun.trigger, 'scheduled')
  assert.equal(scheduleRun.steps.at(-1).status, 'done')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].sources, [{ id: 1, title: '收入定义' }])
  assert.ok(worker.list(1).workflows[0].nextAt > workflow.nextAt)
})

test('captures the failing stage and skips delivery if it is disabled while collecting data', async t => {
  let release
  let fail = false
  const waiting = new Promise(resolve => { release = resolve })
  const { worker } = fixture(t, {
    fetcher: async (url, request) => {
      assert.equal(request.method, 'GET')
      await waiting
      return fail ? new Response('', { status: 502 }) : Response.json({ income: 170 })
    },
  })
  const workflow = worker.save(1, baseConfig)
  worker.tick(workflow.nextAt)
  worker.save(1, { ...baseConfig, id: workflow.id, enabled: false })
  release()
  const disabled = await finished(worker, worker.list(1).runs[0].id)
  assert.match(disabled.steps.at(-1).summary, /关闭了投递/)
  assert.equal(disabled.steps.at(-1).status, 'skipped')
  fail = true
  const error = await finished(worker, worker.preview(1, workflow.id).id)
  assert.equal(error.status, 'failed')
  assert.equal(error.steps[0].status, 'failed')
  assert.match(error.error, /HTTP 502/)
})

test('redacts nested credentials and echoed source tokens before generation, storage and delivery', async t => {
  const secret='fixture-redaction-string'
  const env='RELAY_TEST_SOURCE_'+process.pid
  const previous=process.env[env]
  t.after(()=>{ if(previous===undefined)delete process.env[env];else process.env[env]=previous })
  process.env[env]=secret
  let material,body
  const {worker}=fixture(t,{
    fetcher:async(url,opts)=>{
      if(opts.method==='GET'){
        assert.equal(opts.headers.authorization,'Bearer '+secret)
        return Response.json([{amount:782,debug:'echo '+secret,meta:{password:'private-sample',accessToken:'private-access',密钥:'private-key'}}])
      }
      body=opts.body
      return new Response(null,{status:204})
    },
    generate:async(_,input)=>{material=input;return input},
  })
  const saved=worker.save(1,{...baseConfig,agent:'codex',sourceToken:env})
  worker.tick(saved.nextAt)
  const result=await finished(worker,worker.list(1).runs[0].id)
  assert.equal(result.status,'done')
  for(const text of [body,result.report,material]){
    assert.doesNotMatch(text,/private-|fixture-redaction-string/)
    assert.match(text,/已隐藏/)
    assert.match(text,/782/)
  }
})

test('a negative delivery receipt overrides HTTP success without disclosing receiver data',async t=>{
  for (const refusal of [{ok:false},{accepted:false},{success:false},{errcode:'402'},{status:'rejected'}]) {
    let attempts=0
    const {worker}=fixture(t,{fetcher:async(url,opts)=>{
      if(opts.method==='GET')return Response.json({amount:80})
      attempts++
      return Response.json({...refusal,detail:'private-receiver-info'})
    }})
    const saved=worker.save(1,baseConfig)
    worker.tick(saved.nextAt)
    const run=await finished(worker,worker.list(1).runs[0].id)
    assert.equal(run.status,'failed')
    assert.equal(run.steps.at(-1).status,'failed')
    assert.match(run.error,/HTTP 200.*拒绝/)
    assert.doesNotMatch(JSON.stringify(run),/private-receiver-info/)
    assert.match(run.report,/80/)
    worker.tick(saved.nextAt+5000)
    assert.equal(attempts,1)
  }
})

test('lost and unreadable receipts stop as unknown and never repeat the same scheduled send',async t=>{
  for(const receive of [
    ()=>new Response('<html>private-receiver-info</html>',{headers:{'content-type':'text/html'}}),
    ()=>new Response('<!DOCTYPE html>private-receiver-info'),
    ()=>new Response('{"ok":false,"detail":"private-receiver-info'),
    ()=>new Response('invalid',{headers:{'content-type':'application/problem+json'}}),
    ()=>new Response(' '.repeat(1000001)),
    ()=>new Response(new ReadableStream({start(c){c.error(Error('private-receiver-info'))}})),
    ()=>{throw Error('private-receiver-info')},
  ]) {
    let attempts=0
    const {worker}=fixture(t,{fetcher:async(url,opts)=>{
      if(opts.method==='GET')return Response.json({amount:80})
      attempts++
      return receive()
    }})
    const workflow=worker.save(1,baseConfig)
    worker.tick(workflow.nextAt)
    const run=await finished(worker,worker.list(1).runs[0].id)
    assert.equal(run.status,'interrupted')
    assert.equal(run.steps.at(-1).status,'interrupted')
    assert.match(run.error,/结果未知/)
    assert.doesNotMatch(JSON.stringify(run),/private-receiver-info/)
    worker.recover()
    worker.tick(workflow.nextAt+5000)
    assert.equal(attempts,1)
    assert.equal(worker.list(1).runs.length,1)
  }
})

test('delivery revalidates cited documents and the selected configuration after model generation',async t=>{
  for(const change of ['remove','edit','source','disable-enable','unrelated','other-project','same']){
    const started=Promise.withResolvers(),resume=Promise.withResolvers()
    let calls=0
    const {worker}=fixture(t,{
      fetcher:async(url,opts)=>{
        if(opts.method==='GET')return Response.json({sum:77})
        calls++
        return Response.json({ok:true})
      },
      generate:async(_,input)=>{started.resolve();await resume.promise;return input}
    })
    const ref=worker.saveDocument(1,{title:'收入',body:'original'})
    const settings={...baseConfig,agent:'claude'}
    const {id,nextAt}=worker.save(1,settings)
    worker.tick(nextAt)
    await started.promise
    if(change==='remove')worker.removeDocument(1,ref)
    if(change==='edit')worker.saveDocument(1,{...ref,title:'收入',body:'changed'})
    if(change==='source')worker.save(1,{...settings,id,source:'https://other.example.test/'})
    if(change==='disable-enable'){
      worker.save(1,{...settings,id,enabled:false})
      worker.save(1,{...settings,id})
    }
    if(change==='unrelated')worker.saveDocument(1,{title:'其他',body:'another'})
    if(change==='other-project')worker.saveDocument(2,{title:'收入',body:'changed'})
    if(change==='same')worker.save(1,{...settings,id})
    resume.resolve()
    const result=await finished(worker,worker.list(1).runs[0].id)
    const allowed=['same','unrelated','other-project'].includes(change)
    assert.equal(calls,Number(allowed),change)
    assert.equal(result.status,allowed?'done':'interrupted',change)
    assert.equal(result.steps.at(-1).status,allowed?'done':'skipped',change)
    if(!allowed){
      assert.equal(result.report,null)
      assert.match(result.error,/资料|配置/)
    }
  }
})
