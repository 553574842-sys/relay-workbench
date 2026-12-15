const get = key => document.getElementById('learn-' + key)
function node(tag,text) {
  const el = document.createElement(tag)
  if (text) el.textContent = text
  return el
}

export function connectLearning({ api, labels, showResult }) {
  const dialog = get('dialog'), list = get('list'), start = get('start'), message = get('message')
  let request, scope, rows = []
  function update() {
    const chosen = rows.filter(row => row.input.checked).length
    start.disabled = !!request || chosen === 0
    get('all').disabled = !!request || !rows.length
    get('all').textContent = chosen && chosen === rows.length ? '取消全选' : '全选'
    get('total').textContent = '已选 ' + chosen + ' / ' + rows.length
    list.inert = !!request
  }
  function add(title, description, item, checked) {
    const label = node('label'), input = node('input'), text = node('span')
    input.type = 'checkbox'
    input.checked = checked
    text.append(node('strong',title),node('small',description))
    label.title = title + '\n' + description
    label.append(input,text)
    rows.push({ input, item })
    list.append(label)
  }
  async function open(value) {
    scope = value
    rows = []
    list.replaceChildren()
    get('project').textContent = ''
    message.textContent = '正在查找本项目的记录…'
    dialog.showModal()
    const controller = request = new AbortController()
    update()
    try {
      const data = await api('conversation-learning',{ ...value, action:'list' },controller.signal)
      if (request !== controller) return
      get('project').textContent = data.cwd
      if (data.runs) add('工作台对话','已完成的 ' + data.runs + ' 次运行，不含自动返工',null,!value.session)
      for (const item of data.items) {
        const detail = labels[item.agent] + ' · ' + new Date(item.updated).toLocaleDateString() + ' · ' + item.shortId
        add(item.title,detail + (item.link ? ' · 已关联 ' + item.link.count + ' 条消息' : ''),
          { id:item.id,version:item.version,linkStamp:item.linkStamp },item.id === value.session?.id)
      }
      message.textContent = rows.length ? data.warnings.join('，') : '这个项目还没有可整理的历史对话。'
    } catch (error) {
      if (request === controller) message.textContent = error.message
    } finally {
      if (request === controller) { request = null; update() }
    }
  }
  list.onchange = update
  get('all').onclick = () => {
    const select = rows.some(row => !row.input.checked)
    for (const row of rows) row.input.checked = select
    update()
  }
  dialog.onclose = () => {
    request?.abort()
    request = undefined
    rows = []
    list.replaceChildren()
  }
  get('close').onclick = get('cancel').onclick = () => dialog.close()
  start.onclick = async () => {
    if (request || start.disabled) return
    const selected = rows.filter(row => row.input.checked).map(row => row.item)
    const controller = request = new AbortController()
    update()
    message.textContent = '正在本机逐条读取，长会话可能需要一些时间…'
    let result
    try {
      result = await api('conversation-learning',{ ...scope, action:'collect', runs:selected.includes(null),
        items:selected.filter(Boolean) },controller.signal)
      if (request !== controller) return
      dialog.close()
    } catch (error) {
      if (request === controller) message.textContent = error.message
      return
    } finally {
      if (request === controller) { request = null; update() }
    }
    await showResult(result)
  }
  return { open }
}
