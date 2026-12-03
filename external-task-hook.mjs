import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { execFileSync } from 'node:child_process'

const states = {
  SessionStart: 'idle', UserPromptSubmit: 'running', Stop: 'stopped',
  Interrupt: 'stopped', SessionEnd: 'closed',
}

function titleOf(event) {
  const line = [event.prompt, event.session_title].find(value => typeof value === 'string' && value.trim())
    ?.trim().split(/\r?\n/, 1)[0]
  return (line || '').replace(/\b(?:Bearer\s+\S+|(?:sk-|xai-|ghp_|gho_|github_pat_|AIza)[\w-]+)\b/gi, '[已隐藏]')
    .replace(/(?:token|password|api[_ -]?key|secret)\s*[:=]\s*\S+/gi, '[已隐藏]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 120)
}

function projectRoot(cwd) {
  try {
    const root = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 900, maxBuffer: 8192,
    }).trim()
    return isAbsolute(root) ? realpathSync(root) : cwd
  } catch { return cwd }
}

try {
  const [agent, directory] = process.argv.slice(2)
  if (process.env.RELAY_WORKBENCH_MANAGED !== '1' && ['codex', 'claude'].includes(agent) && isAbsolute(directory)) {
    const input = readFileSync(0)
    if (input.length <= 1024 * 1024) {
      const event = JSON.parse(input.toString('utf8').replace(/^\uFEFF/, ''))
      const { session_id: session, hook_event_name: kind } = event
      if (Object.hasOwn(states, kind) && typeof session === 'string' && session.length > 0 && session.length < 256 &&
          typeof event.cwd === 'string' && isAbsolute(event.cwd)) {
        const cwd = realpathSync(event.cwd)
        const id = createHash('sha256').update(agent + '\0' + session).digest('hex')
        mkdirSync(directory, { recursive: true })
        const target = join(directory, id + '.json')
        let previous
        try { previous = JSON.parse(readFileSync(target, 'utf8')) } catch {}
        const project = previous?.cwd === cwd ? previous.project : projectRoot(cwd)
        const state = kind === 'SessionStart' && event.source === 'compact' && previous
          ? previous.state : states[kind]
        const title = kind === 'UserPromptSubmit' ? titleOf(event) : previous?.title || titleOf(event)
        const record = { id, agent, cwd, project, name: basename(project) || project, title, state, updatedAt: Date.now() }
        const temporary = join(directory, id + '.' + randomUUID() + '.tmp')
        try {
          writeFileSync(temporary, JSON.stringify(record), { flag: 'wx' })
          renameSync(temporary, target)
        } finally { rmSync(temporary, { force: true }) }
      }
    }
  }
} catch { /* Discovery is advisory. Never block or alter an Agent turn. */ }
