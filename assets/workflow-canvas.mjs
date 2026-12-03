const names = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH', antigravity: 'Antigravity', grokbot: 'Grok Bot' }
const testers = new Set(['dsh', 'antigravity'])
const runStatuses = { running: '运行中', done: '已完成', failed: '失败', interrupted: '已中断',
  paused: '已暂停', waiting: '等你确认', confirmed: '已确认', rejected: '未通过' }
const $ = id => document.getElementById(id)
const page = $('workflow-page')
const canvas = $('workflow-canvas')
const visible = () => !page.hidden && !canvas.hidden
const viewport = $('canvas-viewport')
const stage = $('canvas-stage')
const plane = $('canvas-plane')
const cards = $('canvas-nodes')
const lines = $('canvas-edges')
const inspector = $('canvas-inspector')
const svg = 'http://www.w3.org/2000/svg'

function elem(tag, text, css) {
  const item = document.createElement(tag)
  if (text) item.textContent = text
  if (css) item.className = css
  return item
}

function button(text, activate, css) {
  const item = elem('button', text, css)
  item.type = 'button'
  item.onclick = activate
  return item
}

function agentPosition(index) {
  return { x: 183 + (index % 3) * 230, y: 65 + Math.floor(index / 3) * 148 }
}

function defaultGraph(template) {
  if (template.canvas) return structuredClone(template.canvas)
  const steps = template.steps ?? [{ agent: 'codex', mode: 'write', task: '' }, { agent: 'claude', mode: 'review', task: '' }]
  const nodes = steps.map((step, index) => {
    const route = template.routes?.[index] ?? step.route
    const pass = route ? route.pass : index + 1 < steps.length ? index + 1 : null
    return {
      id: 'step-' + index, agent: step.agent, task: step.task, mode: route?.mode || step.mode,
      ...agentPosition(index),
      pass: pass === null ? 'end' : 'step-' + pass,
      fail: route?.fail == null ? null : 'step-' + route.fail,
    }
  })
  if (template.parallel) {
    Object.assign(nodes[0], { x: 175, y: 144, pass: null })
    Object.assign(nodes[1], { x: 421, y: 64, pass: 'end' })
    Object.assign(nodes[2], { x: 421, y: 224, pass: 'end' })
    return { entry: nodes[0].id, start: { x: 18, y: 144 }, end: { x: 667, y: 144 },
      nodes, parallel: [nodes[1].id, nodes[2].id] }
  }
  return { entry: nodes[0].id, start: { x: 25, y: 65 }, end: { x: nodes.length === 2 ? 651 : 881, y: 65 }, nodes }
}

let session
let graph
let selected
let connecting
let scale = 1
let dirty
let saving
let editorLayout
let runView

function points() {
  return [['start', graph.start], ...graph.nodes.map(node => [node.id, node]), ['end', graph.end]]
}
function point(id) {
  if (id === 'start' || id === 'end') return graph[id]
  return graph.nodes.find(node => node.id === id)
}

function freeAgentPosition(index) {
  const preferred = agentPosition(index)
  const boxes = Array.from(cards.children, card => ({
    x: card.offsetLeft, y: card.offsetTop, width: card.offsetWidth, height: card.offsetHeight,
    special: card.dataset.special === 'true',
  }))
  const agents = boxes.filter(box => !box.special)
  const width = agents[0]?.width || 188
  const height = Math.max(110, ...agents.map(box => box.height))
  const gap = 16
  const columns = Array.from({ length: 10 }, (_, column) => 183 + column * 230)
  columns.splice(columns.indexOf(preferred.x), 1)
  columns.unshift(preferred.x)
  for (const x of columns) {
    for (let y = x === preferred.x ? preferred.y : 65; y <= 1460; y += 148) {
      const overlaps = boxes.some(box => x < box.x + box.width + gap && x + width + gap > box.x &&
        y < box.y + box.height + gap && y + height + gap > box.y)
      if (!overlaps) return { x, y }
    }
  }
}

