// Shared by the preference validator and the desktop settings form.
const sans = ['Segoe UI', 'Segoe UI Variable Text', 'Microsoft YaHei', 'Arial']
const codeFonts = {
  Consolas: ['Consolas', 'Microsoft YaHei'],
  'Consolas-NSimSun': ['Consolas', 'NSimSun'],
  'Cascadia Mono': ['Cascadia Mono', 'NSimSun'],
  'Courier New': ['Courier New', 'Microsoft YaHei'],
}
const fontLabels = { 'Microsoft YaHei': '微软雅黑', NSimSun: '新宋体' }
export const typeOptions = {
  uiFont: sans, uiSize: [13, 14, 15, 16],
  chatFont: [...sans, 'Georgia'], chatSize: [12, 13, 14, 15, 16, 18],
  codeFont: Object.keys(codeFonts), codeSize: [11, 12, 13, 14, 15, 16, 18],
}

// Keep the optional desktop presets independent of changes to Relay's defaults.
const compact = {
  uiFont: 'Segoe UI', uiSize: 14,
  chatFont: 'Segoe UI', chatSize: 14,
  codeFont: 'Consolas', codeSize: 13,
}
export const typePresets = {
  relay: { ...compact, uiSize: 15, chatSize: 16, codeSize: 14 },
  codex: { ...compact, codeFont: 'Consolas-NSimSun', codeSize: 12 },
  claude: { ...compact, uiFont: 'Segoe UI Variable Text', chatFont: 'Georgia', chatSize: 15, codeFont: 'Cascadia Mono' },
  dsh: { ...compact, codeSize: 11 },
}

export function matchingPreset(settings) {
  return Object.keys(typePresets).find(name =>
    Object.entries(typePresets[name]).every(([key, value]) => settings[key] === value)
  ) ?? 'custom'
}

export function applyTypography(target, settings) {
  const textStack = name => {
    const chinese = name === 'Segoe UI Variable Text' ? 'Microsoft YaHei UI' : 'Microsoft YaHei'
    return '"' + name + '", "' + chinese + '", "Noto Sans SC", system-ui, sans-serif'
  }
  const [latin, chinese] = codeFonts[settings.codeFont]
  const { style } = target
  style.setProperty('--font-text', textStack(settings.uiFont))
  style.setProperty('--font-chat', textStack(settings.chatFont))
  style.setProperty('--title-size', (settings.uiSize + (settings.uiSize >= 15 ? 3 : 2)) + 'px')
  style.setProperty('--font-code', '"' + latin + '", "' + chinese + '", Consolas, "Microsoft YaHei", ui-monospace, monospace')
  for (const role of ['ui', 'chat', 'code']) {
    style.setProperty('--' + role + '-size', settings[role + 'Size'] + 'px')
  }
}

export function setupTypography(form) {
  const preset = form.querySelector('#type-preset')
  const preview = form.querySelector('#type-preview')
  const control = key => form.querySelector('#pref-' + key)
  function refresh() {
    const draft = {}
    for (const key of Object.keys(typeOptions)) {
      const value = control(key).value
      draft[key] = typeof typePresets.relay[key] === 'number' ? Number(value) : value
    }
    preset.value = matchingPreset(draft)
    applyTypography(preview, draft)
  }
  for (const [key, options] of Object.entries(typeOptions)) {
    const select = control(key)
    for (const value of options) {
      const label = key === 'codeFont'
        ? codeFonts[value].map(name => fontLabels[name] ?? name).join(' / ')
        : fontLabels[value] ?? value
      select.add(new Option(typeof value === 'number' ? value + ' px' : label, value))
    }
    select.onchange = refresh
  }
  preset.onchange = () => {
    for (const [key, value] of Object.entries(typePresets[preset.value])) control(key).value = value
    refresh()
  }
  return refresh
}
