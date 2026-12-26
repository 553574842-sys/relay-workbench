const names = { codex: 'Codex', claude: 'Claude Code', dsh: 'DSH', antigravity: 'Antigravity', grokbot: 'Grok Bot', localtest:'独立测试' }
const testNames={auto:'自动识别',node:'Node.js',jest:'Jest',vitest:'Vitest'}
const testers = new Set(['dsh', 'antigravity','localtest'])
const runStatuses = { running: '运行中', done: '已完成', failed: '失败', interrupted: '已中断',
  paused: '已暂停', waiting: '等你确认', confirmed: '已确认', rejected: '未通过', revised: '已交回返工' }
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
      ...(step.suite && {suite:step.suite}),
      ...(step.op && {op:step.op}), ...(step.bind && {bind:step.bind}),
      ...agentPosition(index),
      pass: pass === null ? 'end' : 'step-' + pass,
      fail: route?.fail == null ? step.op==='condition'?'end':null : 'step-' + route.fail,
    }
  })
  if (template.parallel) {
    Object.assign(nodes[0], { x: 175, y: 144, pass: null })
    Object.assign(nodes[1], { x: 421, y: 64, pass: 'end' })
    Object.assign(nodes[2], { x: 421, y: 224, pass: 'end' })
    return { entry: nodes[0].id, start: { x: 18, y: 144 }, end: { x: 667, y: 144 },
      nodes, parallel: [nodes[1].id, nodes[2].id] }
  }
  return { entry: nodes[0].id, start: { x: 25, y: 65 }, end: { x: nodes.length === 1 ? 413 : nodes.length === 2 ? 651 : 881, y: 65 }, nodes }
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
  const preferred = agentPosition(index%30)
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
  if (!connecting || target === connecting.source || (target === 'end' && connecting.field !== 'pass' && point(connecting.source)?.op!=='condition')) return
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
      if (!target || target === 'start' || target === source || (target === 'end' && field !== 'pass' && point(source)?.op!=='condition')) return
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
    cards.querySelector('[data-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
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
    const title = button(id === 'start' ? '开始' : id === 'end' ? $('canvas-human').checked ? '人工确认' : '结束' : operations[node.op] || names[node.agent], null, 'canvas-node-title')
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
      input.disabled = !connecting || connecting.source === id || (id === 'end' && (connecting.source === 'start' || connecting.field === 'fail' && point(connecting.source)?.op!=='condition'))
      if (!input.disabled) input.classList.add('available')
      card.append(input)
    }
    const ports = elem('div', '', 'canvas-ports')
    if (id === 'start') ports.append(output(id, 'entry', '下一步'))
    else if (id !== 'end') {
      card.append(elem('p', node.op ? node.bind || node.prompt || node.left || node.title || node.query || node.table || node.value || node.task : node.task || '填写节点任务'))
      ports.append(output(id, 'pass', node.op==='condition'?'是':'完成'))
      if(node.op==='condition') ports.append(output(id,'fail','否'))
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
  const output = node.agent==='localtest' ? '测试命令、退出码、用例与日志' : node.mode === 'write' ? '改动文件、交接摘要'
    : testers.has(node.agent) ? '任务结果、测试命令和日志（执行测试时）' : '任务结论、交接摘要'
  detail.replaceChildren(elem('dt', '接收'), elem('dd', from.join(' · ')), elem('dt', '交出'), elem('dd', output))
}

