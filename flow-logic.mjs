// A small data language. Paths are own properties only. Bound values are never
// evaluated as code or recursively expanded as another template.
import {dataNames,sendsData,normalizeData} from './flow-data.mjs'
export const operations={...dataNames,value:'设置变量',condition:'条件判断',repeat:'循环',batch:'批量处理',parallel:'并行汇总',child:'子工作流',approval:'人工审批',image:'Midjourney 图片导入'}
const operators=['eq','ne','gt','gte','lt','lte','contains','empty','notempty']
const reserved=new Set(['prototype','constructor','__proto__','input','last','item','index','prior','result'])
const ref=/^[\p{L}_][\p{L}\p{N}_-]{0,47}$/u
const digits=/^(?:0|[1-9]\d*)$/
function check(ok,message) { if(!ok) throw Error(message) }
const plain=v=>v && typeof v==='object' && !Array.isArray(v)

export function checkedValue(value,limit=64000) {
  let remaining=4000
  function checkItem(v,depth) {
    check(--remaining>=0 && depth<=14,'变量层级或条目过多。')
    if(v===null || typeof v==='boolean' || typeof v==='string' || Number.isFinite(v)) return
    check(typeof v==='object','请提供有效的 JSON 数据。')
    for(const [k,data] of Object.entries(v)) {
      check(!['constructor','prototype','__proto__'].includes(k),'变量含有不允许的字段名。')
      checkItem(data,depth+1)
    }
  }
  checkItem(value,0)
  check(Buffer.byteLength(JSON.stringify(value))<=limit,'变量值过长，请缩小输入或先提取所需字段。')
  return value
}
function field(value,length=4000) {
  check(typeof value==='string' && value.length<=length,'节点设置必须是长度范围内的文本。')
  return value
}
function bounded(value,min,max) {
  check(Number.isSafeInteger(value)&&value>=min&&value<=max,'请填写 '+min+' 到 '+max+' 之间的整数。')
  return value
}
export function binding(name) {
  check(typeof name==='string' && ref.test(name) && !reserved.has(name),'变量名应以文字或下划线开头，不可使用系统名称。')
  return name
}

export function normalizeLogic(n) {
  const op=n.op
  check(typeof op==='string' && Object.hasOwn(operations,op) && n.mode==='review','流程节点类型或权限无效。')
  const out={agent:'flow',mode:'review',op,task:operations[op]}
  if(Object.hasOwn(dataNames,op)) return {...out,...normalizeData(n)}
  if(op==='image') {
    out.prompt=field(n.prompt)
    check(out.prompt.trim(),'请填写图片提示词。')
  } else if(op==='approval') {
    out.prompt=field(n.prompt,800)
    check(out.prompt.trim(),'请填写要人工核对的内容。')
  } else if(op==='condition') {
    check(operators.includes(n.operator),'请选择支持的判断方式。')
    out.operator=n.operator
    out.left=field(n.left)
    out.right=field(n.right??'')
  } else {
    out.value=field(n.value??'',12000)
    if(op==='parallel') {
      check(Array.isArray(n.children) && n.children.length>=2 && n.children.length<=8,'并行汇总需要选择 2 到 8 个分支。')
      out.children=n.children.map(id=>bounded(id,1,Number.MAX_SAFE_INTEGER))
    }
    if(op==='child' || (op==='batch'||op==='repeat') && n.child) out.child=bounded(n.child,1,Number.MAX_SAFE_INTEGER)
    if(op==='batch') out.concurrency=bounded(n.concurrency??1,1,4)
    if(op==='repeat') {
      out.count=bounded(n.count,1,32)
      out.until=field(n.until??'')
      if(out.until) {
        check(operators.includes(n.operator),'请设置循环终止条件。')
        out.operator=n.operator
        out.right=field(n.right??'')
      }
    }
    if((op==='repeat'||op==='batch') && !out.child) out.expression=field(n.expression??'{{item}}')
  }
  return out
}

