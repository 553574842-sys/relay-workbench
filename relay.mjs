export const maxReworks = 2
const reviewers = { dsh: 'DSH', antigravity: 'Antigravity' }

export function canRework(steps) {
  if (steps.some(step => step.route) || steps[0]?.mode !== 'write') return false
  const order = steps.map(step => step.agent).join(' → ')
  return order === 'codex → dsh → antigravity' || order === 'codex → claude → dsh → antigravity'
}

export function planRework(steps, completedAttempts, failures, limit = maxReworks) {
  if (completedAttempts >= limit) return null
  const attempt = completedAttempts + 1
  const sources = failures.map(({ agent, id }) => reviewers[agent] + ' 的测试失败（运行 #' + id + '）').join('；')
  const task = [
    '自动返工第 ' + attempt + '/' + limit + ' 次。' + sources + '。',
    '根据交接中的失败用例和原始日志查明原因，在本项目中修复问题，并实际重跑完整测试。遵守原始任务的约束，不要通过删除、跳过或弱化用例掩盖失败。',
    '原始 Codex 任务\n' + steps[0].task,
  ].join('\n\n')
  return { stage: 0, attempt, task }
}

export function reworkStopped(limit) {
  return limit === 0 ? '未启用自动返工，接力已停止。' : `已自动返工 ${limit} 次，测试仍失败，接力已停止。`
}

export function advanceRelay(steps, cursor, finished, limit = maxReworks) {
  const { stage, attempt } = cursor
  const failure = finished.testFailure ? finished.id : cursor.failure
  const route = steps[stage].route
  if (route) {
    const unresolved = finished.testsVerified ? null : failure
    const next = finished.status === 'done' ? route.pass : finished.status === 'failed' && finished.testFailure ? route.fail : null
    if (next === null) {
      const rejected = finished.status === 'done' && unresolved
      return { status: rejected ? 'failed' : finished.status, outcome: rejected ? unresolved : finished.id, failure: unresolved }
    }
    return { stage: next, attempt, failure: unresolved }
  }
  if (finished.status === 'done' && stage + 1 < steps.length) return { stage: stage + 1, attempt, failure }
  if (canRework(steps) && reviewers[finished.agent] && finished.status === 'failed' && finished.testFailure) {
    const retry = planRework(steps, attempt, [finished], limit)
    return retry ? { ...retry, failure } : { status: 'failed', outcome: finished.id, failure, exhausted: true }
  }
  return { status: finished.status, outcome: finished.id, failure }
}

export function isLastStep(steps, index) {
  const route = steps[index].route
  return route ? route.pass === null && route.fail === null : index === steps.length - 1
}

export async function continueRelay(steps, first, runNext) {
  let cursor = { stage: 0, attempt: 0 }
  let finished = await first
  const results = new Map()
  while (true) {
    results.set(finished.id, finished)
    cursor = advanceRelay(steps, cursor, finished)
    if (cursor.status) return { finished: results.get(cursor.outcome), ...(cursor.exhausted && { exhausted: true }) }
    const step = steps[cursor.stage]
    finished = await runNext(cursor.task ? { ...step, task: cursor.task } : step, finished,
      isLastStep(steps, cursor.stage), cursor.stage, cursor.attempt)
  }
}

export const continueBranch = continueRelay
