import { typePresets } from './typography.mjs'

export function createSettingsPanel({get, api, defaults, preview, onAgents, onSaved}) {
  const dialog = get('agent-dialog')
  const tabs = [...dialog.querySelectorAll('[data-settings-tab]')]
  const forms = [...dialog.querySelectorAll('.settings-content > form')]
  const builtIn = { ...defaults, ...typePresets.relay, defaultMode:'review', collapseSteps:false,
    reworkLimit:2, stepTimeout:0, parallelLimit:0 }
  const fields = { 'settings-default-mode':'defaultMode', 'settings-collapse-steps':'collapseSteps',
    'settings-rework-limit':'reworkLimit' }
  const key = el => fields[el.id] ?? el.id.slice(5)
  const inputs = form => [...form.querySelectorAll('select:not(#type-preset)')]
  const initial = name => name.startsWith('access_') ? 'task' : builtIn[name]
  const typed = el => {
    const type = typeof initial(key(el))
    return type==='number' ? Number(el.value) : type==='boolean' ? el.value==='true' : el.value
  }
  const picker=get('settings-scope'), search=get('settings-search')
  let version=0, data, project, saving=false
  const changes=new Map()
  const status=form=>form.querySelector('[role=status]')
  const effective=name=>data.values[name] ?? initial(name)
  const isLocal=name=>Object.hasOwn(data.local,name)
  const base=name=>data.base[name] ?? initial(name)
  function stamp(form) {
    const dirty=changes.get(form)
    status(form).textContent=dirty.size?'尚未保存':''
    for (const input of inputs(form)) {
      const name=key(input)
      const marker=get('origin-'+name)
      if (!marker) continue
      const custom=dirty.has(name) ? dirty.get(name)!==null : isLocal(name)
      marker.hidden=!data.project
      marker.disabled=!custom
      marker.textContent=custom?'项目 · 还原':'沿用全局'
      const value=Array.from(input.options).find(o=>o.value===String(base(name)))?.textContent
      marker.title='全局默认 · '+value
      marker.setAttribute('aria-label',input.closest('label').querySelector('span').firstChild.textContent+' · '+marker.textContent)
    }
    if(form.id==='settings-appearance') {
      const local=inputs(form).filter(el=>isLocal(key(el))).length
      get('type-source').textContent=data.project ? (local ? '已单独设置 '+local+' 项' : '沿用全局排版') : ''
      preview()
    }
  }
  function fill(form) {
    changes.set(form,new Map())
    for(const el of inputs(form))el.value=String(effective(key(el)))
    form.querySelector('[data-reset]').textContent=data.project?'本页沿用全局':'本页恢复默认'
    stamp(form)
  }
  function reset(form,controls) {
    for(const el of controls) {
      const name=key(el)
      el.value=String(data.project ? base(name) : initial(name))
      changes.get(form).set(name,data.project?null:initial(name))
    }
    stamp(form)
  }
  function lock(value) {
    picker.disabled=value
    for(const form of forms) form.inert=value
  }
  for (const form of forms) {
    changes.set(form,new Map())
    if (form.id==='settings-appearance') {
      const tip=document.createElement('small')
      tip.id='type-source'
      form.querySelector('.type-settings').after(tip)
    }
    for (const input of inputs(form)) {
      const row=input.closest('.preference-row')
      if(!row) continue
      const wrap=document.createElement('div')
      wrap.className='scope-row'
      row.before(wrap)
      const marker=document.createElement('button')
      marker.type='button'
      marker.className='origin-button'
      marker.id='origin-'+key(input)
      marker.onclick=()=>reset(form,[input])
      wrap.append(row,marker)
    }
    form.onchange=event=>{
      if(!data || event.target.tagName!=='SELECT')return
      const group=event.target.id==='type-preset'?inputs(form):[event.target]
      for (const input of group) {
        const name=key(input),value=typed(input)
        if(value===effective(name) && (!data.project || isLocal(name)))changes.get(form).delete(name)
        else changes.get(form).set(name,value)
      }
      stamp(form)
    }
    form.querySelector('[data-reset]').onclick=()=>reset(form,inputs(form))
    form.onsubmit=async event=>{
      event.preventDefault()
      if(saving||!data)return
      const edits=Object.fromEntries(changes.get(form))
      if(!Object.keys(edits).length){status(form).textContent='没有改动';return}
      saving=true
      lock(true)
      const request=version
      try {
        const saved=await api('settings',{project:data.project,changes:edits})
        if(request===version){
          data=saved
          fill(form)
          status(form).textContent='已保存'
        }
        await onSaved()
      } catch(e){status(form).textContent=e.message}
      finally{saving=false;lock(false)}
    }
  }
  function show(id) {
    const selected=tabs.find(t=>t.dataset.settingsTab===id)
    for (const tab of tabs) {
      tab.setAttribute('aria-pressed',String(tab===selected))
      get(tab.getAttribute('aria-controls')).hidden=tab!==selected
    }
    get('settings-heading').textContent=selected?.textContent??'没有匹配的设置'
    get('settings-origin').textContent=!selected?'试试搜索「模型」「快捷键」或「返工」。':
      id==='system'?'本机管理 · 个人偏好跨项目共享。':
      data?.project ? '仅修改当前项目，未单独设置的选项沿用全局。' : '适用于所有未单独设置的项目。'
    get('settings-project-kit').hidden=!project
    get('agent-more').open=false
    get('agent-more').hidden=id!=='agents'
    dialog.querySelector('.settings-content').scrollTop=0
    if(id==='agents'&&data)return onAgents()
  }
  const active=()=>tabs.find(t=>t.getAttribute('aria-pressed')==='true')?.dataset.settingsTab
  for(const tab of tabs)tab.onclick=()=>show(tab.dataset.settingsTab)
  search.oninput=()=>{
    const query=search.value.trim().toLowerCase().split(/\s+/)
    for(const tab of tabs) {
      const text=(tab.textContent+tab.dataset.keywords).toLowerCase()
      tab.hidden=!query.every(word=>text.includes(word))
    }
    show(tabs.find(t=>!t.hidden)?.dataset.settingsTab ?? '')
  }
  async function load(id) {
    const request=++version
    data=null
    lock(true)
    get('settings-load').textContent='正在读取设置…'
    dialog.querySelector('.settings-content').classList.add('loading')
    show(id)
    try {
      const view=await api(picker.value?'settings?project='+picker.value:'settings?scope=global')
      if(request!==version)return
      data=view
      forms.forEach(fill)
      get('settings-load').textContent=''
      dialog.querySelector('.settings-content').classList.remove('loading')
      await show(active()??'')
    } catch(e){if(request===version)get('settings-load').textContent='读取设置失败。'+e.message}
    finally{if(request===version)lock(false)}
  }
  picker.onchange=()=>{
    if(data && [...changes.values()].some(items=>items.size)&&!confirm('切换范围会放弃尚未保存的更改，继续吗？')){
      picker.value=data.project??''
      return
    }
    return load(active()??'general')
  }
  return {
    show,
    open(tab,item,title){
      project=item
      search.value=''
      tabs.forEach(t=>t.hidden=false)
      picker.replaceChildren(new Option('全局默认',''))
      if(item)picker.add(new Option('当前项目 · '+title,item.id))
      picker.value=item?.id??''
      return load(tab)
    },
    async globalAgentDetails(){
      if(saving || !data?.project)return
      picker.value=''
      await picker.onchange()
      if(!data || data.project || !dialog.open || active()!=='agents')return
      const advanced=get('agent-advanced')
      if(advanced){
        advanced.open=true
        advanced.querySelector('summary').focus()
      }
    },
    isSaving:()=>saving,
  }
}
