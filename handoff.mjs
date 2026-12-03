const testCommand = /(?:^|[\s;&|"'`/\\])(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test|node(?:\.exe)?\s+(?:[^\r\n]*?\s)?--test|vitest(?:\.mjs)?\s+run|jest(?:\.js)?|pytest|cargo\s+test|go\s+test|dotnet\s+test)\b/i

function bounded(text, max) {
  return typeof text === 'string' ? text.trim().slice(0, max) : ''
}

function list(value, max) {
  return Array.isArray(value) ? [...new Set(value.slice(0, 24).map(text => bounded(text, max)).filter(Boolean))] : []
}

export function runReport(reply, declared, runtime, remaining = []) {
  const edits = [...(runtime?.edits?.values() || [])].slice(0, 24)
  const files = list([...edits.map(item => item.path), ...list(declared?.files, 500)], 500)
  const report = {
    summary: bounded(declared?.summary, 6000) || bounded(reply, 1800),
    files,
    verification: bounded(runtime?.tests, 8000) || bounded(declared?.verification, 4000) || '未记录（无法确认是否运行）',
    remaining: list([...list(declared?.remaining, 400), ...list(remaining, 400)], 400),
  }
  const declaredVerification = bounded(declared?.verification, 4000)
  if (runtime?.tests && declaredVerification && !/未运行|没有运行|未执行|^none$/i.test(declaredVerification)) {
    report.verification = `${report.verification}\nAgent 补充：${declaredVerification}`.slice(0, 8000)
  } else if (!runtime?.tests && declaredVerification && !/^(?:未运行|未执行)[。.]?$/.test(declaredVerification)) {
    report.verification = `Agent 报告：${declaredVerification}`
  }
  return { report, edits }
}

export function editedReport(value) {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('交接内容格式无效。')
  for (const [field, max] of [['summary', 6000], ['files', 12000], ['verification', 8000], ['remaining', 9600]]) {
    if (typeof value[field] !== 'string' || value[field].length > max) throw new Error('交接内容格式无效或过长。')
  }
  const lines = (field, max) => list(value[field].split(/\r?\n/), max)
  return {
    summary: bounded(value.summary, 6000), files: lines('files', 500),
    verification: bounded(value.verification, 8000), remaining: lines('remaining', 400),
  }
}

export function captureCommand(runtime, item, previous) {
  const command = bounded(item.command || previous?.command, 1000)
  if (command && testCommand.test(command) && Number.isInteger(item.exitCode)) {
    runtime.commands.set(item.id, `${command}\n退出码 ${item.exitCode}`)
    if (runtime.commands.size > 12) runtime.commands.delete(runtime.commands.keys().next().value)
  }
}

export function captureEdits(runtime, item) {
  if (item.status && item.status !== 'completed') return
  for (const change of (Array.isArray(item.changes) ? item.changes : []).slice(0, 24)) {
    const path = bounded(change?.path, 500)
    if (!path || (!runtime.edits.has(path) && runtime.edits.size === 24)) continue
    const diff = bounded(change.diff, 5000)
    runtime.edits.set(path, { path, diff: diff || runtime.edits.get(path)?.diff || '' })
  }
}
