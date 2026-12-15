const get = id => document.getElementById(id)
const pane = get('scheduled-reports')
const form = get('report-form')
const docForm = get('report-doc-form')
const field = name => form.elements.namedItem(name)
const docField = name => docForm.elements.namedItem(name)
const reportFields = ['name', 'source', 'query', 'brief', 'agent', 'webhook', 'time', 'zone', 'sourceToken', 'deliveryToken']
const labels = { running: '运行中', done: '已完成', failed: '失败', interrupted: '已中断', pending: '等待', skipped: '已跳过' }
const date = value => new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(value)
let view

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text) element.textContent = text
  if (className) element.className = className
  return element
}

function button(text, click) {
  const control = node('button', text, 'secondary')
  control.type = 'button'
  control.onclick = click
  return control
}

function visible() {
  return !pane.hidden && !get('workflow-page').hidden
}

function call(current, data, run) {
  return data ? current.api('scheduled-reports', { project: current.project, ...data })
    : current.api('scheduled-reports?project=' + current.project + (run ? '&run=' + run : ''))
}

function fillReport(item) {
  if (view.saving) return
  form.reset()
  view.report = item?.id
  view.dirty = false
  if (item) {
    for (const name of reportFields) field(name).value = item[name] ?? ''
    field('enabled').checked = item.enabled
  }
  form.hidden = false
  get('report-save-status').textContent = ''
  syncForm()
  field('name').focus()
}

function syncForm() {
  get('report-brief-label').hidden = field('agent').value === 'template'
  get('report-preview').disabled = !view?.report || view.dirty || view.saving
  form.querySelector('[type=submit]').disabled = Boolean(view?.saving)
}

function fillDoc(item) {
  if (docForm.querySelector('[type=submit]').disabled) return
  docForm.reset()
  view.document = item?.id
  if (item) {
    docField('title').value = item.title
    docField('body').value = item.body
  }
  docForm.hidden = false
  docField('title').focus()
}

function renderLists(current, data) {
  const signature = JSON.stringify(data)
  if (signature === current.signature) return
  current.signature = signature
  get('report-list').replaceChildren(...data.workflows.map(item => {
    const row = node('li')
    const timing = item.enabled && item.nextAt
      ? '下次 ' + new Intl.DateTimeFormat('zh-CN', { timeZone: item.zone, dateStyle: 'short', timeStyle: 'short' }).format(item.nextAt) + ' · ' + item.zone
      : '定时投递已关闭'
    row.append(button(item.name, () => fillReport(item)), node('p', timing, 'muted'))
    return row
  }))
  if (!data.workflows.length) get('report-list').append(node('li', '暂无报告工作流。', 'muted'))
  get('report-documents').replaceChildren(...data.documents.map(item => {
    const row = node('li', '', 'report-inline')
    const edit = button(item.title, () => fillDoc(item))
    const remove = button('删除', async () => {
      if (remove.textContent === '删除') { remove.textContent = '确认删除'; return }
      remove.disabled = true
      try {
        await call(current, { action: 'remove-document', id: item.id })
        if (view === current && current.document === item.id) docForm.hidden = true
        await refresh(current)
      } catch (error) {
        if (view === current) get('report-error').textContent = error.message
      } finally { remove.disabled = false }
    })
    remove.setAttribute('aria-label', '删除资料 ' + item.title)
    remove.onblur = () => { remove.textContent = '删除' }
    row.append(edit, remove)
    return row
  }))
  if (!data.documents.length) get('report-documents').append(node('li', '暂无资料。', 'muted'))
  const titles = new Map(data.workflows.map(item => [item.id, item.name]))
  get('report-runs').replaceChildren(...data.runs.map(item => {
    const row = node('li')
    const trigger = item.trigger === 'scheduled' ? '定时运行' : '试运行'
    row.append(button('#' + item.id + ' · ' + (titles.get(item.workflow) || '报告'), () => showRun(current, item.id, true)),
      node('p', trigger + ' · ' + labels[item.status] + ' · ' + date(item.created), 'muted'))
    return row
  }))
  if (!data.runs.length) get('report-runs').append(node('li', '暂无运行记录。', 'muted'))
}