function testPanel(node,record) {
  const panel=elem('div',null,'canvas-evidence')
  const owner=session
  const source=record?.id
  const suite=record?.localTest?.suite || node.suite || 'auto'
  const status=elem('small','核对执行目录与测试入口…','muted')
  const input={project:owner.project,suite,source}
  const command=elem('code')
  const note=elem('pre')
  note.hidden=true
  const start=button(source?'复用输入并单独重跑':'只试跑这个节点',async()=>{
    start.disabled=true
    try {
      const {id,batch}=await owner.api('test-node',{...input,action:'run'})
      status.textContent='运行 #'+id+' · 正在测试，离开后可在运行记录查看。'
      while(panel.isConnected && session===owner) {
        const evidence=await owner.api('relay/rounds?project='+owner.project+'&id='+batch)
        if(evidence.status!=='running') {
          const result=evidence.rounds[0]?.runs[0]
          status.textContent='接力 #'+batch+' · 运行 #'+id+' · '+(runStatuses[evidence.status]||evidence.status)+
            (result?.test?' · 退出码 '+result.test.exitCode:'')
          note.textContent=[result?.error,result?.test?.log].filter(Boolean).join('\n')
          note.hidden=!note.textContent
          break
        }
        await new Promise(resolve=>setTimeout(resolve,750))
      }
    } catch(error) {status.textContent=error.message}
    finally {start.disabled=false}
  },'secondary')
  start.id='test-node-start'
  start.disabled=true
  panel.append(command,status,start,note)
  owner.api('test-node',{...input,action:'preview'}).then(preview=>{
    if(session!==owner || !panel.isConnected) return
    input.token=preview.token
    command.textContent=[preview.command,...preview.scripts].join('\n')
    command.style.whiteSpace='pre-wrap'
    status.style.overflowWrap='anywhere'
    status.textContent=(source?'复用 #'+source+' 的测试配置。':'')+'仅试跑当前项目文件，不执行上下游，测试脚本可能写入文件。\n'+preview.cwd
    start.disabled=false
  }).catch(error=>{status.textContent=error.message})
  return panel
}

