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

export function connectDesktop(selectedProject) {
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
  let previewOpener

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
          scrollback: 2000,
          fontSize: 13,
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
      case 'desktop-ready':
        $('desktop-tools').hidden = false
        break
      case 'browser-preview-open':
        previewOpener = document.activeElement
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