function lookup(scope,raw) {
  const path=raw.trim().split('.')
  check(path.length<=16,'变量路径过深。')
  let v=scope
  for(const name of path) {
    check((ref.test(name)||digits.test(name)) && !['constructor','prototype','__proto__'].includes(name) &&
      v!=null && (typeof v==='object'||typeof v==='string') && Object.hasOwn(v,name),'找不到变量 '+raw+'，请核对名称和经过的分支。')
    v=v[name]
  }
  return v
}
export const display=v=>typeof v==='string'?v:JSON.stringify(v)
export function interpolate(text,scope,typed=true) {
  field(text,16000)
  function sub(x) {
    if(typeof x==='string') {
      const exact=/^\{\{\s*([^{}]+?)\s*\}\}$/.exec(x)
      if(exact && typed) return lookup(scope,exact[1])
      let remaining=64000
      return x.replace(/\{\{\s*([^{}]+?)\s*\}\}/g,(_,key)=>{
        const v=display(lookup(scope,key))
        remaining-=v.length
        check(remaining>=0,'绑定结果超出上限。')
        return v
      })
    }
    if(Array.isArray(x)) return x.map(sub)
    if(plain(x)) return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,sub(v)]))
    return x
  }
  let value=text
  if(typed && !/^\s*\{\{/.test(text) && /^\s*(?:["\[{]|-?\d|true$|false$|null$)/.test(text)) {
    try {value=JSON.parse(text)} catch {
      check(!/^\s*[\[{]/.test(text),'输入不是有效 JSON，请为对象的字段和变量引用加双引号。')
    }
  }
  return checkedValue(sub(checkedValue(value)))
}
function same(a,b) {
  if(a===b) return true
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b)) return false
  const keys=Object.keys(a)
  return keys.length===Object.keys(b).length && keys.every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]))
}
function condition(left,operator,right,scope) {
  const a=interpolate(left,scope)
  if(['empty','notempty'].includes(operator)) {
    const empty=a==null || a==='' || typeof a==='object' && !Object.keys(a).length
    return operator==='empty'?empty:!empty
  }
  const b=interpolate(right,scope)
  if(operator==='eq') return same(a,b)
  if(operator==='ne') return !same(a,b)
  if(operator==='contains') return Array.isArray(a)?a.some(v=>same(v,b)):typeof a==='string' && a.includes(display(b))
  check([a,b].every(n=>Number.isFinite(n)||typeof n==='string'&&n.trim()&&Number.isFinite(Number(n))),'大小比较需要两个数值。')
  return ({gt:+a>+b,gte:+a>=+b,lt:+a<+b,lte:+a<=+b})[operator]
}

export function usesLogic(canvas) {
  return Boolean(canvas && (canvas.inputs!==undefined || canvas.nodes?.some(n=>n.agent==='flow'||n.bind)))
}
export function freezeProgram(root,resolve,override) {
  const templates={}, agents=new Set(), visiting=new Set()
  let count=0
  function collect(id,flow,parallel,depth) {
    check(depth<=6 && !visiting.has(id),'禁止子工作流递归引用，嵌套最多 6 层。')
    check(++count<=128,'引用的子工作流过多。')
    check(!flow.parallel,'固定并行代码审查需要作为独立流程运行。')
    check(root.isolated || !flow.isolated,'子工作流要求独立工作区，请为主工作流开启隔离。')
    visiting.add(id)
    const steps=flow.steps
    for(const step of steps) {
      if(step.agent!=='flow') {
        check(!parallel||step.mode!=='write','并行分支禁止同时修改共享目录。请使用串行处理或固定并行审查。')
        agents.add(step.agent)
      }
      for(const ref of step.children || (step.child?[step.child]:[])) {
        const child=resolve(ref)
        collect(ref,child,parallel||step.op==='parallel'||step.concurrency>1,depth+1)
      }
    }
    templates[id]={steps,name:flow.name,inputs:flow.canvas?.inputs??{},human:Boolean(flow.human)}
    visiting.delete(id)
  }
  collect(0,root,false,0)
  const input=override===undefined?templates[0].inputs:override
  check(plain(input),'开始节点的输入应是 JSON 对象。')
  check(Buffer.byteLength(JSON.stringify(templates))<=512000,'工作流及依赖过大。')
  return {templates,input:checkedValue(input,16000),agents:[...agents]}
}

export class FlowPause extends Error {}
async function mapLimit(items,width,call) {
  const results=[],errors=[]
  let next=0
  async function work() {
    while(next<items.length && !errors.length) {
      const i=next++
      try { results[i]=await call(items[i],i) } catch(e) { errors.push(e) }
    }
  }
  await Promise.all(Array.from({length:Math.min(width,items.length)},work))
  if(errors.length) throw errors.find(e=>!(e instanceof FlowPause)) || errors[0]
  return checkedValue(results)
}

