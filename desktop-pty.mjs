import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { spawn } from 'node-pty'

let terminal
const send = (kind, data) => process.stdout.write(JSON.stringify({ kind, ...data }) + '\n')
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })

function dispose() {
  if (!terminal) return
  const old = terminal
  terminal = undefined
  try { old.kill() } catch { /* The shell may have already exited. */ }
}

function dimensions({ cols, rows }) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || cols > 500 || rows < 1 || rows > 200) {
    throw Error('终端窗口尺寸无效。')
  }
  return { cols, rows }
}

input.on('line', line => {
  try {
    const message = JSON.parse(line)
    if (message.kind === 'terminal-open' && !terminal) {
      const { cwd } = message
      if (typeof cwd !== 'string' || !isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw Error('找不到项目目录。')
      const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const active = spawn(shell, ['-NoLogo'], { name: 'xterm-256color', cwd, env: { ...process.env, TERM: 'xterm-256color' }, ...dimensions(message) })
      terminal = active
      active.onData(data => {
        if (active !== terminal) return
        if (!send('terminal-data', { data })) {
          active.pause()
          process.stdout.once('drain', () => { if (active === terminal) active.resume() })
        }
      })
      active.onExit(({ exitCode }) => {
        if (active !== terminal) return
        terminal = undefined
        send('terminal-exit', { exitCode })
        input.close()
        process.stdin.destroy()
      })
      send('terminal-ready', {})
    }
    if (message.kind === 'terminal-input' && typeof message.data === 'string' && terminal) terminal.write(message.data)
    if (message.kind === 'terminal-size' && terminal) {
      const { cols, rows } = dimensions(message)
      terminal.resize(cols, rows)
    }
  } catch (error) {
    send('terminal-error', { message: error.message })
    if (!terminal) { input.close(); process.stdin.destroy() }
  }
})
input.on('close', dispose)
process.stdout.on('error', () => { dispose(); process.exit(1) })
