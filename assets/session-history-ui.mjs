const el = name => document.getElementById('session-' + name)
const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })
function node(tag, text, className) {
  const n = document.createElement(tag)
  if (text) n.textContent = text
  if (className) n.className = className
  return n
}
function checkbox(value, text) {
  const row = node('label')
  const input = node('input')
  input.type = 'checkbox'
  input.value = value
  input.checked = true
  row.append(input, node('span', text))
  return row
}

export function connectSessionHistory({ api, labels, projectName, canLeave, opened, learnDialog }) {
  const dialog = el('dialog'), messages = el('messages'), list = el('list')
  const call = data => api('session-history', data)
  let items = [], current, page, preview, generation = 0, pending = false, reading = false, scroll = 0
  const ref = () => ({ id: current.id, version: current.version, linkStamp: current.linkStamp })
  function fail(error) { el('error').textContent = error?.message || '' }
  function controls() {
    const count = el('candidates').querySelectorAll(':checked').length
    el('import').disabled = pending || el('extract').disabled || !count || !current?.available
    el('import').textContent = '加入项目待办' + (count ? '（' + count + '）' : '')
    el('send').disabled = pending || !preview || !el('task').value.trim() ||
      !!preview.excerpt && !messages.querySelector(':checked')
    el('send').textContent = pending ? '处理中…' : preview?.restore ? '在新会话续办' : preview?.excerpt ? '发送交接' : '在新分支发送'
    for (const id of ['link','reload','agent','search','back','target','mode','task','close','resume','transfer','learn']) el(id).disabled = pending
    el('extract').inert = pending
    list.inert = messages.inert = el('candidates').inert = pending
  }
  function reset() {
    generation++
    current = page = preview = undefined
    reading = false
    el('blank').hidden = false
    el('blank').textContent = '选择一条会话查看内容'
    for (const id of ['messages','head','actions','compose','todos']) el(id).hidden = true
    messages.replaceChildren()
    el('candidates').replaceChildren()
    el('task').value = ''
    fail()
  }
  function filter() {
    if (pending) return
    const query = el('search').value.toLowerCase().trim()
    const agent = el('agent').value
    const shown = items.filter(item => (!agent || item.agent === agent) &&
      [item.title,item.cwd,item.link?.cwd,item.shortId,labels[item.agent]].join(' ').toLowerCase().includes(query))
    if (current && !shown.includes(current)) reset()
    list.replaceChildren(...shown.map(item => {
      const button = node('button')
      button.type = 'button'
      button.title = item.cwd + '\n' + item.title
      button.dataset.key = item.id
      button.setAttribute('aria-pressed', String(item === current))
      const top = node('span', null, 'session-flex')
      top.append(node('strong',projectName(item.cwd)), node('small', date.format(item.updated)))
      button.append(top, node('span', item.title), node('small', labels[item.agent] + ' · ' + item.shortId))
      button.onclick = () => { if (current !== item) void select(item) }
      return button
    }))
    if (!shown.length) list.append(node('p', items.length ? '没有匹配的会话' : '未发现本地会话', 'muted'))
  }
  function renderMessages() {
    messages.replaceChildren()
    if (page.next) {
      const older = node('button', '加载更早的消息', 'secondary')
      older.type = 'button'
      older.onclick = async () => {
        if (reading) return
        const gen = generation
        reading = older.disabled = true
        fail()
        try {
          const data = await call({ action: 'read', ...ref(), before: page.next })
          if (gen !== generation) return
          const bottom = messages.scrollHeight - messages.scrollTop
          page.messages.unshift(...data.messages)
          page.next = data.next
          renderMessages()
          if (!data.messages.length) fail(Error(data.next ? '这段没有对话文字，可继续向前加载。' : '没有更早的对话文字。'))
          messages.scrollTop = messages.scrollHeight - bottom
        } catch (error) { if (gen === generation) fail(error) }
        finally { if (gen === generation) reading = older.disabled = false }
      }
      messages.append(older)
    }
    if (!page.messages.length) messages.append(node('p', page.next ? '这段记录没有可显示的文字，请加载更早的消息。' : '未找到可显示的对话文字。', 'muted'))
    for (const msg of page.messages) {
      const block = node('div', null, 'session-message')
      const time = Date.parse(msg.time)
      block.append(node('strong', msg.role === 'user' ? '你' : labels[current.agent]))
      if (Number.isFinite(time)) block.append(node('small', date.format(time)))
      block.append(node('p', msg.text))
      messages.append(block)
    }
  }
  function showReader() {
    preview = undefined
    el('compose').hidden = true
    el('actions').hidden = false
    el('todos').hidden = !page.todos.length && !page.partial && !page.oversized
    el('hint').textContent = current.available ? current.restore ? '选取历史消息，在新会话续办' : '恢复后从新分支继续' : '项目目录已不存在，仅可查看'
    el('resume').hidden = !current.available
    el('learn').hidden = !current.available
    el('transfer').hidden = !current.available || !page.excerpt.length
    messages.hidden = false
    renderMessages()
    controls()
  }
  function candidates() {
    el('candidates').replaceChildren()
    el('todos').querySelector('summary').textContent = (page.partial && page.linked ? '提取待办' : '待办候选（' + page.todos.length + '）') +
      (page.partial ? page.linked ? ' · 待扫描关联范围' : ' · 最近 4 MB' : page.oversized ? ' · 已跳过超长记录' : '') + (page.todos.length === 200 ? ' · 仅显示最近 200 条' : '')
    el('extract').hidden = !page.partial
    el('extract').disabled = false
    el('extract').textContent = current.link ? '扫描关联范围' : '扫描整条会话'
    el('import').hidden = !page.todos.length
    if (page.todos.some(todo=>todo.review))
      el('candidates').append(node('p','计划和对话中的建议默认不勾选。请核对范围和当前进度。','muted'))
    for (const todo of page.todos) {
      const row = checkbox(todo.id, todo.title)
      if (todo.review) row.querySelector('input').checked = false
      row.append(node('small', todo.from))
      if (todo.quote && todo.quote !== todo.title) {
        const proof = node('details',null,'session-evidence')
        proof.append(node('summary','原文'),node('p',todo.quote))
        row.querySelector('span').append(proof)
      }
      el('candidates').append(row)
    }
    if (!page.todos.length && !page.partial) el('candidates').append(node('p','当前范围未找到待办候选。','muted'))
  }
  el('extract').onclick = async () => {
    const gen = generation
    el('extract').disabled = el('import').disabled = true
    el('extract').textContent = '正在提取…'
    fail()
    try {
      const result = await call({action:'extract', ...ref()})
      if (gen !== generation) return
      Object.assign(page, result)
      candidates()
      controls()
    } catch (error) {
      if (gen !== generation) return
      el('extract').disabled = false
      el('extract').textContent = '重试提取'
      fail(error)
      controls()
    }
  }
  async function select(item) {
    if (pending) return
    reset()
    current = item
    for (const button of list.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.key === item.id))
    el('blank').textContent = '正在读取会话…'
    const gen = generation
    try {
      const data = await call({ action: 'read', ...ref() })
      if (gen !== generation) return
      page = data
      el('head').hidden = false
      el('blank').hidden = true
      el('project').textContent = projectName(item.cwd)
      el('subtitle').textContent = labels[item.agent] + ' · ' + item.shortId
      el('path').textContent = item.cwd
      el('link').hidden = !item.available && !item.link
      el('link').textContent = item.link ? '管理关联' : '关联项目'
      el('linked').textContent = item.link ? '待办和记忆 → ' + item.link.cwd + ' · 已选 ' + item.link.count + ' 条消息' : ''
      el('todos').open = false
      candidates()
      showReader()
      messages.scrollTop = messages.scrollHeight
    } catch (error) { if (gen === generation) { el('blank').textContent = '无法读取这条会话'; fail(error) } }
  }
  async function show(id) {
    if (pending) return
    if (!dialog.open) { el('search').value = ''; el('agent').value = ''; dialog.showModal() }
    reset()
    const gen = generation
    items = []
    list.replaceChildren(node('p','正在查找本机会话…','muted'))
    try {
      const result = await call({ action: 'list' })
      if (gen !== generation) return
      items = result.items
      filter()
      const item = items.find(item => item.id === id)
      if (item) {
        await select(item)
        if (gen + 1 === generation) list.querySelector('[aria-pressed=true]')?.scrollIntoView({block:'nearest'})
      } else if (id) fail(Error('原会话已移动或删除。'))
      else if (result.warnings.length) fail(Error(result.warnings.join('，')))
    } catch (error) { if (gen === generation) { list.replaceChildren(); fail(error) } }
  }
  async function showPreview() {
    const gen = ++generation
    reading = false
    const target = el('target').value
    const same = target === current.agent
    fail()
    preview = undefined
    el('actions').hidden = el('todos').hidden = true
    el('compose').hidden = false
    el('target').hidden = same
    el('purpose').textContent = same ? '恢复 ' + labels[target] + ' 会话' : '交接给'
    el('route').textContent = '正在核对连接…'
    messages.replaceChildren()
    controls()
    try {
      const fromOffset=same&&current.restore?page.messages[0]?.offset:undefined
      const data = await call({ action: 'preview', ...ref(), target, fromOffset })
      data.fromOffset=fromOffset
      if (gen !== generation) return
      preview = data
      el('route').textContent = [data.route.label, data.route.model].filter(Boolean).join(' · ')
      if(data.restore) {
        messages.append(node('p','用原 Agent 新建会话，带入勾选的对话和当前项目上下文。原记录保持不变。只列出已加载消息，可返回加载更早消息。最多选 24000 字。','muted'))
        let first=data.excerpt.length, total=0
        while(first>0&&data.excerpt.length-first<12&&total+data.excerpt[first-1].text.length<=24000)
          total+=data.excerpt[--first].text.length
        data.excerpt.forEach((msg,i)=>{
          const row=checkbox(i,(msg.role==='user'?'你':labels[current.agent])+'\n'+msg.text)
          row.querySelector('input').checked=i>=first
          messages.append(row)
        })
        messages.scrollTop=0
      }else if (same) {
        renderMessages()
        messages.prepend(node('p', '将由原 Agent 从这条会话创建独立分支，保留原始记录。', 'muted'))
        messages.scrollTop = 0
      } else {
        messages.append(node('p', '勾选要发送的消息。这里最多列出最近 12 条对话摘录，接收方还会收到当前项目的常规上下文。', 'muted'))
        data.excerpt.forEach((msg, i) => messages.append(checkbox(i, (msg.role === 'user' ? '你' : labels[current.agent]) + '\n' + msg.text)))
      }
      controls()
      el('task').focus()
    } catch (error) { if (gen === generation) { el('route').textContent = ''; fail(error) } }
  }
  function compose(same) {
    scroll = messages.scrollTop
    el('mode').value = 'review'
    const targets = same ? [current.agent] : ['codex','claude','dsh','antigravity'].filter(agent => agent !== current.agent)
    el('target').replaceChildren(...targets.map(target => new Option(labels[target],target)))
    void showPreview()
  }
  async function submit(payload) {
    if (pending || !canLeave()) return
    fail()
    pending = true
    controls()
    try {
      const result = await call({ ...ref(), ...payload })
      dialog.close()
      await opened(result)
    } catch (error) { fail(error) }
    finally { pending = false; controls() }
  }
  const linking = el('link-dialog'), destination = el('destination'), first = el('first'), last = el('last')
  let linkJob = 0, savingLink = false, skipped = false
  function rangeSummary() {
    const valid = first.value !== '' && last.value !== '' && Number(first.value) <= Number(last.value)
    el('link-save').disabled = !valid || !destination.value || savingLink
    const info = valid ? '选中 ' + (last.selectedIndex - first.selectedIndex + 1) + ' 条消息' : '请按时间顺序选择起止消息'
    el('link-summary').textContent = info + (skipped ? ' · 已跳过超长记录' : '') + (current.link ? ' · 更改或解除不会删除已导入的内容' : '')
  }
  for (const select of [first,last,destination]) select.onchange = rangeSummary
  el('link').onclick = async () => {
    if (!current || pending) return
    const job = ++linkJob
    el('unlink').hidden = !current.link
    el('link-source').textContent = current.cwd + ' · ' + current.shortId
    el('link-error').textContent = ''
    el('link-summary').textContent = '正在读取对话…'
    el('link-save').disabled = true
    for (const select of [first,last,destination]) select.replaceChildren(new Option('请选择',''))
    linking.showModal()
    try {
      const [data,projects] = await Promise.all([call({action:'outline',...ref()}),api('projects')])
      if (job !== linkJob || !linking.open) return
      skipped = data.oversized
      for (const project of projects) if (project.cwd !== current.cwd)
        destination.add(new Option(project.cwd,project.id))
      if (current.link) destination.value = String(current.link.project)
      data.points.forEach((p,i) => {
        const text = (i+1) + ' · ' + (p.role === 'user' ? '你' : labels[current.agent]) + ' · ' + p.text
        for (const select of [first,last]) select.add(new Option(text,p.offset))
      })
      if (current.link) { first.value = String(current.link.first); last.value = String(current.link.last) }
      rangeSummary()
      if (destination.length === 1) el('link-error').textContent = '请先在工作台打开目标项目。'
    } catch (error) { if (job === linkJob) el('link-error').textContent = error.message }
  }
  async function changeLink(action) {
    if (savingLink || !current) return
    savingLink = true
    const id = current.id
    const payload = { action, ...ref(), project:Number(destination.value), destination:destination.selectedOptions[0]?.text,
      source:current.cwd, first:Number(first.value), last:Number(last.value) }
    for (const ctrl of el('link-form').elements) ctrl.disabled = true
    try {
      await call(payload)
      linking.close()
      await show(id)
    } catch (error) { el('link-error').textContent = error.message }
    finally {
      savingLink = false
      for (const ctrl of el('link-form').elements) ctrl.disabled = false
      if (linking.open) rangeSummary()
    }
  }
  linking.oncancel = event => { if (savingLink) event.preventDefault() }
  linking.onclose = () => { linkJob++ }
  el('link-cancel').onclick = () => linking.close()
  el('link-form').onsubmit = event => { event.preventDefault(); if (!el('link-save').disabled) void changeLink('link') }
  el('unlink').onclick = () => changeLink('unlink')
  el('search').oninput = el('agent').onchange = filter
  el('reload').onclick = () => show(current?.id)
  el('close').onclick = () => dialog.close()
  dialog.oncancel = event => { if (pending) event.preventDefault() }
  dialog.onclose = () => { reset(); items = []; list.replaceChildren() }
  el('candidates').onchange = messages.onchange = el('task').oninput = controls
  el('resume').onclick = () => compose(true)
  el('learn').onclick = () => { if (!pending && canLeave()) void learnDialog(ref()) }
  el('transfer').onclick = () => compose(false)
  el('target').onchange = showPreview
  el('back').onclick = () => { generation++; reading = false; fail(); el('extract').disabled = false; el('extract').textContent = current.link ? '扫描关联范围' : '扫描整条会话'; showReader(); messages.scrollTop = scroll }
  el('import').onclick = () => submit({ action:'import', todos: [...el('candidates').querySelectorAll(':checked')].map(input => input.value) })
  el('compose').onsubmit = event => {
    event.preventDefault()
    if (el('send').disabled) return
    void submit({ action: 'send', target: el('target').value, mode: el('mode').value, task: el('task').value,
      token: preview.token, fromOffset:preview.fromOffset, selected: [...messages.querySelectorAll(':checked')].map(input => Number(input.value)) })
  }
  return { show }
}