function change() {
  dirty = true
  $('canvas-error').textContent = ''
  $('canvas-result').textContent = ''
}
function setScale(value) {
  scale = Math.max(.6, Math.min(1.5, value))
  $('canvas-zoom').textContent = Math.round(scale * 100) + '%'
  if (graph) drawLines()
}
function drawLines() {
  const positions = points()
  const width = Math.max(818, viewport.clientWidth / scale, ...positions.map(([, node]) => node.x + 232))
  const height = Math.max(420, viewport.clientHeight / scale, ...positions.map(([, node]) => node.y + 122))
  plane.style.width = width + 'px'
  plane.style.height = height + 'px'
  plane.style.transform = 'scale(' + scale + ')'
  stage.style.width = width * scale + 'px'
  stage.style.height = height * scale + 'px'
  const edges = [['start', graph.entry, false], ...graph.nodes.flatMap(node =>
    [[node.id, node.pass, false], [node.id, node.fail, true]]),
    ...(graph.parallel || []).map(id => [graph.entry, id, false])]
  lines.replaceChildren(...edges.filter(([, target]) => point(target)).map(([source, target, failure]) => {
    const from = point(source)
    const to = point(target)
    const x = from.x + (source === 'start' ? 136 : 188)
    const y = from.y + (failure ? 64 : 46)
    const tx = to.x
    const ty = to.y + 34
    const bend = Math.max(44, Math.abs(tx - x) / 2)
    const line = document.createElementNS(svg, 'path')
    line.setAttribute('d', `M ${x} ${y} C ${x + bend} ${y}, ${tx - bend} ${ty}, ${tx} ${ty}`)
    if (failure) line.setAttribute('class', 'failure')
    return line
  }))
}

function connect(target) {
  if (!connecting || target === connecting.source || (target === 'end' && connecting.field !== 'pass')) return
  if (connecting.source === 'start') graph.entry = target
  else point(connecting.source)[connecting.field] = target
  connecting = null
  change()
  draw()
}

function output(source, field, label) {
  if (graph.parallel) {
    const port = button(source === graph.entry ? '并行审查' : label, null, 'linked')
    port.disabled = true
    return port
  }
  const current = source === 'start' ? graph.entry : point(source)[field]
  const active = connecting?.source === source && connecting.field === field
  const port = button(label, () => {
    if (port.dataset.dragged) { delete port.dataset.dragged; return }
    connecting = active ? null : { source, field }
    selected = source
    draw()
  }, [current && 'linked', active && 'pending', field === 'fail' && 'failure'].filter(Boolean).join(' '))
  port.onpointerdown = event => {
    if (event.button !== 0) return
    delete port.dataset.dragged
    const initialX = event.clientX
    const initialY = event.clientY
    const preview = document.createElementNS(svg, 'path')
    if (field === 'fail') preview.setAttribute('class', 'failure')
    port.setPointerCapture(event.pointerId)
    port.onpointermove = next => {
      if (!port.dataset.dragged && Math.hypot(next.clientX - initialX, next.clientY - initialY) < 5) return
      port.dataset.dragged = 'true'
      const bounds = plane.getBoundingClientRect()
      const from = point(source)
      const x = from.x + (source === 'start' ? 136 : 188)
      const y = from.y + (field === 'fail' ? 64 : 46)
      const tx = (next.clientX - bounds.left) / scale
      const ty = (next.clientY - bounds.top) / scale
      const bend = Math.max(44, Math.abs(x - tx) / 2)
      preview.setAttribute('d', `M ${x} ${y} C ${x + bend} ${y}, ${tx - bend} ${ty}, ${tx} ${ty}`)
      if (!preview.isConnected) lines.append(preview)
    }
    port.onpointerup = next => {
      if (!port.dataset.dragged) return
      const target = document.elementFromPoint(next.clientX, next.clientY)?.closest('.canvas-card')?.dataset.node
      if (!target || target === 'start' || target === source || (target === 'end' && field !== 'pass')) return
      connecting = { source, field }
      selected = source
      connect(target)
    }
    port.onlostpointercapture = () => { port.onpointermove = port.onpointerup = null; preview.remove() }
  }
  return port
}

