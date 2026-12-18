import {randomUUID,createHash} from 'node:crypto'
import {executeProgram,freezeProgram,FlowPause,display,checkedValue} from './flow-logic.mjs'
import {createDataNodes,sendsData} from './flow-data.mjs'
import {inspectImage} from './flow-images.mjs'
import {documentCheck} from './scheduled-reports.mjs'
import {describeTest} from './suite-node.mjs'
import {redactConnectionText,routeIssue} from './agent-connections.mjs'

function receipt(run) {
  const {report,testFailure}=run
  const test=report.testExecution || testFailure
  const result={run:run.id,output:run.output || run.error || '',failed:Boolean(testFailure),
    verified:Boolean(run.testsVerified),summary:report.summary,files:report.files}
  if(test) Object.assign(result,{exitCode:test.exitCode,command:test.command,log:test.log})
  if(report.localTest?.counts) result.counts=report.localTest.counts
  return result
}
const safeError=e=>redactConnectionText(e?.message||'工作流执行失败。').slice(0,1000)

// The key encodes an immutable template, parent step, branch/iteration and local
// step. Only completed receipts can be replayed. Gates never infer an answer.
export function createFlowRunner({db,workflows,transact,updated,executionProject,makeWorkspace,review,connections,
  constraints,snapshot,checkIdle,startStep,runDetail,stale,prepareRecall,changes,onFinish,settings}) {
  db.exec('CREATE TABLE IF NOT EXISTS flow_receipts (batch INTEGER NOT NULL REFERENCES relay_batches(id), path TEXT NOT NULL, run INTEGER NOT NULL REFERENCES runs(id), value TEXT, PRIMARY KEY(batch,path))')
  db.exec('CREATE TABLE IF NOT EXISTS flow_images (run INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, type TEXT NOT NULL, content BLOB NOT NULL)')
  const getImage=db.prepare('SELECT type,content FROM flow_images i JOIN runs r ON r.id=i.run WHERE r.project=? AND i.run=? AND r.status=\'done\'')
  const read=db.prepare('SELECT run,value FROM flow_receipts WHERE batch=? AND path=?')
  const save=db.prepare('INSERT OR REPLACE INTO flow_receipts(batch,path,run,value) VALUES(?,?,?,?)')
  const status=db.prepare('SELECT status FROM relay_batches WHERE id=?')
  const setCursor=db.prepare('UPDATE relay_checkpoints SET cursor=?,stopped=? WHERE batch=?')
  const add=db.prepare("INSERT INTO runs(project,agent,mode,task,context,status,output,error) VALUES(?,'flow','review',?,'',?,?,?)")
  const join=db.prepare('INSERT INTO relay_members VALUES(?,?,?,0)')
  const report=db.prepare("INSERT INTO run_reports VALUES(?,?,'[]')")
  const running=new Set()
  const runData=createDataNodes(db)
  const currentDocuments=documentCheck(db)
  const citations=db.prepare(`SELECT json_extract(f.value,'$.documents') AS versions,
      coalesce(json_array_length(f.value,'$.output.sources'),json_array_length(f.value,'$.output')) AS used
    FROM flow_receipts f JOIN run_reports r ON r.run=f.run
    WHERE f.batch=? AND f.value IS NOT NULL AND json_extract(r.report,'$.flowNode.op') IN ('knowledge','report')`)
  function documentsCurrent(project,batch) {
    // Historical runs can still be inspected locally. A legacy citation
    // without version evidence cannot authorize a new export.
    return citations.all(batch).every(({versions,used})=>{
      const refs=JSON.parse(versions||'[]')
      return refs.length===used && currentDocuments(project,refs)
    })
  }
  function requireCurrent(project,batch) {
    if(!documentsCurrent(project,batch))throw Error('引用的知识库资料已变化或原版本无法核对，请重新运行工作流。')
  }

  function record(relay,ctx,event,state='done',error='') {
    return transact(()=>{
      const {key,step,stage}=ctx
      const text=display(event.output)??''
      const id=add.run(relay.project,step.task,state,text.slice(0,64000),error).lastInsertRowid
      join.run(id,relay.id,stage)
      const result={...event,run:id}
      report.run(id,JSON.stringify({summary:text.slice(0,1500),files:[],remaining:[],verification:'流程节点',
        flowNode:{key,label:step.task,bind:step.bind,op:step.op,output:event.output,iterations:event.iterations}}))
      // Keep the version proofs out of the variables visible to downstream steps.
      save.run(relay.id,key,id,state==='failed'?null:JSON.stringify({...result,documents:ctx.documents}))
      updated()
      return result
    })
  }
  function pin(program,cwd,project) {
    const routes={}
    for(const key of program.agents) {
      const c=connections.resolve(key,cwd,project)
      routes[key]={revision:c.revision,route:connections.publicRoute(c),parts:c.parts}
    }
    for(const flow of Object.values(program.templates)) for(const step of flow.steps) {
      if(step.agent!=='localtest') continue
      const {suite,command,fingerprint}=describeTest(cwd,step.suite)
      step.testInput={suite,command,fingerprint}
    }
    return routes
  }
  function connection(relay,cwd,agent) {
    const selected=connections.resolve(agent,cwd,relay.project)
    const issue=routeIssue(agent,agent,relay.setup.routes[agent],selected)
    if(issue) throw Error(issue.message)
    return selected
  }
  function inspect(project,template,input) {
    const program=freezeProgram(template,id=>workflows.workflow(project.id,id),input)
    const writers=Object.entries(program.templates).flatMap(([key,flow])=>key==='0'?[]:
      flow.steps.filter(step=>step.mode==='write').map(step=>flow.name+' · '+step.agent+' · '+step.task.slice(0,200)))
    const token=createHash('sha256').update(JSON.stringify([project.id,template.isolated,program])).digest('hex')
    return {program,writers,token}
  }
  function preview(project,template,input) {
    const {writers,token}=inspect(project,template,input)
    return {writers,token,isolated:template.isolated}
  }
  function start(project,template,input,consent,external) {
    checkIdle(project)
    const {program,writers,token}=inspect(project,template,input)
    if(writers.length&&consent!==token) throw Error('请先核对子工作流的修改权限和执行目录。')
    if(external) program.external=external
    if(template.kit)program.kit=template.kit
    settings?.check(project.id,Object.values(program.templates).flatMap(flow=>flow.steps))
    const workspace=template.isolated?makeWorkspace(project.cwd):undefined
    const target=executionProject(project,workspace)
    const setup={program,workspace,routes:pin(program,target.cwd,project.id),canvas:template.canvas,policy:settings?.policy(project.id),
      constraints:constraints(project.id),snapshot:snapshot(project.id)}
    const batch=transact(()=>workflows.begin(project.id,template.steps,template,setup,{stage:0,attempt:0,token:randomUUID()}))
    schedule(project,batch)
    return {batch}
  }

  function decide(project,data,image) {
    const relay=workflows.getCheckpoint(project.id,data.id)
    const {gate,token}=relay.cursor||{}
    if(!relay.setup.program||relay.status!=='paused'||!token||token!==data.token||typeof data.accept!=='boolean'||running.has(relay.id))
      throw Error('审批或续跑位置已变化，请重新查看。')
    const prior=gate && read.get(relay.id,gate.path)
    if(gate && (prior?.run!==gate.run || !JSON.parse(prior.value)?.pending)) throw Error('本次审批已经处理。')
    if(image && !(data.accept&&gate?.image)) throw Error('当前节点不接受图片。')
    const imported=data.accept&&gate?.image?inspectImage(image):null
    if(data.accept) {
      checkIdle(project)
      checkTool(project.id,relay.setup.program.kit)
      requireCurrent(project.id,relay.id)
      if(relay.setup.program.external && !db.prepare('SELECT 1 FROM flow_publications WHERE id=? AND project=?').get(relay.setup.program.external,project.id))
        throw Error('发布已撤销，请停止旧请求。')
      const cwd=executionProject(project,relay.setup.workspace).cwd
      const expected=relay.cursor.workspace
      if(expected && changes(cwd).fingerprint!==expected) throw Error('工作区已变化，请先核对并恢复原快照。')
      for(const agent of relay.setup.program.agents) connection(relay,cwd,agent)
      const outdated=stale(project.id)
      for(const {run} of db.prepare('SELECT run FROM flow_receipts WHERE batch=? AND value IS NOT NULL').all(relay.id)) {
        if(outdated(run)) throw Error('已完成节点的来源或记忆发生变化，请重新运行工作流。')
      }
      if(constraints(project.id).version!==relay.setup.constraints.version) throw Error('项目约束已经改变，请重新运行工作流。')
    }
    transact(()=>{
      if(gate) {
        const state=data.accept?'done':'failed'
        const value=JSON.parse(prior.value)
        delete value.pending
        value.approved=data.accept
        db.prepare("UPDATE runs SET status=?,error=? WHERE project=? AND id=? AND status='paused'").run(state,data.accept?'':'人工未通过',project.id,gate.run)
        db.prepare("UPDATE run_reports SET report=json_set(report,'$.flowNode.decision',?) WHERE run=?").run(data.accept?'已批准':'已拒绝',gate.run)
        if(imported) {
          value.output={run:gate.run,...imported}
          const text=JSON.stringify(value.output)
          const summary='已手动导入图片 · '+imported.width+' × '+imported.height+' · 运行 #'+gate.run
          db.prepare('INSERT INTO flow_images(run,type,content) VALUES(?,?,?)').run(gate.run,imported.type,image)
          db.prepare('UPDATE runs SET output=? WHERE id=? AND project=?').run(text,gate.run,project.id)
          db.prepare("UPDATE run_reports SET report=json_set(report,'$.summary',?,'$.flowNode.output',json(?),'$.flowNode.decision','已手动导入') WHERE run=?").run(summary,text,gate.run)
        }
        save.run(relay.id,gate.path,gate.run,JSON.stringify(value))
      }
      workflows.resume(project.id,relay.id)
      if(!data.accept) {
        db.prepare("UPDATE runs SET status='interrupted',error='审批未通过，流程停止' WHERE status='paused' AND id IN (SELECT run FROM flow_receipts WHERE batch=?)").run(relay.id)
        workflows.finishParallel(relay.id,'rejected')
      }
      else setCursor.run(JSON.stringify({stage:relay.cursor.stage,attempt:0,token:randomUUID()}),null,relay.id)
    })
    if(data.accept) schedule(project,relay.id)
    updated()
    return {batch:relay.id}
  }

  function checkTool(project,tool){
    if(tool&&!db.prepare("SELECT 1 FROM project_kit WHERE project=? AND kind='tool' AND id=? AND version=? AND enabled=1")
      .get(project,tool.id,tool.version))throw Error('原工具已修改、停用或移除，请停止本次调用。')
  }
  function schedule(project,batch) {
    running.add(batch)
    updated()
    setImmediate(async()=>{
      try {await drive(project,workflows.getCheckpoint(project.id,batch))}
      catch(e){workflows.finish(batch,'failed');console.error('Flow halted:',safeError(e))}
      finally {running.delete(batch);updated()}
    })
  }
  async function drive(project,relay) {
    const {setup,id}=relay
    const target=executionProject(project,setup.workspace)
    const pending=[]
    const check=()=>{if(status.get(id)?.status!=='running') throw Error('工作流已停止。')}
    const checkRun=run=>{
      if(stale(project.id)(run)) throw Error('先前运行的来源或记忆已变化，已停止复用。')
    }
    const hooks={
      check,
      read({key}) {
        const prior=read.get(id,key)
        if(!prior?.value) return
        const value=JSON.parse(prior.value)
        if(value.pending) return
        checkRun(prior.run)
        delete value.documents
        return value
      },
      write(ctx,event) {
        return event.run?event:record(relay,ctx,event)
      },
      error(ctx,cause) {
        if(status.get(id)?.status!=='running' || read.get(id,ctx.key)) return
        record(relay,ctx,{output:''},'failed',safeError(cause))
      },
      gate(ctx,prompt,last) {
        const prior=read.get(id,ctx.key)
        const gate=prior?.value?JSON.parse(prior.value):
          record(relay,{...ctx,step:{...ctx.step,task:prompt}},{output:last,pending:true},'paused')
        const image=ctx.step.op==='image'
        const message=image?'等待导入图片':'等待人工审批'
        pending.push({stage:ctx.stage,attempt:0,gate:{run:gate.run,path:ctx.key,prompt,...(image&&{image:true})},blocked:{code:'approval',message}})
        throw new FlowPause(message)
      },
      data(ctx,value,bind) {
        check()
        checkTool(project.id,setup.program.kit)
        if(sendsData(ctx.step.op))requireCurrent(project.id,id)
        return runData(target,id,ctx.key,ctx.step,value,bind,versions=>{ctx.documents=versions})
      },
      async invoke(ctx,step,history) {
        await prepareRecall(project,[step])
        check()
        requireCurrent(project.id,id)
        const source=history.map(run=>{checkRun(run);return runDetail(project,run)})
        const link=connection(relay,target.cwd,step.agent)
        const started=startStep(target,step,source,true,setup.constraints,setup.snapshot,link,{
          relay,flow:{key:ctx.key,stage:ctx.stage,bind:step.bind,label:step.task.slice(0,120)},
          flowTemplate:ctx.step.task===step.task?undefined:ctx.step.task,
        })
        const done=await started.completion
        check()
        if(done.blocked) {
          pending.push({stage:ctx.stage,attempt:0,blocked:done.blocked,stopped:done.id})
          throw new FlowPause(done.error)
        }
        if(done.status!=='done'&&!done.testFailure) throw Error(done.error||'节点没有完成。')
        return receipt(done)
      }
    }

    try {
      await executeProgram(setup.program,hooks)
      check()
      requireCurrent(project.id,id)
      const reviewRecord=setup.workspace?review(setup.workspace):null
      transact(()=>{
        if(reviewRecord) workflows.saveGitReview(id,reviewRecord)
        workflows.finishParallel(id,relay.human?'waiting':'done')
      })
      onFinish(project,id)
    } catch(error) {
      if(status.get(id)?.status!=='running') return
      if(error instanceof FlowPause && pending.length) {
        const pause=pending.find(p=>p.gate)||pending[0]
        const fingerprint=changes(target.cwd).fingerprint
        const cursor={...pause,workspace:fingerprint,token:randomUUID()}
        transact(()=>workflows.finishParallel(id,'paused',cursor,pause.gate?.run??pause.stopped??null))
      } else {
        const last=db.prepare('SELECT r.status,m.stage FROM relay_members m JOIN runs r ON r.id=m.run WHERE m.batch=? ORDER BY m.run DESC LIMIT 1').get(id)
        if(last?.status!=='failed') record(relay,{stage:last?.stage??0,key:'error',step:{task:'执行停止'}},{output:''},'failed',safeError(error))
        workflows.finishParallel(id,'failed')
      }
    }
  }
  // Persist the receipt in the same transaction as the underlying Agent result.
  function link(relay,ctx,run) {
    join.run(run,relay.id,ctx.stage)
    save.run(relay.id,ctx.key,run,null)
  }
  function finish(relay,ctx,run) {
    if(run.testFailure) workflows.recordTestFailure(run.id,run.testFailure)
    if(run.status==='done'||run.testFailure) save.run(relay.id,ctx.key,run.id,JSON.stringify(receipt(run)))
  }
  return {start,preview,decide,link,finish,running,documentsCurrent,image:(project,id)=>getImage.get(project,id)}
}
