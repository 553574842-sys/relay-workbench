import { relative, resolve } from 'node:path'
import { ConnectionError } from './agent-connections.mjs'
import { createInterface } from 'node:readline'
import { agentLauncher, defaultDshDesktop, spawnAgent } from './agent-launchers.mjs'
import { MissingProjectTestEvidence, projectTests, testEvidence, testResult } from './project-tests.mjs'
import { isJestTool, jestToolResult, jestToolServer } from './dsh-jest.mjs'
import { createAgentTestTool } from './agent-test-tool.mjs'

export const acpAgents = {
  dsh: { label: 'DeepSeek Harness' },
  antigravity: { label: 'Antigravity' },
}

function launchAcp(name, launcher, { cwd, mode, verifyTests, connection }) {
  const env = { ...connection?.env }
  if (verifyTests) env.CI = '1'
  const args = ['acp']
  if (name === 'dsh') {
    env.DSH_PERMISSION_MODE = mode === 'write' ? 'workspace-write' : 'read-only'
  } else {
    args.push('--sandbox')
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  }
  return spawnAgent(launcher, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

export async function confirmAcpModel(request, sessionId, session, model) {
  if(!model)return
  const option=session?.configOptions?.find(entry=>entry.category==='model'||entry.id==='model')
  const fail=()=>new ConnectionError('model','当前 Agent 未确认指定模型，请核对支持的模型 ID。未发送任务。')
  if(!option) {
    if(session?.models?.currentModelId===model)return
    throw fail()
  }
  if(option.currentValue===model)return
  const available=option.options?.flatMap(entry=>entry.options??[entry])||[]
  if(!available.some(entry=>entry.value===model))throw fail()
  const answer=await request('session/set_config_option',{sessionId,configId:option.id,value:model})
  if(!answer?.configOptions?.some(entry=>entry.id===option.id&&entry.currentValue===model))throw fail()
}

async function configureMode(name, request, sessionId, session, readOnly) {
  if (name !== 'antigravity') return
  const choices = readOnly ? ['plan', 'read-only', 'readonly'] : ['default', 'code']
  const option = session?.configOptions?.find(item => item.category === 'mode' || item.id === 'mode')
  if (option) {
    const available = option.options?.flatMap(entry => entry.options ?? [entry]) || []
    const value = choices.find(choice => available.some(item => item.value === choice))
    if (value) {
      if (option.currentValue !== value) await request('session/set_config_option', { sessionId, configId: option.id, value })
      return
    }
  }
  const modes = session?.modes
  const modeId = choices.find(choice => modes?.availableModes?.some(item => item.id === choice))
  if (modeId) {
    if (modes.currentModeId !== modeId) await request('session/set_mode', { sessionId, modeId })
    return
  }
  if (readOnly) throw new Error('当前 Antigravity ACP 未声明只读会话模式。请升级 CLI，或明确选择「允许修改」。')
}

function testCall(name, call, cwd) {
  const input = call.rawInput
  if (!input || typeof call.toolCallId !== 'string' || !call.toolCallId) return
  const inProject = path => path === undefined || (typeof path === 'string' && relative(cwd, resolve(cwd, path)) === '')
  if (name === 'antigravity' && call.name === 'run_command' && call.kind === 'execute'
    && Object.keys(input).every(key => ['CommandLine', 'Cwd', 'WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'toolSummary', 'IsDaemon'].includes(key))
    && (input.NotificationTimeoutSeconds === undefined ||
      Number.isSafeInteger(input.NotificationTimeoutSeconds) && input.NotificationTimeoutSeconds >= 0)
    && (input.IsDaemon === undefined || input.IsDaemon === false)
    && inProject(input.Cwd)) return { command: input.CommandLine }
  if (name === 'dsh' && ['pwsh', 'bash'].includes(call.title) && inProject(input.workdir)
    && Object.keys(input).every(key => ['command', 'workdir', 'description', 'timeoutMs', 'run_in_background', 'sandbox_permissions', 'justification'].includes(key))
    && !input.run_in_background) {
    return { command: input.command, requestedMode: input.sandbox_permissions, workdir: input.workdir }
  }
}

function dshAction(call, cwd) {
  const tool = call.name || call.title || call.kind
  const input = call.rawInput
  if (!tool) return
  const scope = input?.sandbox_permissions && `\n权限：${input.sandbox_permissions}`
  if (typeof input?.command === 'string' && input.command.trim()) {
    return `DeepSeek Harness · 执行命令（${tool}）\n工作目录：${input.workdir || cwd}${scope || ''}\n${input.command}`
  }
  const files = [input?.file_path, input?.path,
    ...(Array.isArray(call.locations) ? call.locations.map(location => location?.path) : []),
    ...(typeof input?.patch === 'string' ? [...input.patch.matchAll(/^\*\*\* (?:Update File|Add File|Delete File|Move to): (.+)$/gm)].map(match => match[1]) : []),
  ].filter(file => typeof file === 'string' && file.trim())
  if (files.length) return `DeepSeek Harness · ${tool}\n${[...new Set(files)].join('\n')}`
  if (input && typeof input === 'object' && Object.keys(input).length) {
    return `DeepSeek Harness · ${tool}\n${JSON.stringify(input, null, 2)}`
  }
}

function suitePrompt(plan, name, cwd, readOnly) {
  return [
    `${readOnly ? 'Independently run' : 'After the final requested edit, run'} the project's full test suite with your terminal tool. Set its working directory to ${JSON.stringify(cwd)}. Use this exact command, with no extra flags, prefix, suffix, or background mode:\n${plan.command}`,
    name === 'antigravity' && 'Run the test command in its own tool call before any other tools. If the terminal reports a background task, wait until it finishes before ending your turn. Use read tools for any review that follows.',
    plan.fallback && `If the first command fails specifically because the sandbox prevents starting the runner or a test worker, run this exact compatibility command in the same directory:\n${plan.fallback}\nA failed assertion is a real test failure; report it without retrying with a different command.`,
    name === 'dsh' && plan.framework === 'jest' && 'If a read-only sandbox denial explicitly blocks writing the Jest cache before the suite starts, retry that exact command once with sandbox_permissions "workspace-write", the explicit same workdir and a justification in the user’s language. The user can approve that one test command.',
    `Wait for the terminal result before replying. Report your own command, exit code and counts. ${readOnly ? 'Leave source and configuration files untouched. ' : ''}Mark the step blocked if the full suite does not complete successfully.`,
  ].filter(Boolean).join('\n\n')
}

export async function runAcp(name, options) {
  const testTool = name === 'dsh' && options.mode === 'write' && options.verifyTests
    ? await createAgentTestTool(options, acpAgents[name].label) : undefined
  try {
    return await runAcpSession(name, options, testTool)
  } catch (error) {
    if (name !== 'antigravity' || !options.retryUnverifiedTest ||
      !(error instanceof MissingProjectTestEvidence) || options.signal.aborted) throw error
    options.progress('Antigravity 未回传测试退出状态，重新执行一次完整测试…')
    return await runAcpSession(name, { ...options, session: undefined,
      prompt: options.prompt + '\n\nThe earlier verification session did not return a final tool result. Run the full test command yourself now and wait for its exit status.' })
  } finally {
    testTool?.close()
  }
}

async function runAcpSession(name, options, testTool) {
  const label = acpAgents[name].label
  const readOnly = options.mode !== 'write'
  const plan = (readOnly || name === 'dsh') && options.verifyTests ? projectTests(options.cwd, name) : null
  const launcher = options.connection?.launcher || agentLauncher(name)
  const jestLauncher = !testTool && name === 'dsh' && plan?.framework === 'jest'
    ? (launcher.kind === 'dsh-desktop' ? launcher : defaultDshDesktop()) : null
  const useJestTool = Boolean(jestLauncher)
  const child = launchAcp(name, launcher, { ...options, verifyTests: Boolean(plan) })
  options.onChild?.(child)
  const prompt = testTool
    ? `${options.prompt}\n\nMake only the requested changes in the selected workspace. After the last edit, use the run_full_test_suite tool from the workbench_tests MCP server, with no arguments. This executes the actual full project suite. Use its command, exit status and counts as your verification evidence. Use the MCP tool for the suite and do not request elevated terminal permissions. Only mark a test-required todo complete after this tool reports passing tests.`
    : useJestTool
    ? `${options.prompt}\n\n${readOnly ? 'Independently run' : 'After the final requested edit, run'} the full Jest suite using the run_jest_suite tool from workbench_jest, with no arguments. It runs ${plan.command} in the selected project and gives Jest a private temporary directory. For this suite use that tool in place of the terminal. Wait for its real result, report the command, exit code and counts, and mark the step blocked if testing fails.`
    : plan ? `${options.prompt}\n\n${suitePrompt(plan, name, options.cwd, readOnly)}`
    : name === 'dsh' && process.platform === 'win32' && readOnly
    ? `${options.prompt}\n\nWindows DSH test compatibility: When asked to run a suite using Node's built-in test runner, run the full existing suite with node --test --test-isolation=none (use --experimental-test-isolation=none only on a Node version that supports the older flag). The restricted Windows sandbox may reject the default test-file child process with spawn EPERM; running the test files in the same process keeps the DSH sandbox in effect. Preserve the suite's file selection and other flags. If the suite explicitly requires per-file process isolation, run it as specified and report any sandbox failure. Report the actual command, exit status, and test counts, without changing the project or substituting a manual check for the suite.`
    : options.prompt
  const pending = new Map()
  let serial = 0
  let stderr = ''
  let output = ''
  let sessionId
  let running = false
  let shutdown
  const dshCalls = new Map()
  const suiteCalls = new Map()
  const suiteResults = new Map()
  const pendingTestCalls = new Set()
  let finishWaitingForTests
  const cacheRetry = new Set()
  const jestCalls = new Set()
  let jestProof
  const planned = command => Boolean(plan && (command === plan.command
    || (plan.fallback && command === plan.fallback && suiteResults.get(plan.command)?.processBlocked)))
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error }))
    child.once('close', code => resolve({ code }))
  })
  const lost = closed.then(({ error, code }) => {
    throw new Error(error?.code === 'ENOENT' ? `找不到 ${label} 的命令行程序。`
      : error?.message || stderr.trim() || `${label} 已退出（${code}）。`)
  })
  lost.catch(() => {})
  child.stdin.on('error', () => {})
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1600) })

  function send(data) {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
    }
  }
  async function request(method, params, timeout = 45000) {
    const id = ++serial
    let timer
    try {
      return await Promise.race([lost, new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        timer = setTimeout(() => reject(new Error(`${label} ${method} 请求超时。`)), timeout)
        send({ id, method, params })
      })])
    } finally {
      clearTimeout(timer)
      pending.delete(id)
    }
  }

  function dshToolCall(update) {
    const key = update.toolCallId
    if (name !== 'dsh' || typeof key !== 'string' || !key) return update
    const previous = dshCalls.get(key)
    const call = { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)) }
    const { title, kind, name: tool, rawInput, locations } = call
    if (['completed', 'failed'].includes(update.status)) dshCalls.delete(key)
    else {
      if (!previous && dshCalls.size >= 128) dshCalls.delete(dshCalls.keys().next().value)
      dshCalls.set(key, { title, kind, name: tool, rawInput, locations })
    }
    return call
  }

  function update(params) {
    if (!running || params?.sessionId !== sessionId) return
    const entry = params.update
    if (!entry) return
    if (entry.sessionUpdate === 'agent_message_chunk' && entry.content?.type === 'text') {
      output = (output + entry.content.text).slice(-64000)
      options.delta(entry.content.text)
    } else if (['tool_call', 'tool_call_update'].includes(entry.sessionUpdate)) {
      const tool = dshToolCall(entry)
      if (entry.title) options.progress(entry.title)
      if (plan && (entry.sessionUpdate === 'tool_call' || name === 'dsh' && entry.rawInput)) {
        if (useJestTool && isJestTool(tool.title)) jestCalls.add(entry.toolCallId)
        const call = testCall(name, tool, options.cwd)
        if (call && planned(call.command) && !suiteCalls.has(entry.toolCallId)) suiteCalls.set(entry.toolCallId, call)
      }
      if (plan && entry.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(entry.status)) {
        if (jestCalls.has(entry.toolCallId)) {
          const raw = entry.content?.map(item => item.type === 'content' && item.content?.type === 'text' ? item.content.text : '').join('\n')
          if (typeof raw === 'string') jestProof = jestToolResult(raw)
          return
        }
        const call = suiteCalls.get(entry.toolCallId)
        if (!call || (call.requestedMode !== undefined && call.requestedMode !== 'read-only' && !call.approved)) return
        const raw = name === 'dsh'
          ? entry.content?.map(item => item.type === 'content' && item.content?.type === 'text' ? item.content.text : '').join('\n')
          : entry.rawOutput?.output
        if (typeof raw === 'string') {
          const result = testResult(raw, name, entry.status, entry.rawOutput?.exit_code)
          if (result.exit !== undefined || !suiteResults.has(call.command)) suiteResults.set(call.command, result)
          if (result.exit !== undefined) pendingTestCalls.delete(entry.toolCallId)
        }
        if (entry.status === 'failed') pendingTestCalls.delete(entry.toolCallId)
        if (!pendingTestCalls.size) finishWaitingForTests?.()
      }
    } else if (entry.sessionUpdate === 'plan') {
      const current = entry.entries?.find(item => item.status === 'in_progress')
      if (current?.content) options.progress(current.content)
    }
  }

  async function permission(id, params) {
    const choices = Array.isArray(params.options) ? params.options : []
    const allow = choices.find(option => option.kind === 'allow_once')
    const deny = choices.find(option => option.kind === 'reject_once')
    let accepted = false
    if (allow && !options.signal.aborted && params.sessionId === sessionId) {
      const call = dshToolCall(params.toolCall || {})
      if (readOnly) {
        accepted = ['read', 'search'].includes(call.kind)
        const native = name === 'antigravity' && plan && testCall(name, call, options.cwd)
        if (native && planned(native.command)) {
          suiteCalls.set(call.toolCallId, native)
          pendingTestCalls.add(call.toolCallId)
          accepted = true
        }
        const retry = !useJestTool && name === 'dsh' && plan?.framework === 'jest' && suiteCalls.get(call.toolCallId)
        if (retry?.requestedMode === 'workspace-write' && typeof retry.workdir === 'string'
          && suiteResults.get(retry.command)?.cacheBlocked && !cacheRetry.has(retry.command)) {
          cacheRetry.add(retry.command)
          accepted = await options.approve(`DeepSeek Harness 的只读沙箱拦住了 Jest 缓存写入。允许以下测试命令一次性使用工作区写入权限？\n${retry.command}`, 'test-cache')
          retry.approved = accepted
        }
      } else if (name === 'dsh') {
        const action = dshAction(call, options.cwd)
        if (action) {
          accepted = await options.approve(action, 'dsh-tool')
          // Approval is for the displayed tool input, even if the agent updates it while waiting.
          const current = dshCalls.get(call.toolCallId)
          accepted = accepted && current && dshAction(current, options.cwd) === action &&
            JSON.stringify(current.rawInput) === JSON.stringify(call.rawInput)
          if (suiteCalls.has(call.toolCallId)) suiteCalls.get(call.toolCallId).approved = accepted
        } else {
          options.progress('DeepSeek Harness 未提供具体操作，授权请求已拒绝。')
        }
      } else {
        const input = call.rawInput == null ? '' : JSON.stringify(call.rawInput)
        if (input && input!=='{}' || call.title && !/请求执行工具|^tool$/i.test(call.title))
          accepted = await options.approve([call.title,input].filter(Boolean).join('\n'),'tool')
        else options.progress(label+' 未提供具体操作，授权请求已拒绝。')
      }
    }
    const selected = accepted && !options.signal.aborted ? allow : deny
    send({ id, result: { outcome: selected
      ? { outcome: 'selected', optionId: selected.optionId }
      : { outcome: 'cancelled' } } })
  }

  createInterface({ input: child.stdout }).on('line', line => {
    let event
    try { event = JSON.parse(line) } catch { return }
    if (!event || typeof event !== 'object') return
    if (event.method && event.id !== undefined) {
      if (event.method === 'session/request_permission') {
        void permission(event.id, event.params || {})
      } else {
        send({ id: event.id, error: { code: -32601, message: 'ACP client method is not supported' } })
      }
    } else if (event.method === 'session/update') {
      update(event.params)
    } else if (pending.has(event.id)) {
      const { resolve, reject } = pending.get(event.id)
      if (event.error) reject(new Error(event.error.message || `${label} ACP 请求失败`))
      else resolve(event.result)
    }
  })

  const abort = () => {
    if (running) {
      send({ method: 'session/cancel', params: { sessionId } })
      shutdown = setTimeout(() => child.kill(), 4000)
    } else child.kill()
  }
  options.signal.addEventListener('abort', abort, { once: true })
  if (options.signal.aborted) abort()
  try {
    const init = await request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'local-agent-workbench', version: '0.1.0' },
    })
    if (init.protocolVersion !== 1) throw new Error(`${label} 返回了不支持的 ACP 版本。`)
    const capabilities = init.agentCapabilities || {}
    if (testTool && !capabilities.mcpCapabilities?.http) throw Error('当前 DeepSeek Harness ACP 不支持工作台完整测试工具需要的 HTTP MCP。')
    const mcpServers = testTool ? [testTool.acpServer] : useJestTool ? [jestToolServer(options.cwd, jestLauncher.file)] : []
    const params = { cwd: options.cwd, mcpServers }
    const method = options.session && (capabilities.sessionCapabilities?.resume ? 'session/resume'
      : capabilities.loadSession ? 'session/load' : '')
    const session = method
      ? await request(method, { ...params, sessionId: options.session })
      : await request('session/new', params)
    sessionId = method ? options.session : session?.sessionId
    if (!sessionId) throw new Error(`${label} 未返回会话 ID。`)
    await configureMode(name, request, sessionId, session, readOnly)
    await confirmAcpModel(request,sessionId,session,options.connection?.pinnedModel)
    options.saveSession(sessionId,method==='session/load'?'load':method?'resume':options.session?'restart':'new')
    if (options.signal.aborted) return { cancelled: true }
    options.progress(`${label} 会话已连接`)
    running = true
    const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, 1800000)
    if (options.signal.aborted || result?.stopReason === 'cancelled') return { cancelled: true }
    if (result?.stopReason !== 'end_turn') throw new Error(`${label} 未正常完成（${result?.stopReason || '无结束状态'}）。`)
    if (pendingTestCalls.size) {
      // Antigravity can end the prompt while the approved terminal process is still running.
      let timer
      try {
        await Promise.race([lost, new Promise(resolve => {
          finishWaitingForTests = resolve
          timer = setTimeout(resolve, 60000)
          options.signal.addEventListener('abort', resolve, { once: true })
        })])
      } finally {
        clearTimeout(timer)
        options.signal.removeEventListener('abort', finishWaitingForTests)
        finishWaitingForTests = undefined
      }
      if (options.signal.aborted) return { cancelled: true }
    }
    if (!plan) return { output }
    if (testTool) {
      const result = testTool.evidence(false)
      if (result.testsVerified) return { output, ...result }
    }
    const plannedCommand = plan.fallback && suiteResults.has(plan.fallback) ? plan.fallback : plan.command
    const command = useJestTool ? jestProof?.command ?? plannedCommand : plannedCommand
    const proof = useJestTool ? jestProof?.result : suiteResults.get(command)
    const evidence = testEvidence(label, command, proof, plan.framework)
    return { output, testEvidence: evidence, testsVerified: Boolean(proof.counts),
      testExecution: { command, exitCode: Number(proof.exit), log: proof.log } }
  } finally {
    options.signal.removeEventListener('abort', abort)
    clearTimeout(shutdown)
    if (!child.stdin.destroyed) child.stdin.end()
    const kill = setTimeout(() => child.kill(), 1800)
    await closed
    clearTimeout(kill)
  }
}