function moveCard(header, card, id, node) {
  function place(x, y) {
    node.x = Math.max(0, Math.min(2400, Math.round(x)))
    node.y = Math.max(0, Math.min(1460, Math.round(y)))
    card.style.left = node.x + 'px'
    card.style.top = node.y + 'px'
    change()
    drawLines()
  }
  header.onpointerdown = event => {
    if (event.button !== 0) return
    const left = node.x
    const top = node.y
    const { clientX, clientY, pointerId } = event
    header.setPointerCapture(pointerId)
    header.onpointermove = next => {
      if (Math.abs(next.clientX - clientX) + Math.abs(next.clientY - clientY) < 5 && !header.dataset.dragged) return
      header.dataset.dragged = 'true'
      place(left + (next.clientX - clientX) / scale, top + (next.clientY - clientY) / scale)
    }
    header.onlostpointercapture = () => { header.onpointermove = null }
  }
  header.onclick = () => {
    if (header.dataset.dragged) { delete header.dataset.dragged; return }
    selected = id
    draw()
  }
  header.onkeydown = event => {
    const moves = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }
    const move = moves[event.key]
    if (move) {
      event.preventDefault()
      place(node.x + move[0], node.y + move[1])
    }
  }
}

function drawCards() {
  cards.replaceChildren(...points().map(([id, node]) => {
    const card = elem('section', '', 'canvas-card')
    card.style.left = node.x + 'px'
    card.style.top = node.y + 'px'
    card.dataset.selected = String(selected === id)
    card.dataset.special = String(!node.agent)
    card.dataset.node = id
    const title = button(id === 'start' ? '开始' : id === 'end' ? $('canvas-human').checked ? '人工确认' : '结束' : names[node.agent], null, 'canvas-node-title')
    if (runView) {
      if (id === 'end') title.textContent = runView.data.human ? '人工确认' : '结束'
      title.onclick = () => selectRunNode(id)
      title.setAttribute('aria-pressed', String(selected === id))
      const [status, css] = runNodeStatus(id)
      card.append(title, elem('p', status, css))
      return card
    }
    moveCard(title, card, id, node)
    card.append(title)
    if (id !== 'start') {
      const input = button(' ', () => connect(id), 'canvas-input')
      input.setAttribute('aria-label', '连接到 ' + title.textContent)
      input.disabled = !connecting || connecting.source === id || (id === 'end' && (connecting.source === 'start' || connecting.field === 'fail'))
      if (!input.disabled) input.classList.add('available')
      card.append(input)
    }
    const ports = elem('div', '', 'canvas-ports')
    if (id === 'start') ports.append(output(id, 'entry', '下一步'))
    else if (id !== 'end') {
      card.append(elem('p', node.task || '填写节点任务'))
      ports.append(output(id, 'pass', '完成'))
      if (testers.has(node.agent) && !graph.parallel) ports.append(output(id, 'fail', '测试失败'))
    }
    card.append(ports)
    return card
  }))
}

function label(text, input) {
  const item = elem('label', text)
  item.append(input)
  return item
}

function toggleParallel(enabled) {
  if (enabled) {
    const writer = point(graph.entry)
    const [dsh, agy] = ['dsh', 'antigravity'].map(agent => graph.nodes.find(node => node.agent === agent))
    if (graph.nodes.length !== 3 || writer?.agent !== 'codex' || writer.mode !== 'write' ||
        dsh?.mode !== 'review' || agy?.mode !== 'review' || graph.nodes.some(node => node.fail !== null)) {
      $('canvas-error').textContent = '启用并行审查前，请准备一个允许修改的 Codex 节点、两个只读的 DSH 和 Antigravity 节点，并断开测试失败连线。'
      return false
    }
    writer.pass = null
    dsh.pass = agy.pass = 'end'
    graph.parallel = [dsh.id, agy.id]
    $('canvas-isolated').checked = $('canvas-human').checked = true
  } else {
    const [first, second] = graph.parallel
    point(graph.entry).pass = first
    point(first).pass = second
    delete graph.parallel
  }
  connecting = null
  change()
  draw()
  return true
}

function renderNodeHandoff(detail, node) {
  const from = ['项目约束']
  if (graph.entry === node.id) {
    from.push($('canvas-isolated').checked ? '独立 Git 工作区' : '当前项目')
  } else if (graph.parallel?.includes(node.id)) {
    from.push(names[point(graph.entry).agent] + ' 的改动、两路共用的 Git 快照')
  } else {
    for (const source of graph.nodes) {
      if (source.pass === node.id) from.push(names[source.agent] + (source.mode === 'write' ? ' 的改动和交接摘要' : ' 的任务结果和交接摘要'))
      if (source.fail === node.id) from.push(names[source.agent] + ' 的失败用例和日志')
    }
    if (from.length === 1) from.push('待连接上一棒')
  }
  const output = node.mode === 'write' ? '改动文件、交接摘要'
    : testers.has(node.agent) ? '任务结果、测试命令和日志（执行测试时）' : '任务结论、交接摘要'
  detail.replaceChildren(elem('dt', '接收'), elem('dd', from.join(' · ')), elem('dt', '交出'), elem('dd', output))
}

