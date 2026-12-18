import { createInterface } from 'node:readline'
import { agentLauncher, spawnAgent } from './agent-launchers.mjs'
import { codexSuiteProof, projectTests } from './project-tests.mjs'
import { captureCommand, captureEdits } from './handoff.mjs'
import { ConnectionError } from './agent-connections.mjs'
import { projectTestToolName, createAgentTestTool } from './agent-test-tool.mjs'

export const agents = {
  codex: { label: 'Codex' },
  claude: { label: 'Claude Code' },
}

function launch(name, args, { cwd, connection }) {
  return spawnAgent(connection?.launcher || agentLauncher(name), args, {
    cwd, env: connection?.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function readJsonLines(stream, onEvent) {
  createInterface({ input: stream }).on('line', line => {
    try { onEvent(JSON.parse(line)) } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  })
}

function processExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
}

export async function runCodex(options) {
  const args = ['app-server', '--listen', 'stdio://']
  if (process.platform === 'win32') args.push('-c', 'features.prefer_mxc=true')
  const child = launch('codex', args, options)
  options.onChild?.(child)
  let output = '', errorText = '', threadId, turnId, id = 0, stopping = false
  let finish
  let protocolFailure
  const pending = new Map()
  const started = new Map()
  const runtime = { edits: new Map(), commands: new Map() }
  const completed = new Promise(resolve => { finish = resolve })
  child.stdin.on('error', () => {})
  child.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-2000) })
  const exited = processExit(child).then(
    ({ code }) => { throw new Error(errorText.trim() || `Codex App Server 已退出（${code}）`) },
    error => { throw new Error(`无法启动 Codex：${error.message}`) },
  )
  exited.catch(() => {})
  const send = data => {
    if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  }
  function request(method, params) {
    return Promise.race([exited, new Promise((resolve, reject) => {
      const key = ++id
      const timer = setTimeout(() => { pending.delete(key); reject(new Error(`Codex ${method} 请求超时`)) }, 30000)
      timer.unref()
      pending.set(key, { resolve, reject, timer })
      send({ id: key, method, params })
    })])
  }

  const abort = () => {
    stopping = true
    if (threadId && turnId) {
      request('turn/interrupt', { threadId, turnId }).catch(() => child.kill())
      const timer = setTimeout(() => child.kill(), 5000)
      timer.unref()
    } else child.kill()
  }
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  readJsonLines(child.stdout, event => {
    if (!event.method && pending.has(event.id)) {
      const { resolve, reject, timer } = pending.get(event.id)
      clearTimeout(timer)
      pending.delete(event.id)
      if (event.error) reject(new Error(event.error.message))
      else resolve(event.result)
      return
    }
    const p = event.params || {}
    if (event.method && event.id !== undefined) {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(event.method)) {
        const file = event.method.includes('fileChange')
        const prompt = file ? [p.grantRoot,p.reason].filter(Boolean).join('\n') :
          p.command && [p.command,p.cwd,p.reason].filter(Boolean).join('\n')
        if(!prompt) options.progress('Codex 未提供具体操作，授权请求已拒绝。')
        options.approve(prompt,file?'file':'command').then(approved => send({ id: event.id, result: { decision: approved ? 'accept' : 'decline' } }))
      } else {
        send({ id: event.id, error: { code: -32601, message: 'Workbench does not support this request' } })
      }
      return
    }
    if (event.method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      output += p.delta
      options.delta(p.delta)
    }
    if (event.method === 'item/started') {
      if (p.item?.type === 'commandExecution') {
        options.progress(p.item.command || '执行命令')
        if (p.item.id && started.size < 100) started.set(p.item.id, p.item)
      }
      if (p.item?.type === 'fileChange') options.progress('修改工作区文件')
    }
    if (event.method === 'item/completed') {
      if (p.item?.type === 'commandExecution') {
        const previous = started.get(p.item.id)
        captureCommand(runtime, p.item, previous)
        if (runtime.commands.has(p.item.id)) {
          try { runtime.proof = codexSuiteProof(options.cwd, p.item, previous) }
          catch { runtime.proof = undefined }
        }
        started.delete(p.item.id)
      }
      if (p.item?.type === 'fileChange') { runtime.proof = undefined; captureEdits(runtime, p.item) }
    }
    if (event.method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) {
      if (!output) options.delta(p.item.text)
      output = p.item.text
    }
    if (event.method === 'error' && !p.willRetry) protocolFailure = p.error?.message
    if (event.method === 'turn/completed') finish(p.turn)
  })

  try {
    await request('initialize', { clientInfo: { name: 'local-agent-workbench', version: '0.1.0' },
      ...(options.fork && { capabilities: { experimentalApi: true } }) })
    send({ method: 'initialized' })
    const launchParams = { cwd: options.cwd, approvalPolicy: 'on-request', sandbox: options.mode === 'write' ? 'workspace-write' : 'read-only' }
    const model=options.connection?.pinnedModel
    if(model) launchParams.model=model
    const { thread, model:selected } = options.fork
      ? await request('thread/fork', { ...launchParams, threadId: options.fork.id, path: options.fork.path, excludeTurns: true })
      : options.session
      ? await request('thread/resume', { ...launchParams, threadId: options.session, excludeTurns: true })
      : await request('thread/start', launchParams)
    if (model && selected!==model) throw new ConnectionError('model','Codex 未确认指定模型，已停止派活。')
    threadId = thread.id
    if (!threadId || threadId === options.fork?.id) throw Error('无法建立独立的 Codex 分支，已停止。')
    options.saveSession(threadId)
    let text = options.prompt
    if (options.verifyTests) {
      const plan = projectTests(options.cwd, 'codex')
      const command = plan.command.startsWith('node --permission ') ? 'node --test' : plan.command
      text += '\n\n本棒需要可核验的完整测试记录。请先完成所有检查和改动，最后一次工具调用单独运行以下完整命令，不要拼接 git、输出重定向、退出码处理或其他语句。保留完整的测试统计，之后直接交接。\n' + command
    }
    const { turn } = await request('turn/start', { threadId, input: [{ type: 'text', text }] })
    turnId = turn.id
    const result = await Promise.race([completed, exited])
    if (stopping || result.status === 'interrupted') return { cancelled: true }
    if (result.status !== 'completed') throw new Error(result.error?.message || protocolFailure || `Codex 返回状态 ${result.status}`)
    const commands = [...runtime.commands.values()].slice(-12)
    if (runtime.proof) return { output, edits:runtime.edits, ...runtime.proof }
    return { output, edits: runtime.edits, testEvidence: commands.length ? `执行记录\n${commands.join('\n\n')}` : '' }
  } finally {
    options.signal.removeEventListener('abort', abort)
    for (const entry of pending.values()) clearTimeout(entry.timer)
    child.kill()
  }
}