async function showRun(current, id, scroll = false) {
  if (view !== current) return
  current.run = id
  const request = current.runRequest = {}
  try {
    const run = await call(current, undefined, id)
    if (view !== current || current.runRequest !== request) return
    const signature = JSON.stringify(run)
    if (!scroll && signature === current.runSignature) return
    current.runSignature = signature
    const section = get('report-run-detail')
    const head = node('div', '', 'section-bar')
    head.append(node('h4', '运行 #' + id + ' · ' + labels[run.status]),
      button('收起', () => { current.run = undefined; current.runRequest = undefined; section.hidden = true }))
    const stages = node('ol', '', 'record-list')
    for (const item of run.steps) {
      const row = node('li')
      row.append(node('strong', item.name + ' · ' + labels[item.status]))
      if (item.summary) row.append(node('p', item.summary, item.status === 'failed' ? 'error' : 'muted'))
      stages.append(row)
    }
    section.replaceChildren(head, stages)
    if (run.error && !run.steps.some(item => item.summary === run.error)) section.append(node('p', run.error, 'error'))
    if (run.report) section.append(node('h4', '报告正文'), node('pre', run.report))
    section.hidden = false
    if (scroll) section.scrollIntoView({ block: 'nearest' })
  } catch (error) {
    if (view === current) get('report-error').textContent = error.message
  }
}

async function refresh(current) {
  if (current.loading) return
  current.loading = true
  try {
    const data = await call(current)
    if (view !== current || !visible()) return
    renderLists(current, data)
    if (current.run != null) await showRun(current, current.run)
  } catch (error) {
    if (view === current) get('report-error').textContent = error.message
  } finally { current.loading = false }
}

export function openScheduledReports(project, api, runId) {
  if (view?.project !== project) {
    view = { project, api }
    for (const id of ['report-form', 'report-doc-form', 'report-run-detail']) get(id).hidden = true
    for (const id of ['report-list', 'report-documents', 'report-runs']) get(id).replaceChildren()
  }
  get('report-error').textContent = ''
  get('report-page-title').focus({ preventScroll: true })
  if (runId != null) void showRun(view, runId, true)
  void refresh(view)
}

get('report-new').onclick = () => fillReport()
get('report-cancel').onclick = () => { form.hidden = true; get('report-new').focus() }
get('report-doc-add').onclick = () => fillDoc()
get('report-doc-file').onchange=async event=>{
  const current=view
  const input=event.currentTarget
  const file=input.files?.[0]
  if(!file)return
  input.value=''
  try {
    if(file.size>64000||!/\.(md|markdown|txt)$/i.test(file.name)) throw Error('请选择 16000 字符以内的 Markdown 或纯文本文件。')
    const body=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
    if(view!==current)return
    if(!body.trim()||body.includes('\0')||body.length>16000)throw Error('资料需为有效文本，最多 16000 字符。')
    docField('body').value=body
    if(!docField('title').value.trim()) docField('title').value=file.name.replace(/\.[^.]+$/,'').slice(0,120)
    get('report-error').textContent=''
  } catch(e) {
    if(view===current)get('report-error').textContent=e instanceof TypeError?'请使用 UTF-8 文本。':e.message
  }
}
get('report-doc-cancel').onclick = () => { docForm.hidden = true; get('report-doc-add').focus() }

form.oninput = () => { view.dirty = true; get('report-save-status').textContent = ''; syncForm() }
form.onsubmit = async event => {
  event.preventDefault()
  const current = view
  if (current.saving) return
  const id = current.report
  const submitted = Object.fromEntries(reportFields.map(name => [name, field(name).value]))
  submitted.enabled = field('enabled').checked
  current.saving = true
  current.dirty = false
  syncForm()
  const status = get('report-save-status')
  status.textContent = '正在保存…'
  try {
    const saved = await call(current, { action: 'save', id, ...submitted })
    if (view !== current) return
    current.report = saved.id
    status.textContent = current.dirty ? '还有未保存的修改' : '已保存'
    await refresh(current)
  } catch (error) {
    if (view === current) { current.dirty = true; status.textContent = error.message }
  } finally {
    current.saving = false
    if (view === current) syncForm()
  }
}

get('report-preview').onclick = async event => {
  const current = view
  if (!current.report || current.dirty || current.saving) return
  event.currentTarget.disabled = true
  get('report-error').textContent = ''
  try {
    const result = await call(current, { action: 'preview', id: current.report })
    await showRun(current, result.id, true)
    await refresh(current)
  } catch (error) {
    if (view === current) get('report-error').textContent = error.message
  } finally { if (view === current) syncForm() }
}

docForm.onsubmit = async event => {
  event.preventDefault()
  const current = view
  const submit = docForm.querySelector('[type=submit]')
  submit.disabled = true
  get('report-error').textContent = ''
  try {
    await call(current, { action: 'save-document', id: current.document, title: docField('title').value, body: docField('body').value })
    if (view === current) { docForm.hidden = true; await refresh(current) }
  } catch (error) {
    if (view === current) get('report-error').textContent = error.message
  } finally { submit.disabled = false }
}

setInterval(() => { if (view && visible()) void refresh(view) }, 3000)