function drawInspector() {
  inspector.replaceChildren()
  if (runView) { drawRunInspector(); return }
  if (connecting) {
    inspector.append(elem('h3', '连接节点'), elem('p', '点击目标节点左侧圆点。', 'muted'),
      button('取消连线', () => { connecting = null; draw() }))
    return
  }
  const node = point(selected)
  if (selected === 'end') {
    const confirmation = elem('input')
    const isolation = elem('input')
    isolation.type = 'checkbox'
    isolation.id = 'canvas-isolation-option'
    isolation.checked = $('canvas-isolated').checked
    isolation.disabled = Boolean(graph.parallel)
    isolation.onchange = () => {
      $('canvas-isolated').checked = isolation.checked
      if (isolation.checked) $('canvas-human').checked = true
      change()
      draw()
    }
    confirmation.type = 'checkbox'
    confirmation.checked = $('canvas-human').checked
    confirmation.disabled = isolation.checked
    confirmation.onchange = () => { $('canvas-human').checked = confirmation.checked; change(); drawCards() }
    inspector.append(elem('h3', '结束节点'), label('最后由我确认', confirmation), label('在独立 Git 工作区运行', isolation))
    if (isolation.checked) inspector.append(elem('small', '从当前 Git 提交创建独立目录，审阅并确认后应用改动。'))
    const parallel = elem('input')
    parallel.type = 'checkbox'
    parallel.id = 'canvas-parallel-review'
    parallel.checked = Boolean(graph.parallel)
    parallel.onchange = () => { if (!toggleParallel(parallel.checked)) parallel.checked = false }
    inspector.append(label('DSH 与 Antigravity 并行审查', parallel))
    if (graph.parallel) inspector.append(elem('small', '两边各自测试同一 Git 快照，全部通过后才进入人工确认。'))
    return
  }
  if (!node?.agent) {
    if (!connecting) inspector.append(elem('h3', '工作流节点'), elem('p', '拖动节点调整位置，点击节点设置任务。', 'muted'))
    return
  }
  const handoff = elem('dl', '', 'canvas-handoff')
  renderNodeHandoff(handoff, node)
  inspector.append(elem('h3', names[node.agent]), handoff)
  const agent = elem('select')
  for (const [key, name] of Object.entries(names)) {
    const option = elem('option', name)
    option.value = key
    agent.append(option)
  }
  agent.value = node.agent
  agent.disabled = Boolean(graph.parallel)
  agent.onchange = () => {
    node.agent = agent.value
    if (node.agent === 'grokbot') node.mode = 'review'
    if (!testers.has(node.agent)) node.fail = null
    connecting = null
    change()
    draw()
  }
  const task = elem('textarea')
  task.maxLength = 4000
  task.value = node.task
  if (node.id === graph.entry && node.mode === 'write') task.placeholder = '描述本次要修的问题和验收标准'
  task.oninput = () => { node.task = task.value; change(); drawCards() }
  const mode = elem('select')
  mode.append(new Option('只读审查', 'review'), new Option('允许修改', 'write'))
  mode.value = node.mode
  mode.disabled = Boolean(graph.parallel) || node.agent === 'grokbot'
  mode.onchange = () => {
    node.mode = mode.value
    renderNodeHandoff(handoff, node)
    change()
  }
  inspector.append(label('Agent', agent), label('任务', task), label('执行权限', mode))
  if (graph.parallel) return
  const actions = elem('div', '', 'actions')
  for (const [field, text] of [['pass', '完成'], ['fail', '测试失败']]) {
    if (node[field]) {
      actions.append(button('断开' + text + '连线', () => { node[field] = null; change(); draw() }))
    }
  }
  actions.append(button('删除节点', () => {
    graph.nodes = graph.nodes.filter(item => item.id !== node.id)
    if (graph.entry === node.id) graph.entry = null
    for (const item of graph.nodes) {
      if (item.pass === node.id) item.pass = null
      if (item.fail === node.id) item.fail = null
    }
    selected = connecting = null
    change()
    draw()
  }))
  inspector.append(actions)
}

function draw() {
  drawCards()
  drawLines()
  drawInspector()
  $('canvas-add').disabled = Boolean(runView || graph.parallel) || graph.nodes.length >= 8
}

