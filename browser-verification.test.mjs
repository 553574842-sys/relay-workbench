import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {requestedPreview,parseChecks,verifyPage,createBrowserEvidence} from './browser-verification.mjs'

test('browser verification requires an explicit local URL and cannot address the workbench',()=>{
  assert.equal(requestedPreview('see http://127.0.0.1:5173',8739),undefined)
  assert.equal(requestedPreview('浏览器验收 http://localhost:5173/，点按钮',8739).port,'5173')
  for(const address of ['https://example.com','http://localhost:8739/','http://127.0.0.1:5173/?token=sample','http://someone:abc@localhost:5173/','http://localhost:8888'])
    assert.throws(()=>requestedPreview('网页验收 '+address,8888))
})

test('the contract requires an assertion, never accepts scripts, second plans or ambiguous actions',()=>{
  const parse=steps=>parseChecks('正文<relay-browser>'+JSON.stringify({steps})+'</relay-browser>')
  const plan=parse([{click:'查看详情'},{expect:'详细信息'}])
  assert.equal(plan.output,'正文')
  for(const steps of [[],[{click:'查看'}],[{script:'abc'},{visible:'#status'}],[{click:'a',visible:'b'}],[{expect:'a\nb'}]])
    assert.throws(()=>parse(steps))
  assert.throws(()=>parseChecks('<relay-browser>{}</relay-browser>'.repeat(2)))
})

test('declining the exact browser plan never opens a browser or captures the page',async()=>{
  const {evidence,shot}=await verifyPage({url:new URL('http://localhost:5173/'),steps:[{action:'expect',value:'完成'}],
    signal:new AbortController().signal,approve:async request=>{
      assert.equal(request.scope,'browser')
      assert.ok(request.id)
      assert.match(request.message,/核对文字「完成」/)
      return false
    }})
  assert.equal(evidence.state,'declined')
  assert.equal(shot,undefined)
})

test('screenshots are scoped to their run and project',()=>{
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE runs(id INTEGER PRIMARY KEY,project INTEGER); INSERT INTO runs VALUES(1,5)')
  const evidence=createBrowserEvidence(db)
  evidence.record(1,Buffer.from('sample'))
  assert.equal(Buffer.from(evidence.get(5,1)).toString(),'sample')
  assert.equal(evidence.get(6,1),undefined)
  db.close()
})