export async function runClaude(options) {
  const testTool = options.allowTestTool ? await createAgentTestTool(options, 'Claude') : undefined
  try {
    return await runClaudeSession(options, testTool)
  } finally {
    testTool?.close()
  }
}

async function runClaudeSession(options, testTool) {
  const args = [
    '--print', '--verbose', '--output-format', 'stream-json', '--include-partial-messages',
    '--setting-sources', 'user', '--strict-mcp-config',
    '--permission-mode', options.mode === 'write' ? 'acceptEdits' : 'plan',
  ]
  if (options.connection?.pinnedModel) args.push('--model',options.connection.pinnedModel)
  if (options.connectionCheck) args.push('--tools', '')
  else if (options.mode !== 'write') args.push('--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent')
  if (testTool) args.push('--mcp-config', JSON.stringify(testTool.config), '--allowedTools', projectTestToolName)
  if (options.fork) args.push('--resume', options.fork.path, '--fork-session')
  else if (options.session) args.push('--resume', options.session)
  const child = launch('claude', args, options)
  options.onChild?.(child)
  let result, output = '', streamed = false, errorText = ''
  let connectionTimedOut = false
  const firstReply = options.connection?.claudeDir && setTimeout(() => {
    connectionTimedOut = true
    child.kill()
  }, 45000)
  firstReply?.unref()
  child.stdin.on('error', () => {})
  child.stderr.on('data', chunk => { errorText = (errorText + chunk).slice(-2000) })
  const exited = processExit(child)
  const abort = () => child.kill()
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  readJsonLines(child.stdout, event => {
    if (event.type === 'system' && event.subtype === 'init' && event.session_id) {
      if (event.session_id === options.fork?.id) {
        errorText = '无法建立独立的 Claude Code 分支，已停止。'
        child.kill()
        return
      }
      options.saveSession(event.session_id)
    }
    if (event.type === 'stream_event') {
      const frame = event.event
      if (frame?.type === 'message_start') clearTimeout(firstReply)
      if (frame?.delta?.type === 'text_delta') {
        streamed = true
        options.delta(frame.delta.text)
      }
      if (frame?.content_block?.type === 'tool_use') options.progress(frame.content_block.name)
    }
    if (event.type === 'assistant') {
      clearTimeout(firstReply)
      const blocks = event.message?.content || []
      const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
      if (text) output = text
      if (text && !streamed) options.delta(text)
      for (const block of blocks) if (block.type === 'tool_use') options.progress(block.name)
    }
    if (event.type === 'result') result = event
  })
  const testInstruction = testTool && [
    `When you need to run this project's complete tests, call ${projectTestToolName} with no arguments after the last edit. Use its actual result as test evidence. Use this tool for tests instead of the terminal.`,
    options.verifyTests && 'This run requires a passing full test result before reporting completion.',
  ].filter(Boolean).join(' ')
  child.stdin.end([options.prompt, testInstruction].filter(Boolean).join('\n\n'), 'utf8')
  try {
    const { code } = await exited
    if (options.signal.aborted) return { cancelled: true }
    if (connectionTimedOut) throw new ConnectionError('network', '路由连接超时，请检查代理、网络和供应商状态。')
    if (code !== 0 || !result || result.is_error) {
      throw new Error(result?.errors?.join('\n') || result?.result || errorText.trim() || `Claude Code 已退出（${code}）`)
    }
    return { output: typeof result.result === 'string' ? result.result : output, ...testTool?.evidence(options.verifyTests) }
  } finally {
    clearTimeout(firstReply)
    options.signal.removeEventListener('abort', abort)
  }
}