const roundLabel = attempt => attempt === 0 ? '首轮' : '返工 ' + attempt

function pausedAt(stage) {
  const { resume } = runView.data
  return resume?.stage === stage && resume.attempt === runView.round.attempt ? resume : undefined
}

function runNodeStatus(id) {
  if (id === 'start') return [roundLabel(runView.round.attempt), '']
  if (id === 'end') {
    const status = runView.data.status
    if (runView.round !== runView.data.rounds.at(-1)) return ['未进入确认', '']
    if (runView.data.human && status === 'waiting') {
      return [runView.data.isolated ? '等你确认应用' : '等你确认', 'run-waiting']
    }
    if (runView.data.human && status === 'confirmed' && runView.data.isolated) return ['已确认并应用', 'run-done']
    return [runStatuses[status] || status, '']
  }
  const stage = graph.nodes.findIndex(node => node.id === id)
  const paused = pausedAt(stage)
  if (paused) return ['已暂停' + (paused.stopped ? ' · #' + paused.stopped : ''), 'run-waiting']
  const run = runView.round.runs.findLast(item => item.stage === stage)
  if (!run) return ['本轮未执行', '']
  const label = run.tests === 'passed' ? '完整测试通过' : run.tests === 'failed' ? '测试失败' : runStatuses[run.status]
  return [label + ' · #' + run.id, 'run-' + run.status]
}

function selectRunNode(id) {
  selected = id
  for (const card of cards.children) {
    const active = card.dataset.node === id
    card.dataset.selected = String(active)
    card.querySelector('button').setAttribute('aria-pressed', String(active))
  }
  drawInspector()
}

function drawRunInspector() {
  const node = point(selected)
  if (!node?.agent) {
    const [label, css] = runNodeStatus(selected)
    inspector.append(elem('h3', selected === 'start' ? '运行轮次' : runView.data.human ? '人工确认' : '结束'),
      elem('p', label, css))
    return
  }
  const stage = graph.nodes.findIndex(point => point.id === selected)
  const paused = pausedAt(stage)
  const records = runView.round.runs.filter(record => record.stage === stage)
  const detail = elem('div')
  function show(record) {
    detail.replaceChildren()
    if (!record) { detail.append(elem('p', '本轮未执行此节点。', 'muted')); return }
    detail.append(elem('p', '运行 #' + record.id + ' · ' + (record.mode === 'write' ? '允许修改' : '只读审查'), 'muted'))
    if (record.error && !(paused?.blocked && paused.stopped === record.id)) detail.append(elem('p', record.error, 'error'))
    if (record.status === 'failed' && !paused) {
      const actions = elem('div', null, 'actions')
      actions.append(button('查看 Agent 设置', () => session.onAgentSettings(record.agent), 'secondary'))
      detail.append(actions)
    }
    const body = elem('div', '', 'canvas-evidence')
    if (record.test) {
      const command = elem('code', record.test.command)
      command.id = 'canvas-node-command'
      const exit = elem('p', '退出码 ' + record.test.exitCode)
      exit.id = 'canvas-node-exit'
      const log = elem('pre', record.test.log || '本次命令没有返回文本输出。')
      log.id = 'canvas-node-log'
      log.tabIndex = 0
      log.dataset.source = record.test.source
      body.append(elem('strong', '测试命令'), command, exit, elem('strong',
        record.test.source === 'summary' ? '历史测试日志（已保存的执行摘要）' : '原始测试日志'), log)
    } else if (record.evidence) {
      body.append(elem('strong', '执行记录'), elem('pre', record.evidence))
    } else {
      body.append(elem('p', '本次没有测试执行记录。', 'muted'))
    }
    const task = elem('details')
    task.append(elem('summary', '查看本轮任务'), elem('pre', record.task))
    body.append(task)
    detail.append(body)
  }
  inspector.append(elem('h3', names[node.agent]))
  if (paused) {
    const { data } = runView
    inspector.append(session.relayPausePanel(data, () => loadRun(data.id, selected)))
  }
  if (records.length > 1) {
    const picker = elem('select')
    picker.append(...records.map(record => new Option('运行 #' + record.id + ' · ' + (runStatuses[record.status] || record.status), record.id)))
    picker.value = records.at(-1).id
    picker.onchange = () => show(records.find(record => record.id === Number(picker.value)))
    inspector.append(label('同轮运行记录', picker))
  }
  inspector.append(detail)
  show(records.at(-1))
}

