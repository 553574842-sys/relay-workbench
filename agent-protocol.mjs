import { randomUUID } from 'node:crypto'
import {connectionFailure,redactConnectionText} from './agent-connections.mjs'
import {ProjectTestFailure,MissingProjectTestEvidence} from './project-tests.mjs'

// The bridge reports facts from each driver. A native test receipt remains a
// native receipt; a model's prose never becomes a successful test result.
export const capabilities=Object.freeze({
  codex:{transport:'app-server',resume:'native',fork:true,permissions:'interactive',write:true},
  claude:{transport:'stream-json',resume:'native',fork:true,permissions:'cli-policy',write:true},
  dsh:{transport:'acp',resume:'negotiated',fork:false,permissions:'interactive',write:true},
  antigravity:{transport:'acp',resume:'negotiated',fork:false,permissions:'interactive',write:true},
  localtest:{transport:'local',resume:'none',fork:false,permissions:'suite',write:false},
  grokbot:{transport:'desktop',resume:'none',fork:false,permissions:'manual',write:false}
})

export function faultCode(error,connection,signal) {
  if(signal.aborted) return 'interrupted'
  if(error instanceof ProjectTestFailure) return 'tests_failed'
  if(error instanceof MissingProjectTestEvidence) return 'tests_unverified'
  return connectionFailure(error,connection).code
}

export function protocolSummary(agent) {
  const summary={version:1,transport:capabilities[agent].transport,phase:'preparing',sessions:[],progressCount:0,accepted:0,denied:0}
  function event(e) {
    if(e.agent!==agent || e.version!==1) return
    if(e.type==='session') summary.sessions.push(e.kind)
    if(e.type==='progress') summary.progressCount++
    if(e.type==='permission-result') e.accepted ? summary.accepted++ : summary.denied++
    if(e.type==='fault') summary.fault=e.code
    summary.phase=e.type
  }
  return {summary,event}
}

function allowed(agent,options,message,scope) {
  if(options.connectionCheck || options.signal.aborted || capabilities[agent].permissions!=='interactive' ||
     typeof message!=='string' || !message.trim() || message.length>32000) return false
  if(scope==='test-cache') return agent==='dsh' && options.mode==='review' && options.verifyTests===true
  if(options.mode!=='write') return false
  return agent==='dsh'?scope==='dsh-tool':agent==='codex'?['command','file'].includes(scope):scope==='tool'
}

export function agentProtocol(drivers) {
  return Object.fromEntries(Object.entries(drivers).map(([agent,driver])=>{
    const cap=capabilities[agent]
    if(!cap || typeof driver!=='function') throw Error('未识别的 Agent 适配器。')
    return [agent,async options=>{
      const {signal,session,fork,mode,connection}=options
      const emit=(type,detail={})=>options.onEvent?.({version:1,agent,type,...detail})
      const text=value=>redactConnectionText(value,connection?.secrets)
      let closed=false
      const live=()=>!closed && !signal.aborted
      try {
        if(signal.aborted) {emit('interrupted');return {cancelled:true}}
        if(!['write','review'].includes(mode) || (mode==='write' && !cap.write) || (fork && (!cap.fork || session)) ||
          (session && cap.resume==='none') || (options.connectionCheck && (mode!=='review' || fork || session)))
          throw Error('当前 Agent 不支持该执行权限或会话方式。')
        emit('starting')
        const result=await driver({...options,
          saveSession(id,method) {
            if(!live() || typeof id!=='string' || !id.trim() || id.length>512 || id===fork?.id) return
            const kind=fork?'forked':method==='load'?'loaded':method==='resume'?'resumed':
              method==='restart'?'restarted':session?(session===id?'resumed':'restarted'):'new'
            options.saveSession(id)
            emit('session',{kind})
          },
          delta(chunk) {
            if(!live() || typeof chunk!=='string') return
            options.delta(chunk)
          },
          progress(value) {
            if(!live() || typeof value!=='string') return
            emit('progress')
            options.progress(text(value).slice(0,600))
          },
          async approve(message,scope='tool') {
            if(!live()) return false
            if(!allowed(agent,options,message,scope)) {
              emit('permission-result',{accepted:false})
              return false
            }
            const request={id:randomUUID(),scope,message:text(message)}
            emit('permission',{scope})
            const answer=await options.approve(request)
            const accepted=live() && answer===true
            if(!closed) emit('permission-result',{accepted})
            return accepted
          }
        })
        if(!live() || result?.cancelled) {emit('interrupted');return {cancelled:true}}
        if(result?.blocked) {emit('blocked');return result}
        if(typeof result?.output!=='string') throw Error('Agent 返回结果格式不正确。')
        emit('answered')
        return result
      } catch(error) {
        emit('fault',{code:faultCode(error,connection,signal)})
        throw error
      } finally { closed=true }
    }]
  }))
}

// A decision belongs only to the request visible when the button was created.
// A timeout, replacement or cancellation can never accept a pending request.
export function requestApproval(live,request,updated,timeout=120000) {
  const signal=live.controller.signal
  if(signal.aborted) return Promise.resolve(false)
  live.approval?.resolve(false)
  return new Promise(resolve=>{
    const abort=()=>current.resolve(false)
    const timer=setTimeout(abort,timeout)
    const current=live.approval={...request,resolve(value){
      if(live.approval!==current) return
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      live.approval=null
      resolve(value===true && !signal.aborted)
      updated()
    }}
    signal.addEventListener('abort',abort,{once:true})
    updated()
  })
}

export function decideApproval(live,data) {
  if(!live.approval || !data.request || live.approval.id!==data.request || typeof data.accept!=='boolean')
    throw Error('审批内容已变更或过期，请核对当前操作。')
  live.approval.resolve(data.accept)
}
