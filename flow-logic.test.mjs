import test from 'node:test'
import assert from 'node:assert/strict'
import {compileCanvas} from './workflow-graph.mjs'
import {executeProgram,freezeProgram,interpolate,FlowPause} from './flow-logic.mjs'

const point={x:0,y:1}
const node=(op,props={})=>({agent:'flow',mode:'review',op,fail:null,...props})
const agent={agent:'codex',mode:'review',task:'检查 {{input}}',bind:'result1',fail:null}
function flow(...steps) {
  return compileCanvas({entry:'n0',start:point,end:point,inputs:{},nodes:steps.map((step,i)=>({
    id:'n'+i,pass:i===steps.length-1?'end':'n'+(i+1),...point,...step,
  }))})
}
const hooks={check(){},read(){},write(_ctx,e){return e},error(){}}
const execute=(graph,input={},extra={})=>executeProgram(freezeProgram(graph,null,input),{...hooks,...extra})

test('references are typed, single-pass, bounded and cannot traverse prototypes',()=>{
  const scope={a:[1,'{{b}}',false],b:0}
  assert.deepEqual(interpolate('{"v":"{{a}}","b":"{{b}}"}',scope),{v:scope.a,b:0})
  assert.equal(interpolate('{{a.1}}',scope),'{{b}}')
  assert.equal(interpolate('{{a.2}}',scope,false),'false')
  for(const ref of ['a.map','a.constructor','a.__proto__','x'])assert.throws(()=>interpolate('{{'+ref+'}}',scope))
  assert.throws(()=>interpolate('{"__proto__":123}',scope))
  assert.throws(()=>interpolate('{{a}}{{a}}',{a:'X'.repeat(34000)}))
})

test('branch exits and missing fields cannot silently fall through',async()=>{
  const graph=flow(node('condition',{left:'{{input.n}}',operator:'gte',right:'3',fail:'end'}),node('value',{value:'pass'}))
  assert.equal(await execute(graph,{n:3}),'pass')
  assert.equal(await execute(graph,{n:1}),false)
  await assert.rejects(execute(graph,{n:'A'}),/数值/)
  await assert.rejects(execute(graph,{}),/找不到变量/)
  assert.throws(()=>flow(node('condition',{left:'1',operator:'eq',right:'1'})))
  assert.throws(()=>flow(node('value',{bind:'a'}),node('value',{bind:'a'})),/重复/)
  assert.throws(()=>flow(node('value',{bind:'input'})))
})

test('ordered batch results can feed a bounded loop, until uses this iteration',async()=>{
  const graph=flow(node('batch',{value:'{{input.items}}',expression:'{{index}} {{item}}',concurrency:2,bind:'清单'}),
    node('repeat',{value:'{{清单.output.1}}',count:5,expression:'{{item}}+',until:'{{result}}',operator:'eq',right:'1 b++'}))
  assert.deepEqual(await execute(graph,{items:['a','b']}),['1 b+','1 b++'])
  assert.throws(()=>flow(node('repeat',{count:33})))
  await assert.rejects(execute(graph,{items:Array(65).fill('a')}),/64/)
})

test('nested concurrent work is globally bounded, outputs stay in input order',async()=>{
  const root=flow(node('batch',{value:'{{input.items}}',child:1,concurrency:4}))
  const sub=flow(node('parallel',{children:[2,2],value:'{{input}}'}))
  const leaf=flow(agent)
  const items=[15,1,7,3,9]
  const program=freezeProgram(root,id=>id===1?sub:leaf,{items})
  let active=0,peak=0
  const actual=await executeProgram(program,{...hooks,async invoke(ctx,step){
    peak=Math.max(peak,++active)
    await new Promise(resolve=>setTimeout(resolve,Number(step.task.split(' ')[1])))
    active--
    return {output:step.task}
  }})
  assert.equal(peak,4)
  assert.deepEqual(actual,items.map(n=>['检查 '+n,'检查 '+n]))
})
test('reject cycles, nested shared writes and lost isolation before calling any Agent',()=>{
  const fork=flow(node('parallel',{children:[1,1],value:'x'}))
  const child=flow(node('child',{child:2}))
  const write=flow({...agent,mode:'write'})
  assert.throws(()=>freezeProgram(child,()=>child),/递归/)
  assert.throws(()=>freezeProgram(fork,id=>id===1?child:write),/共享目录/)
  assert.throws(()=>freezeProgram(child,()=>({...write,isolated:true})),/独立/)
})

test('a gate pauses before downstream execution, replay uses the saved result exactly once',async()=>{
  const graph=flow(agent,node('approval',{prompt:'核对 {{result1.output}}'}),node('value',{value:'ok {{last}}'}))
  const saved=new Map()
  let allow=false,invocations=0
  const custom={
    read:ctx=>saved.get(ctx.key),
    write(ctx,e){saved.set(ctx.key,e);return e},
    invoke(){invocations++;return {output:'ready'}},
    gate(ctx,prompt,last){
      assert.equal(prompt,'核对 ready')
      if(!allow) throw new FlowPause()
      return {output:last}
    },
  }
  await assert.rejects(execute(graph,{},custom),FlowPause)
  assert.equal(saved.size,1)
  allow=true
  assert.equal(await execute(graph,{},custom),'ok ready')
  assert.equal(invocations,1)
})
test('testing failures remain blocking until new test evidence passes',async()=>{
  const suite={agent:'localtest',mode:'review',suite:'jest',fail:'n1',pass:'end'}
  const fail={output:'red',failed:true}
  await assert.rejects(execute(flow(suite,node('value',{value:'not a test'})),{},{invoke:()=>fail}),/复测/)
  const passes=flow(suite,{...suite,fail:null})
  assert.equal(await execute(passes,{},{invoke:ctx=>ctx.stage?{output:'green',verified:true}:fail}),'green')
})