function showRound(round) {
  runView.round = round
  for (const button of $('canvas-rounds').children) button.setAttribute('aria-pressed', String(Number(button.dataset.attempt) === round.attempt))
  const snapshot = $('canvas-run-snapshot')
  if (round.tree) {
    const hash = elem('code', round.tree.slice(0, 12))
    hash.title = hash.dataset.tree = round.tree
    snapshot.replaceChildren(document.createTextNode('Git 快照 · '), hash)
  } else {
    snapshot.textContent = round.snapshotMismatch ? '本轮记录的 Git 快照不一致' : '本轮暂无 Git 快照记录'
  }
  draw()
}

function setViewMode(running) {
  canvas.dataset.view = running ? 'run' : 'edit'
  $('canvas-open-review').hidden = true
  $('canvas-edit-controls').hidden = running
  $('canvas-run-controls').hidden = !running
  for (const id of ['canvas-result', 'canvas-save', 'canvas-run']) $(id).hidden = running
}

async function loadRun(id, selectedNode) {
  const view = runView = {}
  graph = undefined
  cards.replaceChildren()
  lines.replaceChildren()
  $('canvas-rounds').replaceChildren()
  $('canvas-run-snapshot').textContent = ''
  $('canvas-open-review').hidden = true
  $('canvas-error').textContent = ''
  inspector.replaceChildren(elem('p', id ? '正在读取运行记录…' : '当前项目暂无接力记录。', 'muted'))
  $('canvas-run-picker').value = id || ''
  if (!id) return
  try {
    const data = await session.api('relay/rounds?project=' + session.project + '&id=' + id)
    if (!visible() || runView !== view) return
    view.data = data
    $('canvas-open-review').hidden = !data.isolated || !['waiting', 'confirmed', 'rejected'].includes(data.status)
    if (!data.rounds.length) {
      inspector.replaceChildren(elem('p', '这次接力暂无节点运行记录。', 'muted'))
      return
    }
    graph = defaultGraph(data)
    selected = selectedNode ?? graph.nodes[data.resume?.stage]?.id ??
      (graph.nodes.find(node => node.agent === 'dsh') || graph.nodes[0]).id
    $('canvas-rounds').replaceChildren(...data.rounds.map(round => {
      const item = button(roundLabel(round.attempt), () => showRound(round), 'secondary')
      item.dataset.attempt = round.attempt
      return item
    }))
    showRound(data.rounds.find(round => round.attempt === data.resume?.attempt) ?? data.rounds.at(-1))
    const right = Math.max(...points().map(([id, p]) => p.x + ((id === 'start' || id === 'end') ? 136 : 188)))
    setScale(Math.min(1, viewport.clientWidth / (right + 12)))
    viewport.scrollTo(0, 0)
  } catch (error) {
    if (visible() && runView === view) {
      inspector.replaceChildren(elem('p', error.message, 'error'), button('重新读取', () => loadRun(id), 'secondary'))
    }
  }
}

export function showCanvasRuns(records, id) {
  if (!runView) {
    editorLayout = { graph, selected, connecting, scale, left: viewport.scrollLeft, top: viewport.scrollTop,
      error: $('canvas-error').textContent }
  }
  setViewMode(true)
  const relays = [...records].reverse()
  const picker = $('canvas-run-picker')
  picker.replaceChildren(...relays.map(relay => new Option('#' + relay.id + ' · ' + (relay.name || '接力'), relay.id)))
  picker.disabled = !relays.length
  if (!relays.length) picker.append(new Option('暂无接力', ''))
  const latest = relays.find(relay => relay.status === 'running') ||
    relays.find(relay => relay.status === 'waiting') || relays.find(relay => relay.status === 'paused') || relays[0]
  return loadRun(id ?? latest?.id)
}

export function restoreCanvasEditor() {
  if (!runView) return
  runView = undefined
  graph = editorLayout.graph
  selected = editorLayout.selected
  connecting = editorLayout.connecting
  setViewMode(false)
  $('canvas-error').textContent = editorLayout.error
  setScale(editorLayout.scale)
  draw()
  viewport.scrollTo(editorLayout.left, editorLayout.top)
  editorLayout = undefined
}

