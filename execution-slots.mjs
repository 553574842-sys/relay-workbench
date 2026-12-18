// A limit of zero leaves the workbench's existing scheduler in control.
// Waiting for a slot never consumes a step's time allowance.
export function createExecutionSlots(globalLimit) {
  const waiting = []
  const running = new Map()
  let total = 0
  function drain() {
    const cap = globalLimit()
    for (let i = 0; i < waiting.length && (!cap || total < cap);) {
      const job = waiting[i]
      const count = running.get(job.project) ?? 0
      if (job.limit && count >= job.limit) { i++; continue }
      waiting.splice(i,1)
      job.signal.removeEventListener('abort',job.cancel)
      running.set(job.project,count+1)
      total++
      let released = false
      job.accept(() => {
        if (released) return
        released = true
        total--
        const left = running.get(job.project)-1
        if (left) running.set(job.project,left)
        else running.delete(job.project)
        drain()
      })
    }
  }
  function acquire(project,limit,signal,onWait) {
    return new Promise((accept,reject)=>{
      signal.throwIfAborted()
      const job = {project,limit,signal,accept}
      job.cancel = () => {
        const index = waiting.indexOf(job)
        if (index!==-1) waiting.splice(index,1)
        reject(signal.reason)
      }
      signal.addEventListener('abort',job.cancel,{once:true})
      waiting.push(job)
      drain()
      if (waiting.includes(job)) onWait?.()
    })
  }
  return {acquire,drain}
}
