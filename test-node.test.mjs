import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {compileCanvas} from './workflow-graph.mjs'
import {describeTest,runLocalTest} from './suite-node.mjs'
import {ProjectTestFailure,skipsStepTests} from './project-tests.mjs'

test('a writer can leave testing to the next relay step without waiving an explicit test request',()=>{
  for(const line of ['不能改测试，无需自己跑测试','请勿修改用例，不用自行运行完整测试','不要再亲自执行单测','do not run tests'])
    assert.equal(skipsStepTests(line),true,line)
  for(const line of ['请自己跑完整测试','不能改动测试文件，请使用 node --test 运行完整测试','自己执行单测','run tests'])
    assert.equal(skipsStepTests(line),false,line)
})

test('test nodes compile from validated suites and never execute text or ask for agent write mode',()=>{
  const node={id:'verify',agent:'localtest',suite:'auto',x:211,y:10,mode:'review',task:'untrusted',pass:'end',fail:null}
  const graph={entry:node.id,start:{x:0,y:10},end:{x:510,y:10},nodes:[node]}
  const {steps}=compileCanvas(graph)
  assert.equal(steps.length,1)
  assert.equal(steps[0].suite,'auto')
  assert.doesNotMatch(steps[0].task,/untrusted/)
  for(const extra of [{mode:'write'},{suite:'npm test'},{suite:'__proto__'},{suite:'unknown'}])
    assert.throws(()=>compileCanvas({...graph,nodes:[{...node,...extra}]}))
  const fail={...node,id:'repair',agent:'codex',task:'review',x:420}
  const mixed=compileCanvas({...graph,nodes:[{...node,fail:'repair'},fail]})
  assert.equal(mixed.steps[0].route.fail,1)
})

test('same input can run after code changes while prior failure receipt stays intact',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'relay-node-trial-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const file=join(cwd,'sample.test.mjs')
  const program=expected=>"import test from 'node:test';import assert from 'node:assert/strict';test('count',()=>assert.equal(1,"+expected+"))"
  writeFileSync(file,program(2))
  const testInput=describeTest(cwd,'node')
  const log=[]
  const run=()=>runLocalTest({cwd,signal:new AbortController().signal,testInput,progress:()=>{},receipt:e=>log.push(e)})
  await assert.rejects(run(),ProjectTestFailure)
  writeFileSync(file,program(1))
  assert.ok((await run()).testsVerified)
  assert.equal(log[0].execution.exitCode,1)
  assert.ok(log[0].failedCases.includes('count'))
  assert.equal(log[1].execution.exitCode,0)
  assert.deepEqual(log[1].counts,[1,1,0,0,0,0])
})

test('automatic npm test detects changed scripts before reusing inputs',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'relay-node-plan-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const write=scripts=>writeFileSync(join(cwd,'package.json'),JSON.stringify({scripts}))
  write({test:'jest'})
  const testInput=describeTest(cwd)
  assert.equal(testInput.framework,'jest')
  assert.match(testInput.command,/npm/)
  write({pretest:'other',test:'jest'})
  assert.notEqual(describeTest(cwd).fingerprint,testInput.fingerprint)
  await assert.rejects(runLocalTest({cwd,testInput}),/变化/)
})