function load(template = {}) {
  session.id = template.id
  $('canvas-name').value = template.name || ''
  $('canvas-isolated').checked = Boolean(template.isolated)
  $('canvas-human').checked = Boolean(template.human || template.isolated)
  graph = defaultGraph(template)
  selected = template.focusTask ? graph.entry : null
  connecting = null
  dirty = false
  $('canvas-error').textContent = ''
  $('canvas-result').textContent = ''
  $('canvas-picker').value = session.id ?? ''
  viewport.scrollTo(0, 0)
  setScale(1)
  draw()
  if (template.focusTask) inspector.querySelector('textarea')?.focus({ preventScroll: true })
}

export function setCanvasTemplates(items) {
  session.items = items
  $('canvas-picker').replaceChildren(new Option('新建工作流', ''), ...items.map(item => new Option(item.name, item.id)))
  $('canvas-picker').value = session.id ?? ''
}

async function save(run) {
  if (saving || runView) return
  if (!$('canvas-name').value.trim()) { $('canvas-name').focus(); $('canvas-error').textContent = '请输入工作流名称。'; return }
  saving = true
  for (const id of ['canvas-save', 'canvas-run', 'canvas-mode-edit', 'canvas-mode-run']) $(id).disabled = true
  $('canvas-error').textContent = ''
  let launched = false
  try {
    const body = { project: session.project, action: 'save', id: session.id, name: $('canvas-name').value.trim(),
      canvas: graph, human: $('canvas-human').checked, isolated: $('canvas-isolated').checked }
    const items = await session.api('workflows', body)
    session.id = body.id ?? items[0].id
    dirty = false
    session.onSaved(items)
    $('canvas-result').textContent = '已保存'
    if (run) {
      await session.api('workflows', { project: session.project, action: 'run', id: session.id })
      launched = true
    }
  } catch (error) { $('canvas-error').textContent = error.message }
  finally {
    saving = false
    for (const id of ['canvas-save', 'canvas-run', 'canvas-mode-edit', 'canvas-mode-run']) $(id).disabled = false
  }
  if (launched) session.onRun()
}

export function canLeaveCanvas() {
  return !saving && (!dirty || window.confirm('放弃画布中未保存的更改？'))
}

$('canvas-name').oninput = change
$('canvas-run-picker').onchange = event => loadRun(Number(event.currentTarget.value))
$('canvas-open-review').onclick = () => { if (runView?.data) session.onReview(runView.data) }
$('canvas-picker').onchange = event => {
  if (!canLeaveCanvas()) { event.currentTarget.value = session.id ?? ''; return }
  load(session.items.find(item => item.id === Number(event.currentTarget.value)))
}
$('canvas-add').onclick = () => {
  if (graph.nodes.length >= 8) return
  const position = freeAgentPosition(graph.nodes.length)
  if (!position) {
    $('canvas-error').textContent = '画布没有可放置的空间，请移动现有节点后重试。'
    return
  }
  const node = {
    id: crypto.randomUUID(), agent: 'dsh', task: '', mode: 'review',
    ...position, pass: 'end', fail: null,
  }
  graph.nodes.push(node)
  selected = node.id
  connecting = null
  change()
  draw()
  cards.lastElementChild?.previousElementSibling?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  inspector.querySelector('textarea').focus()
}
$('canvas-save').onclick = () => save(false)
$('canvas-run').onclick = () => save(true)
$('canvas-zoom-in').onclick = () => setScale(scale + .1)
$('canvas-zoom-out').onclick = () => setScale(scale - .1)
$('canvas-zoom').onclick = () => { setScale(1); viewport.scrollTo(0, 0) }
viewport.onpointerdown = event => {
  if (event.button !== 0 || event.target.closest('.canvas-card')) return
  const x = event.clientX + viewport.scrollLeft
  const y = event.clientY + viewport.scrollTop
  viewport.setPointerCapture(event.pointerId)
  viewport.onpointermove = next => { viewport.scrollTo(x - next.clientX, y - next.clientY) }
  viewport.onlostpointercapture = () => { viewport.onpointermove = null }
}
new ResizeObserver(() => { if (visible() && graph) drawLines() }).observe(viewport)

export function connectCanvas(options, templates) {
  session = options
  runView = editorLayout = undefined
  setViewMode(false)
  load()
  setCanvasTemplates(templates)
}

export function editCanvasTemplate(template) {
  restoreCanvasEditor()
  load(template)
}
