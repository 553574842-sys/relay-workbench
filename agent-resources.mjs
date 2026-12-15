import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {join} from 'node:path'
import {readFile} from 'node:fs/promises'

const runFile=promisify(execFile)
const alive=child=>Number.isSafeInteger(child?.pid) && child.pid>0 && child.exitCode===null && child.signalCode===null
export async function sampleChildren(pids) {
  const ids=[...new Set(pids.filter(pid=>Number.isSafeInteger(pid)&&pid>0))]
  const rows=new Map()
  if(!ids.length)return rows
  try {
    if(process.platform==='win32') {
      const binary=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
      const code='@(Get-Process -Id '+ids.join(',')+' -ErrorAction SilentlyContinue) | ForEach-Object { "$($_.Id) $($_.WorkingSet64) $($_.TotalProcessorTime.Ticks)" }'
      const {stdout}=await runFile(binary,['-NoLogo','-NoProfile','-NonInteractive','-Command',code],{windowsHide:true,timeout:4500})
      for(const line of stdout.trim().split(/\r?\n/)) {
        const [pid,bytes,ticks]=line.split(' ').map(Number)
        if(ids.includes(pid)&&Number.isFinite(bytes)&&Number.isFinite(ticks)) rows.set(pid,{bytes,cpuMs:Math.round(ticks/10000)})
      }
    } else if(process.platform==='linux') {
      for(const id of ids) {
        const text=await readFile('/proc/'+id+'/status','utf8').catch(()=>'')
        const kb=text.match(/^VmRSS:\s+(\d+) kB/m)
        if(kb)rows.set(id,{bytes:Number(kb[1])*1024})
      }
    }
  } catch { /* An unavailable metric must not affect the task. */ }
  return rows
}

// Command-line drivers exit after a turn. Only idle services and their cache need a timer.
// Never signal a PID found by discovery or disturb a running or approval-blocked task.
export function createAgentResources(db,{busy,discard,now=Date.now,sample=sampleChildren,interval=15000}) {
  db.exec('CREATE TABLE IF NOT EXISTS agent_idle (project INTEGER PRIMARY KEY, minutes INTEGER NOT NULL DEFAULT 5, activity INTEGER NOT NULL, sleeping INTEGER NOT NULL DEFAULT 0)')
  const get=db.prepare('SELECT minutes,activity,sleeping FROM agent_idle WHERE project=?')
  const activity=db.prepare('INSERT INTO agent_idle(project,activity) VALUES(?,?) ON CONFLICT(project) DO UPDATE SET activity=excluded.activity,sleeping=0')
  const due=db.prepare('SELECT project FROM agent_idle WHERE sleeping=0 AND activity+60000*minutes<=?')
  const pause=db.prepare('UPDATE agent_idle SET sleeping=1 WHERE project=?')
  const latest=db.prepare("SELECT id,agent,status FROM runs WHERE project=? AND agent IN ('codex','claude','dsh','antigravity') AND id IN (SELECT max(id) FROM runs WHERE project=? GROUP BY agent) ORDER BY id DESC")
  const lastSession=db.prepare("SELECT json_extract(report,'$.protocol.sessions[#-1]') AS method FROM run_reports WHERE run=? AND json_valid(report)")
  const children=new Map()
  const touch=id=>activity.run(id,now())
  const owned=id=>[...children].filter(([child,entry])=>entry.project===id&&alive(child))
  function watch(task,child) {
    if(!alive(child))return
    children.set(child,{project:task.project,agent:task.agent,run:task.id,started:now()})
    const release=()=>children.delete(child)
    child.once('exit',release)
    child.once('close',release)
  }
  function sleep(id) {
    if(busy(id)||owned(id).length)return false
    if(!get.get(id))touch(id)
    pause.run(id)
    discard(id)
    return true
  }
  function tick() {
    for(const {project} of due.all(now())) sleep(project)
  }
  const timer=interval && setInterval(tick,interval)
  if(timer) timer.unref()
  let sampling
  async function manage(id,{action,minutes}) {
    if(action==='sleep'){
      if(!sleep(id)) throw Error('项目仍有任务或进程在执行。完成后才能休眠。')
    }else if(action==='wake')touch(id)
    else if(action==='timer'){
      if(![1,5,15,30].includes(minutes)) throw Error('空闲时间选项无效。')
      if(!get.get(id))touch(id)
      db.prepare('UPDATE agent_idle SET minutes=? WHERE project=?').run(minutes,id)
    }else if(action!=='read')throw Error('资源操作无效。')
    tick()
    if(owned(id).length){
      sampling??=sample([...children.keys()].filter(alive).map(c=>c.pid)).finally(()=>{sampling=undefined})
    }
    const measurements=await sampling
    const processes=owned(id).map(([child,entry])=>({agent:entry.agent,run:entry.run,pid:child.pid,
      elapsed:Math.max(0,now()-entry.started),...measurements?.get(child.pid)}))
    const settings=get.get(id)
    return {sleeping:Boolean(settings?.sleeping),minutes:settings?.minutes??5,busy:busy(id)||Boolean(processes.length),
      processes,recent:latest.all(id,id).map(row=>({...row,method:lastSession.get(row.id)?.method}))}
  }
  return {touch,watch,manage,tick,asleep:id=>Boolean(get.get(id)?.sleeping),close:()=>clearInterval(timer)}
}
