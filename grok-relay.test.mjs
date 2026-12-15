import test from 'node:test'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {grokConfiguration,grokRelay} from './grok-relay.mjs'

const env={
  RELAY_GROK_ROUTINE:'https://example.invalid/private-trigger',
  RELAY_GROK_TOKEN:'outbound-credential-fixture-only',
  RELAY_GROK_RETURN:'https://inbox.invalid/delivery',
  RELAY_GROK_RETURN_TOKEN:'inbound-credential-fixture-only',
  RELAY_GROK_AUTO_PROJECT:resolve('fixture')
}
const headers={authorization:'Bearer '+env.RELAY_GROK_RETURN_TOKEN}
function setup(options={}){
  let result,failed,request
  const progress=[]
  const live={controller:new AbortController(),grokBot:{current:()=>true,
    task:'核对说明 api_key=abc123',progress:text=>progress.push(text),finish:data=>{result=data},fail:error=>{failed=error}
  }}
  const bridge=grokRelay(grokConfiguration(env),{fetcher:async(url,config)=>{
    request={url,...config,body:JSON.parse(config.body)}
    return {status:200}
  },...options})
  const event=(sequence,state='running',message='message')=>({sequence,state,message,delivery:live.grokReceipt.delivery})
  return {bridge,live,event,progress,get result(){return result},get error(){return failed},get request(){return request}}
}
test('routine approval binds to one job; accepted never implies done and callback auth is independent',async()=>{
  const f=setup()
  const {bridge,live,event}=f
  bridge.arm(live,resolve('other'))
  assert.equal(f.request,undefined)
  const preview=bridge.preview(live.grokBot)
  assert.doesNotMatch(JSON.stringify(preview),/credential|private-trigger|abc123/)
  assert.throws(()=>bridge.send(live,'wrong'))
  bridge.send(live,preview.approval)
  await delay(0)
  assert.throws(()=>bridge.send(live,preview.approval))
  assert.equal(f.request.redirect,'error')
  assert.equal(f.request.body.task,preview.task)
  assert.equal(f.request.headers.authorization,'Bearer '+env.RELAY_GROK_TOKEN)
  assert.doesNotMatch(JSON.stringify(f.request.body),/credential/)
  assert.equal(live.grokReceipt.state,'accepted')
  assert.equal(f.result,undefined)
  assert.throws(()=>bridge.receive({authorization:f.request.headers.authorization},event(1)))
  assert.throws(()=>bridge.receive({...headers,origin:'untrusted'},event(1)))
  assert.throws(()=>bridge.receive(headers,{...event(1),delivery:'other'}))
  bridge.receive(headers,event(2,'running','处理中'))
  assert.match(f.progress.at(-1),/处理中/)
  assert.throws(()=>bridge.receive(headers,event(1,'done')))
  bridge.receive(headers,event(3,'done','结果 '+env.RELAY_GROK_RETURN_TOKEN))
  assert.equal(f.result.output,'结果 [已隐藏]')
  assert.throws(()=>bridge.receive(headers,event(4,'done')))
})
test('automation scope does not change projects; failures, early callbacks, timeouts and cancelled jobs cannot advance',async()=>{
  for(const code of [403,429,500]){
    const f=setup({fetcher:async()=>({status:code})})
    f.bridge.arm(f.live,resolve('fixture'))
    f.bridge.receive(headers,f.event(1,'done'))
    await delay(0)
    assert.equal(f.result,undefined)
    assert.match(f.error.message,new RegExp(String(code)))
    assert.throws(()=>f.bridge.receive(headers,f.event(2)))
  }
  const f=setup({timeout:10})
  f.bridge.arm(f.live,resolve('fixture'))
  await delay(25)
  assert.match(f.error.message,/超时/)
  assert.throws(()=>f.bridge.receive(headers,f.event(1,'done')))
  const a=setup()
  a.bridge.arm(a.live,resolve('fixture'))
  a.live.controller.abort()
  assert.throws(()=>a.bridge.receive(headers,a.event(1,'done')))
  assert.equal(a.live.grokReceipt.state,'cancelled')
})
test('a withdrawn draft blocks automation and a reply queued before HTTP acceptance has to be rechecked',async()=>{
  const stopped=setup()
  stopped.live.grokBot.current=()=>false
  assert.throws(()=>stopped.bridge.arm(stopped.live,resolve('fixture')),/交接依据已变化/)
  assert.equal(stopped.request,undefined)
  assert.match(stopped.error.message,/重新派活/)

  let valid=true,accept
  const f=setup({fetcher:()=>new Promise(resolve=>{accept=resolve})})
  f.live.grokBot.current=()=>valid
  f.bridge.arm(f.live,resolve('fixture'))
  f.bridge.receive(headers,f.event(1,'done','old content'))
  valid=false
  accept({status:200})
  await delay(0)
  assert.equal(f.result,undefined)
  assert.equal(f.live.grokReceipt.state,'failed')
  assert.match(f.error.message,/回传内容未采用/)
  assert.doesNotMatch(f.error.message,/old content/)
  assert.throws(()=>f.bridge.receive(headers,f.event(2,'done')))
})

test('invalid endpoint and reused tokens cannot enable a routine',()=>{
  for(const change of [{RELAY_GROK_RETURN_TOKEN:env.RELAY_GROK_TOKEN},
    {RELAY_GROK_ROUTINE:'http://example.invalid/'},{RELAY_GROK_ROUTINE:'https://x:y@example.invalid/'}]){
    const config=grokConfiguration({...env,...change})
    assert.equal(config.target,undefined)
  }
})
