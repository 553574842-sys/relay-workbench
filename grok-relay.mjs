import {randomUUID,timingSafeEqual} from 'node:crypto'
import {isAbsolute,resolve} from 'node:path'
import {redactConnectionText} from './agent-connections.mjs'

function endpoint(value){
  const url=new URL(value)
  if(url.username||url.password||url.hash||url.search||
    url.protocol!=='https:'&&!(url.protocol==='http:'&&url.hostname==='127.0.0.1'))throw Error()
  return url
}

export function grokConfiguration(env){
  const {RELAY_GROK_ROUTINE:hook,RELAY_GROK_TOKEN:token,RELAY_GROK_RETURN:callback,
    RELAY_GROK_RETURN_TOKEN:receiver,RELAY_GROK_AUTO_PROJECT:automatic}=env
  const scope=automatic&&isAbsolute(automatic)?resolve(automatic):null
  try{
    if(![token,receiver].every(key=>typeof key==='string'&&/^[\x21-\x7e]{24,1024}$/.test(key))||token===receiver)throw Error()
    const target=endpoint(hook), inbox=endpoint(callback)
    if((target.protocol==='http:')!==(inbox.protocol==='http:'))throw Error()
    return {target,token,callback:inbox.href,receiver,scope}
  }catch{return {scope}}
}

export class GrokDeliveryError extends Error {}

// The provider's HTTP 200 only acknowledges receipt. A separate authenticated
// callback for this exact dispatch is required to complete the run.
export function grokRelay(config,{fetcher=fetch,timeout=15*60*1000}={}){
  const active=new Map()
  const {target,token,callback,receiver,scope}=config
  const redact=text=>redactConnectionText(text,[token,receiver,callback,target?.href])
  const protect=text=>redact(text).replace(/((?:api[_-]?key|token|password|secret|密钥|密码)["']?\s*[:=：]\s*["']?)[^\s"',}]+/gi,'$1[已隐藏]')
  const changed = 'Grok Bot 交接依据已变化，已停止此任务。请核对最新项目记录并重新派活。'
  function current(draft){
    try { return draft.current() === true } catch { return false }
  }
  function validate(draft){
    if(current(draft))return
    const error=new GrokDeliveryError(changed)
    draft.fail(error)
    throw error
  }
  function preview(draft){
    validate(draft)
    if(!target)return {configured:false}
    return {configured:true,origin:target.origin,returnOrigin:new URL(callback).origin,
      task:protect(draft.task),approval:draft.approval,local:target.protocol==='http:'}
  }
  function receive(headers,body){
    const auth=Buffer.from(headers.authorization||'')
    const expected=Buffer.from('Bearer '+receiver)
    if(!target||headers.origin||auth.length!==expected.length||!timingSafeEqual(auth,expected))throw Error()
    const job=active.get(body.delivery)
    if(!job||!Number.isSafeInteger(body.sequence)||body.sequence<=job.seq||
       !['running','done','failed'].includes(body.state)||typeof body.message!=='string'||
       !body.message.trim()||body.message.length>20000||job.terminal)throw Error()
    job.seq=body.sequence
    job.terminal=body.state!=='running'
    job.notify({state:body.state,message:protect(body.message).trim()})
    return {received:true}
  }
  function send(live,approval){
    const draft=live.grokBot
    if(!draft||!approval||draft.approval!==approval||live.controller.signal.aborted)throw Error('请重新核对此次任务。')
    if(!target)throw Error('未配置 Grok Bot 例程和独立的结果回传地址。')
    validate(draft)
    live.grokBot=null
    const delivery=randomUUID()
    const signal=live.controller.signal
    const receipt=live.grokReceipt={destination:target.origin,state:'sending',delivery,sequence:0}
    let accepted=false,pending
    const cleanup=()=>{
      active.delete(delivery)
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
    }
    const abort=()=>{receipt.state='cancelled';cleanup()}
    const fail=message=>{
      if(!active.has(delivery))return
      cleanup()
      receipt.state='failed'
      draft.fail(new GrokDeliveryError(message))
    }
    const timer=setTimeout(()=>fail('等待 Grok Bot 回传超时，已停止接力。请在原例程核对结果。'),timeout)
    const job={seq:0,notify(event){
      if(!accepted){pending=event;return}
      receipt.sequence=job.seq
      if(!current(draft))return fail(changed+' 已发出的请求无法撤回，回传内容未采用。')
      if(event.state==='failed')return fail('Grok Bot 例程未完成。'+event.message.slice(0,500))
      receipt.state=event.state
      if(event.state==='running')return draft.progress('Grok Bot 执行中 · '+event.message.slice(0,400))
      cleanup()
      draft.finish({output:event.message})
    }}
    active.set(delivery,job)
    signal.addEventListener('abort',abort,{once:true})
    draft.progress('正在发送至 Grok Bot 例程 · '+target.origin)
    const request={delivery,callback,task:protect(draft.task),mode:'review'}
    void (async()=>{
      try{
        const res=await fetcher(target.href,{method:'POST',redirect:'error',
          signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify(request)})
        void res.body?.cancel().catch(()=>{})
        if(!active.has(delivery))return
        if(res.status!==200)return fail('Grok Bot 例程未接收请求（HTTP '+res.status+'），已停止接力。')
        accepted=true
        receipt.state='accepted'
        draft.progress('Grok Bot 例程已接收，等待执行回传。')
        if(pending)job.notify(pending)
      }catch{fail('未能确认 Grok Bot 是否接收。已停止接力，请在原例程核对，不会自动重发。')}
    })()
    return {submitted:true}
  }
  function arm(live,cwd){
    const draft=live.grokBot
    draft.approval=randomUUID()
    if(scope!==cwd)return
    if(!target){draft.fail(new GrokDeliveryError('Grok Bot 自动交接配置不完整，已停止。'));return}
    send(live,draft.approval)
  }
  return {preview,send,receive,arm,validate}
}
