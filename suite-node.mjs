import {createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {runSuite} from './agent-test-tool.mjs'
import {projectTests,testEvidence} from './project-tests.mjs'
import {redactConnectionText} from './agent-connections.mjs'

export const testNames={auto:'自动识别',node:'Node.js',jest:'Jest',vitest:'Vitest'}
export function localStep(suite='auto') {
  if(typeof suite!=='string' || !Object.hasOwn(testNames,suite)) throw Error('无效的测试入口。')
  return {agent:'localtest',task:'完整测试 · '+testNames[suite],mode:'review',suite}
}
export function describeTest(cwd,suite='auto') {
  const step=localStep(suite)
  const {command,framework}=projectTests(cwd,undefined,suite)
  const path=join(cwd,'package.json')
  const scripts=command.startsWith('npm') && existsSync(path) ? JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')).scripts : null
  const lifecycle=scripts?['pretest','test','posttest'].filter(k=>typeof scripts[k]==='string').map(k=>k+' · '+scripts[k]):[]
  const fingerprint=createHash('sha256').update(JSON.stringify([step.suite,command,framework,lifecycle])).digest('hex')
  return {suite:step.suite,command,framework,fingerprint,scripts:lifecycle.map(s=>redactConnectionText(s))}
}

export async function runLocalTest({cwd,signal,progress,testInput,receipt}) {
  const input=describeTest(cwd,testInput.suite)
  if(input.fingerprint!==testInput.fingerprint) throw Error('测试命令或脚本已变化，请重新核对后运行。')
  const {command,framework,result}=await runSuite(cwd,signal,progress,input.suite)
  if(signal.aborted) return {cancelled:true}
  const log=redactConnectionText(result.log)
  const execution={command,exitCode:Number(result.exit),log}
  const failedCases=result.failure?.failedCases.map(s=>redactConnectionText(s))||[]
  receipt({execution,counts:result.counts,failedCases})
  const proof=testEvidence('本机测试',command,result,framework || 'auto')
  return {output:'已运行项目完整测试。',testsVerified:true,testEvidence:proof,testExecution:execution}
}
