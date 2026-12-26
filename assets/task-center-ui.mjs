const get = id => document.getElementById(id)
const states = { all: '全部', needs: '需要我处理', running: '运行中', waiting: '等我确认', paused: '暂停', failed: '失败' }
const kinds = { relay: '接力', run: '运行', report: '报告', queue:'队列' }
const matchesFilter=(task,key)=>key==='needs' ? !!task.action : key==='all'||task.status===key
function node(tag, text, className) {
  const el = document.createElement(tag)
  el.textContent = text
  if (className) el.className = className
  return el
}

export function connectTaskCenter({ api, labels, projectName, open }) {
  const dialog = get('task-center')
  const search = get('task-center-search')
  const list = get('task-center-list')
  const message = get('task-center-message')
  let tasks = [], filter = 'all', signature, timer, request, scrollTop = 0
  const filters = Object.entries(states).map(([key, label]) => {
    const tab = node('button', label)
    tab.dataset.filter = key
    const count = node('small', '0')
    tab.append(count)
    tab.onclick = () => { filter = key; render(true) }
    get('task-center-filters').append(tab)
    return { key, tab, count }
  })

  function describe(task) {
    const number = kinds[task.kind] + ' #' + task.id
    const agents = task.agents.map(agent => labels[agent] || agent).join('、')
    const project = projectName(task.cwd)
    const title = task.title || number
    const meta = [project, number, agents].filter(Boolean).join(' · ')
    return { task, title, meta, searchText: [meta, title, task.action, task.reason, task.cwd, ...task.agents].join(' ').toLowerCase() }
  }

  function taskRow({ task, title, meta }) {
    const row = node('button', '', 'center-task')
    row.dataset.key = task.kind + '-' + task.id
    row.dataset.state = task.status
    row.title = [title, task.cwd, task.reason].filter(Boolean).join('\n')
    const text = node('span', '', 'center-task-body')
    text.append(node('strong', title), node('small', meta))
    if (task.reason) text.append(node('small', task.reason, 'center-reason'))
    const action = node('span', '', 'center-task-link')
    action.append(node('span',task.action || states[task.status]), node('small', ({queue:'消息队列',recovery:'返回对话',review:'改动与测试',canvas:'运行详情',report:'报告详情'})[task.target] || (task.action?'返回对话':'运行详情')))
    action.lastChild.append(' ›')
    row.append(text, action)
    row.onclick = async () => {
      try { await open(task) }
      catch (error) {
        if (!dialog.open) dialog.showModal()
        message.textContent = error.message
      }
    }
    return row
  }

  function render(reset = false) {
    const query = search.value.trim().toLowerCase()
    const matches = tasks.filter(item => /^#\d+$/.test(query)
      ? item.task.id === Number(query.slice(1)) : item.searchText.includes(query))
    for (const { key, tab, count } of filters) {
      tab.setAttribute('aria-pressed', String(filter === key))
      count.textContent = matches.filter(item => matchesFilter(item.task,key)).length
    }
    const visible = matches.filter(item => matchesFilter(item.task,filter))
    const focused = document.activeElement?.dataset.key
    const top = reset ? 0 : list.scrollTop
    list.replaceChildren(...visible.map(taskRow))
    message.textContent = visible.length ? '' : query ? '没有符合搜索条件的任务。' : '当前没有这类任务。'
    list.scrollTop = top
    if (focused) (Array.from(list.children).find(row => row.dataset.key === focused) || search).focus({ preventScroll: true })
  }

  async function refresh() {
    const key = request = {}
    try {
      const data = await api('task-center')
      if (!dialog.open || request !== key) return
      const next = JSON.stringify(data)
      if (signature === next) return
      signature = next
      tasks = data.map(describe)
      render()
    } catch (error) {
      if (dialog.open && request === key) {
        signature = undefined
        message.replaceChildren(document.createTextNode(error.message + ' '))
        const retry = node('button', '重新读取')
        retry.onclick = refresh
        message.append(retry)
      }
    }
  }

  search.oninput = () => render(true)
  get('task-center-close').onclick = () => dialog.close()
  list.onscroll = () => { if (dialog.open) scrollTop = list.scrollTop }
  dialog.onclose = () => {
    request = undefined
    clearTimeout(timer)
    timer = undefined
  }
  return {
    show(needs=false) {
      if (needs || filter==='needs') {
        filter=needs?'needs':'all'
        search.value=''
        scrollTop=0
        render(true)
      }
      dialog.showModal()
      list.scrollTop = scrollTop
      if (!signature) message.textContent = '正在读取任务…'
      void refresh()
    },
    changed() {
      if (!dialog.open || timer) return
      timer = setTimeout(() => { timer = undefined; void refresh() }, 350)
    },
  }
}