export async function executeProgram(program,hooks) {
  let budget=256, available=4
  const queue=[]
  async function limited(call) {
    // Limit actual processes across all nesting levels. Parents must not hold a slot.
    if(available) available--
    else await new Promise(resolve=>queue.push(resolve))
    try {
      hooks.check()
      return await call()
    } finally {
      if(queue.length) queue.shift()()
      else available++
    }
  }
  const {templates}=program
  async function run(id,argument,prefix,outer,stage,level=0) {
    const flow=templates[id]
    const input=plain(argument)?{...flow.inputs,...argument}:argument
    const scope={input,last:input,...outer}
    const history=[]
    let pos=0,failed=false
    async function perform(step,key,rootStage,action) {
      check(--budget>=0,'执行超过 256 个节点，已停止。')
      hooks.check()
      const ctx={step,key,stage:rootStage,template:id,level}
      const recorded=hooks.read(ctx)
      if(recorded) return recorded
      try {
        const event=await action(ctx)
        hooks.check()
        checkedValue(event.output)
        return hooks.write(ctx,event)
      } catch(error) {
        if(!(error instanceof FlowPause)) hooks.error(ctx,error)
        throw error
      }
    }
    if(!level && program.external) {
      const step={agent:'flow',mode:'review',op:'approval',task:'本机 API 调用'}
      await perform(step,'external',0,ctx=>hooks.gate(ctx,'本机 API 请求运行「'+flow.name+'」。批准后调用方可读取本次最终输出，先核对输入和授权。',input))
    }
    while(pos!==null && pos<flow.steps.length) {
      const step=flow.steps[pos], rootStage=stage??pos
      const key=prefix+'/'+pos
      const event=await perform(step,key,rootStage,async ctx=>{
        if(step.agent!=='flow') {
          const task=step.agent==='localtest'?step.task:interpolate(step.task,scope,false)
          check(task.trim() && task.length<=8000,'绑定后的 Agent 任务为空或超过 8000 字符。')
          return limited(()=>hooks.invoke(ctx,{...step,task},history))
        }
        const op=step.op
        if(op==='image') {
          const prompt=interpolate(step.prompt,scope,false)
          check(prompt.trim()&&prompt.length<=4000,'图片提示词需要 1 到 4000 字。')
          return hooks.gate(ctx,prompt,null)
        }
        if(op==='approval') return hooks.gate(ctx,interpolate(step.prompt,scope,false),scope.last)
        if(op==='condition') return {output:condition(step.left,step.operator,step.right,scope)}
        if(Object.hasOwn(dataNames,op)) {
          const value=step.value===undefined?null:interpolate(step.value,scope)
          if(sendsData(op)) {
            const prompt=step.task+' → '+step.url+' · 核对完整内容后批准发送'
            const gate={agent:'flow',mode:'review',op:'approval',task:prompt}
            await perform(gate,key+'/send',rootStage,guard=>hooks.gate(guard,prompt,value))
          }
          return {output:await limited(()=>hooks.data(ctx,value,v=>interpolate(v,scope,false)))}
        }
        const value=interpolate(step.value,scope)
        if(op==='value') return {output:value}
        const child=(ref,data,i,prior)=>run(ref,data,key+':'+i,{item:data,index:i,prior},rootStage,level+1)
        if(op==='child') return {output:await child(step.child,value,0,null)}
        if(op==='parallel') return {output:await mapLimit(step.children,4,(ref,i)=>child(ref,value,i,null))}
        const apply=async (item,index,prior)=>step.child?child(step.child,item,index,prior):
          interpolate(step.expression,{...scope,item,index,prior})
        if(op==='batch') {
          check(Array.isArray(value) && value.length<=64,'批量输入需要一个不超过 64 项的数组。')
          return {output:await mapLimit(value,step.concurrency,(item,i)=>apply(item,i,null))}
        }
        if(op==='repeat') {
          const outputs=[]
          let prior=value
          for(let index=0;index<step.count;index++) {
            const result=await apply(prior,index,prior)
            outputs.push(result)
            if(step.until && condition(step.until,step.operator,step.right,{...scope,index,prior,result})) break
            prior=result
          }
          return {output:outputs,iterations:outputs.length}
        }
        throw Error('未知流程节点。')
      })
      if(step.bind) scope[step.bind]=event
      scope.last=event.output
      if(event.run && step.agent!=='flow') history.push(event.run)
      if(event.failed) failed=true
      if(event.verified) failed=false
      const no=step.op==='condition'?!event.output:event.failed
      if(event.failed && step.route?.fail==null) throw Error('测试未通过，已停止后续步骤。')
      pos=step.route ? step.route[no?'fail':'pass'] : pos+1
    }
    check(!failed,'存在尚未复测通过的失败用例。')
    if(level && flow.human) {
      const step={agent:'flow',op:'approval',mode:'review',task:'子工作流确认'}
      await perform(step,prefix+'/confirm',stage,ctx=>hooks.gate(ctx,'确认子工作流「'+flow.name+'」的结果后继续',scope.last))
    }
    return scope.last
  }
  return run(0,program.input,'root',{},undefined)
}