const dataNames={http:'HTTP 取数',sqlite:'SQLite 查询',knowledge:'查询知识库',report:'生成报告',webhook:'投递报告',plugin:'调用插件'}
const operations={...dataNames,value:'设置变量',condition:'条件判断',repeat:'循环',batch:'批量处理',parallel:'并行汇总',child:'子工作流',approval:'人工审批',image:'Midjourney 图片导入'}
const newLogic=(op,options={})=>({
  agent:'flow',mode:'review',op,task:operations[op],fail:null,
  ...({
    http:{url:''},sqlite:{file:'',table:'',limit:20},knowledge:{query:''},
    report:{title:'项目报告',value:'{{last}}',query:''},webhook:{url:'',value:'{{last}}'},plugin:{url:'',value:'{{last}}'},
    value:{value:'{{last}}'},condition:{left:'{{last}}',operator:'notempty',right:'',fail:'end'},
    batch:{value:'{{last}}',expression:'{{item}}',concurrency:1},
    repeat:{value:'{{last}}',expression:'{{item}}',until:'',operator:'eq',right:'',count:3},
    image:{prompt:''},approval:{prompt:'请核对上一步结果'},parallel:{value:'{{last}}',children:[0,0]},child:{value:'{{last}}'},
  }[op]),...options,
})
function sampleFlow() {
  const nodes=[
    newLogic('value',{value:'{{input.names}}',bind:'名单'}),
    newLogic('batch',{value:'{{名单.output}}',expression:'已核对 {{item}}',bind:'清单'}),
    newLogic('condition',{left:'{{清单.output.length}}',operator:'gt',right:'0'}),
    newLogic('approval',{prompt:'确认以下结果？ {{清单.output}}'}),
  ].map((node,i)=>({...node,id:'n'+i,x:180+i*220,y:65,pass:i===3?'end':'n'+(i+1)}))
  return {name:'批量核对示例',canvas:{entry:'n0',start:{x:18,y:65},end:{x:1060,y:65},nodes,inputs:{names:['文件 A','文件 B']}}}
}
function flowInput() {
  inspector.append(elem('h3','开始节点'))
  const box=elem('textarea')
  box.id='flow-input'
  box.placeholder='{"name":"Relay"}'
  box.value=inputDraft
  box.oninput=()=>{inputDraft=box.value;change()}
  inspector.append(label('默认输入 · JSON 对象',box),elem('small','例如在下一节点使用 {{input.name}}。留空可取消输入。'))
}
function fieldPanel(node) {
  const {op}=node
  function field(key,title,type='text',choices) {
    const box=elem(choices?'select':type==='multi'?'textarea':'input')
    if(choices) for(const [value,display] of choices) box.add(new Option(display,value))
    else if(type!=='multi') box.type=type
    if(type==='number') {box.min=1;box.max=key==='count'?32:4}
    box.dataset.field=key
    box.value=node[key]??''
    box[choices?'onchange':'oninput']=()=>{
      node[key]=type==='number'?Number(box.value):box.value
      change()
      if(choices) drawInspector()
      drawCards()
    }
    inspector.append(label(title,box))
    return box
  }
  function compare() {
    field('operator','比较方式','text',[['eq','等于'],['ne','不等于'],['contains','包含'],['gt','大于'],['gte','大于等于'],['lt','小于'],['lte','小于等于'],['empty','为空'],['notempty','不为空']])
    if(!['empty','notempty'].includes(node.operator)) field('right','比较值')
  }
  const templates=session.items.filter(item=>item.id!==session.id).map(item=>[item.id,item.name])
  if(op) {
    inspector.append(elem('h3',operations[op]))
    if(dataNames[op]) {
      if(['http','plugin','webhook'].includes(op)) {
        field('url',op==='http'?'取数地址 · GET':'接收地址 · POST').placeholder='https://'
        field('token','可选 · 密钥环境变量名').placeholder='RELAY_FLOW_…'
        inspector.append(elem('small','仅 HTTPS 或本机 HTTP。地址固定，请勿把密钥写入地址。'))
        if(op!=='http') {
          field('value','发送内容 · JSON 或变量','multi')
          inspector.append(elem('small',op==='plugin'?'需批准后才发送。插件需返回 JSON 或 HTTP 204。':'先核对地址及内容，批准后才发送。输出为接收状态和投递编号。'))
        }
      }
      if(op==='sqlite') {
        field('file','项目内数据库').placeholder='data/demo.sqlite'
        field('table','表名')
        field('column','筛选列 · 可选')
        field('value','等于 · 支持变量')
        field('limit','最多行数 · 1 到 100','number').max=100
        inspector.append(elem('small','只读查询。筛选列留空时读取表的前几行。'))
      }
      if(op==='report') {
        field('title','报告标题')
        field('value','报告数据','multi')
        field('query','附加知识库引用 · 可选')
        inspector.append(elem('small','输出包含 report 正文和 sources 来源，可交给投递节点。'))
      }
      if(op==='knowledge') {
        field('query','检索词 · 支持变量')
        inspector.append(elem('small','从本项目「定时报告 → 项目知识库」查找，返回最多六条原文片段和资料编号。'))
      }
    } else if(op==='image') {
      field('prompt','图片提示词 · 支持变量','multi')
      inspector.append(elem('small','运行时会暂停，复制提示词到 Midjourney，手动导入原图后继续。后续节点可用 {{last.run}}、{{last.width}}、{{last.height}} 和 {{last.sha256}}，不会自动发送图片。'))
    } else if(op==='approval') {
      field('prompt','审批说明','multi')
      inspector.append(elem('small','运行到此处会等待你的决定。拒绝后终止流程。'))
    } else if(op==='condition') {
      field('left','判断值')
      compare()
      inspector.append(elem('small','请分别连接「是」和「否」两个出口。'))
    } else {
      field('value',({repeat:'初始值',batch:'输入数组',parallel:'各分支共用输入'})[op]||'输入值 · 文本、变量或 JSON','multi')
      if(['repeat','batch','child'].includes(op)) {
        field('child','子工作流','number',[[0,op==='child'?'选择本项目模板':'直接填写处理内容'],...templates])
        if(!node.child && op!=='child') field('expression','处理内容 · {{item}} 为当前项')
        if(op!=='child') inspector.append(elem('small','{{index}} 从 0 开始。输出按顺序组成数组。'))
        if(op==='batch') field('concurrency','并发数 · 1 到 4','number')
        if(op==='repeat') {
          field('count','最多循环次数 · 1 到 32','number')
          field('until','提前结束条件 · 留空只按次数执行').placeholder='{{result}}'
          compare()
          inspector.append(elem('small','每轮结果作为下轮输入，可用 {{result}} 判断本轮是否结束。'))
        }
      }
      if(op==='parallel') {
        node.children.forEach((child,i)=>{
          const box=elem('select')
          for(const [id,title] of [[0,'选择本项目模板'],...templates]) box.add(new Option(title,id))
          box.value=child
          box.onchange=()=>{node.children[i]=Number(box.value);change()}
          inspector.append(label('分支 '+(i+1),box))
        })
        const controls=elem('div','','actions')
        if(node.children.length<8)controls.append(button('添加分支',()=>{node.children.push(0);change();drawInspector()}))
        if(node.children.length>2)controls.append(button('移除末支',()=>{node.children.pop();change();drawInspector()}))
        inspector.append(controls,elem('small','最多同时运行 4 个只读分支，按选择顺序汇总。'))
      }
      if(op==='parallel'||node.child) inspector.append(elem('small','子流程用 {{input}} 取值。运行时固定所选模板，后续修改不影响本次运行。'))
    }
  }
  field('bind','保存结果为 · 可选').placeholder='例如 检查'
  inspector.append(elem('small','{{last}} 为上一步输出，{{检查.output}} 为指定结果。'+(testers.has(node.agent)?'测试还可用 {{检查.exitCode}}。':'')))
  const refs=graph.nodes.filter(n=>n.bind&&n.id!==node.id)
  if(refs.length) inspector.append(elem('p','引用已执行节点 · '+refs.map(n=>'{{'+n.bind+'.output}}').join('、'),'muted'))
}
let inputDraft=''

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
  if(selected==='start'&&!graph.parallel) {flowInput();return}
  if (!node?.agent) {
    if (!connecting) inspector.append(elem('h3', '工作流节点'), elem('p', '拖动节点调整位置，点击节点设置任务。', 'muted'))
    return
  }
  if(node.op) { fieldPanel(node); nodeActions(node); return }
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
    if(node.agent==='localtest') { delete node.suite; node.task='' }
    node.agent = agent.value
    if(node.agent==='localtest') Object.assign(node,{suite:'auto',mode:'review',task:'完整测试 · 自动识别'})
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
  if(node.agent==='localtest') {
    const choice=elem('select')
    choice.id='test-suite'
    for(const [key,name] of Object.entries(testNames)) choice.add(new Option(name,key))
    choice.value=node.suite || 'auto'
    choice.onchange=()=>{
      node.suite=choice.value
      node.task='完整测试 · '+testNames[choice.value]
      change()
      draw()
    }
    inspector.append(label('节点类型',agent),label('测试入口',choice),testPanel(node))
  } else inspector.append(label('Agent', agent), label('任务', task), label('执行权限', mode))
  if (graph.parallel) return
  fieldPanel(node)
  nodeActions(node)
}
function nodeActions(node) {
  const actions = elem('div', '', 'actions')
  for (const [field, text] of [['pass', '完成'], ['fail', '测试失败']]) {
    if (node[field]) {
      actions.append(button('断开' + (node.op==='condition'?(field==='pass'?'是':'否'):text) + '连线', () => { node[field] = null; change(); draw() }))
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
  $('canvas-add-flow').disabled = $('canvas-add-test').disabled = $('canvas-add').disabled = Boolean(runView || graph.parallel) || graph.nodes.length >= 32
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
  if (paused) return [(paused.gate?.image?'待导入图片':paused.gate?'待审批':'已暂停') + (paused.stopped ? ' · #' + paused.stopped : ''), 'run-waiting']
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
    detail.append(elem('p', '运行 #' + record.id + ' · ' + (record.agent==='flow' ? '流程节点' : record.agent==='localtest' ? '本机执行完整测试' : record.mode === 'write' ? '允许修改' : '只读审查'), 'muted'))
    if (record.error && !(paused?.blocked && paused.stopped === record.id)) detail.append(elem('p', record.error, 'error'))
    if(record.browser)detail.append(session.browserEvidence(record.id,record.browser))
    if(record.flowNode) {
      const flow=record.flowNode
      detail.append(elem('strong',flow.label+(flow.bind?' · '+flow.bind:'')),elem('p',flow.key,'muted'))
      if(flow.decision) detail.append(elem('p',flow.decision))
      if(flow.iterations) detail.append(elem('p','循环 '+flow.iterations+' 次'))
      if(flow.op==='image'&&flow.output)detail.append(session.imageEvidence(record.id,flow.output))
      if(flow.op==='image'&&flow.output==null)return
      if(flow.output!==undefined) {
        detail.append(elem('strong',flow.op==='approval'?'审批输入':'输出'),elem('pre',JSON.stringify(flow.output,null,2)))
        return
      }
    }
    if (record.status === 'failed' && record.agent!=='flow' && !record.browser && !paused && !record.localTest) {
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
    if(record.localTest) {
      const {counts,failedCases,source}=record.localTest
      if(source) body.append(elem('p','复用运行 #'+source+' 的测试输入','muted'))
      if(counts) body.append(elem('p',counts[0]+' 项 · '+counts[1]+' 通过 · '+counts[2]+' 失败 · '+counts[4]+' 跳过'))
      if(failedCases?.length) body.append(elem('pre',failedCases.join('\n')))
      detail.append(testPanel(node,record))
    }
  }
  inspector.append(elem('h3', operations[node.op] || names[node.agent]))
  if (paused) {
    const { data } = runView
    inspector.append(session.relayPausePanel(data, () => loadRun(data.id, selected)))
  }
  if (records.length > 1) {
    const picker = elem('select')
    picker.append(...records.map(record => new Option('运行 #' + record.id + ' · '+(record.flowNode?.label||names[record.agent]||'').slice(0,24)+' · ' + (runStatuses[record.status] || record.status), record.id)))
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

async function loadRun(id, selectedNode, focusStage) {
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
    if(data.program && data.status==='running') {
      const follow=async()=>{
        if(!visible()||runView!==view)return
        try {
          const state=await session.api('relay/rounds?project='+session.project+'&id='+id)
          if(!visible()||runView!==view)return
          if(state.status!=='running'||!view.round) return loadRun(id,selected)
          const latest=state.rounds.at(-1)
          if(latest&&JSON.stringify(latest)!==JSON.stringify(view.round)) {
            view.data=state
            showRound(latest)
          }
          setTimeout(follow,1500)
        }catch {
          if(visible()&&runView===view) inspector.append(button('重新读取',()=>loadRun(id),'secondary'))
        }
      }
      setTimeout(follow,900)
    }
    $('canvas-open-review').hidden = !data.isolated || !['waiting', 'confirmed', 'rejected', 'revised'].includes(data.status)
    if (!data.rounds.length) {
      inspector.replaceChildren(elem('p', '这次接力暂无节点运行记录。', 'muted'))
      return
    }
    graph = defaultGraph(data)
    selected = (data.resume?.program?graph.nodes[data.resume.stage]?.id:undefined) ?? selectedNode ?? graph.nodes[data.resume?.stage ?? focusStage]?.id ??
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
    if(data.resume?.program) cards.querySelector('[data-selected=true]')?.scrollIntoView({block:'nearest',inline:'nearest'})
  } catch (error) {
    if (visible() && runView === view) {
      inspector.replaceChildren(elem('p', error.message, 'error'), button('重新读取', () => loadRun(id), 'secondary'))
    }
  }
}

export function showCanvasRuns(records, id, focusStage) {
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
  return loadRun(id ?? latest?.id, undefined, focusStage)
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
  inputDraft=graph.inputs===undefined?'':JSON.stringify(graph.inputs,null,2)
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
  $('canvas-picker').replaceChildren(new Option('新建工作流', ''), new Option('示例 · 批量核对与审批','sample'), ...items.map(item => new Option(item.name, item.id)))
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
    if(inputDraft.trim()) {
      try {graph.inputs=JSON.parse(inputDraft)} catch { throw Error('请检查开始节点，默认输入必须是有效 JSON 对象。') }
    } else delete graph.inputs
    const body = { project: session.project, action: 'save', id: session.id, name: $('canvas-name').value.trim(),
      canvas: graph, human: $('canvas-human').checked, isolated: $('canvas-isolated').checked }
    const items = await session.api('workflows', body)
    session.id = body.id ?? items[0].id
    dirty = false
    session.onSaved(items)
    $('canvas-result').textContent = '已保存'
    if (run) {
      if(items.find(item=>item.id===session.id)?.canvas?.inputs) {
        launched=await session.launchFlow(session.id,undefined,session.project)
      } else launched=await session.api('workflows', { project: session.project, action: 'run', id: session.id })
    }
  } catch (error) { $('canvas-error').textContent = error.message }
  finally {
    saving = false
    for (const id of ['canvas-save', 'canvas-run', 'canvas-mode-edit', 'canvas-mode-run']) $(id).disabled = false
  }
  if (launched) session.onRun(launched)
}

export function canLeaveCanvas() {
  return !saving && (!dirty || window.confirm('放弃画布中未保存的更改？'))
}

$('canvas-name').oninput = change
$('canvas-run-picker').onchange = event => loadRun(Number(event.currentTarget.value))
$('canvas-open-review').onclick = () => { if (runView?.data) session.onReview(runView.data) }
$('canvas-picker').onchange = event => {
  if (!canLeaveCanvas()) { event.currentTarget.value = session.id ?? ''; return }
  if(event.currentTarget.value==='sample') {load(sampleFlow());selected='start';draw();return}
  load(session.items.find(item => item.id === Number(event.currentTarget.value)))
}
$('canvas-add').onclick = () => addNode(false)
$('canvas-add-test').onclick = () => addNode(true)
const addFlow=$('canvas-add-flow')
for(const [label,match] of [['流程控制',false],['数据与报告',true]]) {
  const group=elem('optgroup')
  group.label=label
  for(const [op,title] of Object.entries(operations)) if(Boolean(dataNames[op])===match)group.append(new Option(title,op))
  addFlow.append(group)
}
addFlow.onchange=()=>{if(addFlow.value)addNode(false,addFlow.value);addFlow.value=''}
function addNode(test,op) {
  if (graph.nodes.length >= 32) return
  const position = freeAgentPosition(graph.nodes.length)
  if (!position) {
    $('canvas-error').textContent = '画布没有可放置的空间，请移动现有节点后重试。'
    return
  }
  const node = {
    id: crypto.randomUUID(), agent: 'dsh', task: '', mode: 'review',
    ...position, pass: 'end', fail: null,
  }
  if(test) Object.assign(node,{agent:'localtest',suite:'auto',task:'完整测试 · 自动识别'})
  if(op) Object.assign(node,newLogic(op))
  graph.nodes.push(node)
  selected = node.id
  connecting = null
  change()
  draw()
  cards.lastElementChild?.previousElementSibling?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  inspector.querySelector(test?'#test-suite':op?'[data-field]':'textarea')?.focus()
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
