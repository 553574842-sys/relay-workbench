const $ = id => document.getElementById(id)
const bridge = window.chrome.webview
const send = (kind, data) => bridge.postMessage({ kind, ...data })

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.onload = resolve
    script.onerror = () => { script.remove(); reject(Error('终端组件加载失败，请重试。')) }
    document.head.append(script)
  })
}

export function connectDesktop(selectedProject,onPick,canClosePane,settings=()=>({terminalLines:2000,terminalSize:13,previewZoom:100})) {
  let main=true
  const arrange=document.createElement('dialog')
  arrange.id='layout-options'
  arrange.setAttribute('aria-label','窗口与分屏')
  document.body.append(arrange)
  $('desktop-layout').onclick=()=>{
    const header=document.createElement('div')
    header.className='section-bar'
    const title=document.createElement('h2')
    title.textContent='窗口与分屏'
    const cancel=document.createElement('button')
    cancel.textContent='取消'
    cancel.onclick=()=>arrange.close()
    header.append(title,cancel)
    const actions=document.createElement('div')
    actions.className='actions'
    for(const [action,label] of [['right','左右分屏'],['below','上下分屏'],['window','新窗口'],['close','关闭当前分屏']]) {
      if(action==='close'&&main)continue
      const button=document.createElement('button')
      button.type='button'
      button.className='secondary'
      button.dataset.layout=action
      button.textContent=label
      button.onclick=()=>{
        if(action==='close'&&(!canClosePane()||project&&!confirm('关闭后将结束这一屏的终端会话。确认关闭？')))return
        arrange.close()
        send('layout',{action,project:selectedProject()?.id||0})
      }
      actions.append(button)
    }
    const hint=document.createElement('p')
    hint.className='muted'
    hint.textContent='拖动分隔线调整大小。最多同时打开 4 个工作区，重启后恢复布局。'
    arrange.replaceChildren(header,actions,hint)
    arrange.showModal()
  }
  const panel = $('terminal-panel')
  const screen = $('terminal-screen')
  const status = $('terminal-status')
  const terminalButton = $('open-terminal')
  const stop = $('terminal-stop')
  let terminal
  let fit
  let project
  let libraries
  let fitFrame
  let previewOpener,previewProject

  function updateTerminalLabel() {
    const label = panel.hidden && project ? '恢复终端' : '终端'
    terminalButton.setAttribute('aria-label', label)
    terminalButton.title = label
  }

  function setExpanded(expanded) {
    panel.hidden = !expanded
    terminalButton.setAttribute('aria-expanded', String(expanded))
    updateTerminalLabel()
    resize()
  }

  function hideTerminal() {
    setExpanded(false)
    terminalButton.focus({ preventScroll: true })
  }

  function resize() {
    cancelAnimationFrame(fitFrame)
    fitFrame = requestAnimationFrame(() => {
      if (panel.hidden || !terminal) return
      fit.fit()
      const { cols, rows } = terminal
      if (project && cols > 0 && rows > 0 && cols <= 500 && rows <= 200) send('terminal-size', { cols, rows })
    })
  }

  function setInactive(message) {
    project = null
    stop.disabled = true
    status.textContent = message
    updateTerminalLabel()
  }

  async function openTerminal() {
    const target = project || selectedProject()
    setExpanded(true)
    if (!target) { status.textContent = '请先打开项目。'; stop.disabled = true; return }
    if (project) { resize(); terminal.focus(); return }
    status.textContent = '正在启动 PowerShell…'
    stop.disabled = true
    if (!terminal) {
      if (!libraries) {
        const css = document.createElement('link')
        css.rel = 'stylesheet'
        css.href = '/assets/xterm.css'
        document.head.append(css)
        libraries = loadScript('/assets/xterm.js').then(() => loadScript('/assets/xterm-fit.js'))
      }
      try {
        await libraries
        if (panel.hidden) return
        const style = getComputedStyle(document.documentElement)
        terminal = new window.Terminal({
          scrollback: settings().terminalLines,
          fontSize: settings().terminalSize,
          fontFamily: 'Consolas, Microsoft YaHei UI, monospace',
          theme: {
            background: style.getPropertyValue('--surface').trim(),
            foreground: style.getPropertyValue('--ink').trim(),
            cursor: style.getPropertyValue('--ink').trim(),
            selectionBackground: style.getPropertyValue('--selected').trim(),
          },
        })
        fit = new window.FitAddon.FitAddon()
        terminal.loadAddon(fit)
        terminal.open(screen)
        terminal.onData(data => {
          if (project) send('terminal-input', { data })
        })
      } catch (error) { libraries = null; setInactive(error.message); return }
    }
    project = target
    $('terminal-path').textContent = project.cwd
    $('terminal-path').title = project.cwd
    terminal.reset()
    fit.fit()
    send('terminal-open', { cwd: project.cwd, cols: terminal.cols, rows: terminal.rows })
    terminal.focus()
  }

  bridge.addEventListener('message', ({ data }) => {
    switch (data.kind) {
      case 'layout-limit':
        $('status').textContent='已打开 4 个工作区，请先关闭一个分屏或窗口。'
        break
      case 'desktop-ready':
        main=data.main!==false
        $('desktop-tools').hidden = false
        break
      case 'browser-preview-open':
        previewProject=selectedProject()
        previewOpener = document.activeElement
        break
      case 'browser-selection':
        if(previewProject?.id&&previewProject.id===selectedProject()?.id) onPick(previewProject,data)
        else $('status').textContent='请先打开对应项目，再进行点选。'
        break
      case 'browser-selection-expired':
        $('status').textContent='原预览已切换，请打开浏览器核对地址。'
        break
      case 'browser-preview-return':
        if (previewOpener?.isConnected) previewOpener.focus({ preventScroll: true })
        previewOpener = null
        break
      case 'terminal-ready':
        stop.disabled = false
        status.textContent = 'PowerShell'
        break
      case 'terminal-data':
        terminal?.write(data.data)
        break
      case 'terminal-error':
        if (stop.disabled) setInactive(data.message)
        else status.textContent = data.message
        break
      case 'terminal-exit':
        setInactive(data.exitCode == null ? '会话已结束。' : '会话已结束 · 退出码 ' + data.exitCode)
        break
      case 'terminal-ended':
        if (project) setInactive('会话已结束。')
        break
    }
  })
  function applyTools() {
    const {previewZoom,terminalSize,terminalLines} = settings()
    send('preview-zoom',{percent:previewZoom})
    if (!terminal) return
    if (terminal.options.scrollback !== terminalLines) terminal.options.scrollback = terminalLines
    if (terminal.options.fontSize !== terminalSize) terminal.options.fontSize = terminalSize
    resize()
  }
  window.addEventListener('relay-tool-settings',applyTools)
  applyTools()
  send('desktop-hello')
  $('open-browser').onclick = () => send('browser-open')
  terminalButton.onclick = async () => {
    if (!panel.hidden) { hideTerminal(); return }
    terminalButton.disabled = true
    try { await openTerminal() } finally { terminalButton.disabled = false }
  }
  $('terminal-hide').onclick = hideTerminal
  stop.onclick = () => { if (project) send('terminal-stop') }
  new ResizeObserver(resize).observe(screen)
}
