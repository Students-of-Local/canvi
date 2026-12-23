function placementNote(p) {
  if (!p.placement) return ''
  const { rotateDeg, moveMM } = p.placement
  return 'From the source file, rotate about the box center in X, Y, Z order (' + rotateDeg.join(', ') +
    '°), then move by (' + moveMM.join(', ') + ') mm along the assembly axes.'
}

function partNotes(model, p) {
  return [p.name, 'Quantity ' + (p.qty || 1), p.material, p.note, ...checkMachine(model.machine, [p]),
    'Preview size (mm) ' + p.size.map(x => +x.toPrecision(7)).join(' × '),
    p.cad ? 'Use the STEP file for exact nominal dimensions.' : 'STL units ' + (p.unit ?? model.unit ?? 'mm'),
    ...(model.tools || []), ...(model.before || []), ...(p.make || []), p.step, placementNote(p), ...(model.finish || [])].filter(Boolean).join('\n')
}

// A guide may start before any geometry exists, or include purchased parts
// that never appear in the scene. The player and text download use one order.
function buildGuide(model, parts, seek, download) {
  const $ = id => document.getElementById(id)
  const { tools = [], supplies, before = [] } = model
  const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text })
  const item = p => [p.qty || 1, '×', p.name, p.material, p.grams != null ? p.grams + ' g each' : '', p.note].filter(Boolean).join(' ')
  const lines = [...parts, ...supplies].map(item), list = $('list'), steps = [], text = []
  list.replaceChildren()
  const report = workshop(model, parts, $('workshop'), download)
  function group(name, count) {
    const box = element('details', ''), summary = element('summary', name)
    summary.append(element('small', count))
    box.append(summary)
    list.append(box)
    return box
  }
  if (tools.length) group('Tools', tools.length).append(element('p', tools.join('\n')))
  const buy = group('What to buy', lines.length), copy = element('button', 'Copy list'), source = element('textarea', '')
  source.readOnly = true
  source.value = lines.join('\n')
  source.setAttribute('aria-label', 'Shopping list')
  source.hidden = true
  copy.onclick = () => {
    source.hidden = false
    source.select()
    if (document.execCommand('copy')) { source.hidden = true; copy.textContent = 'Copied' }
    else copy.textContent = 'Select list to copy'
  }
  buy.append(copy, source, element('p', source.value))
  function add(name, actions, part = null) {
    if (!actions.length && part == null) return
    const box = group(name, actions.length + (actions.length === 1 ? ' step' : ' steps'))
    text.push('', name)
    if (part != null) {
      const p = parts[part], save = element('button', p.cad ? 'Download STEP' : 'Download STL')
      save.onclick = () => download(p.cad || p.file, p.cad ? p.stepBytes : p.bytes)
      const packet = element('button', 'Part ZIP')
      packet.onclick = () => download('part-' + (part + 1) + '.zip', partArchive(p, partNotes(model, p)))
      box.append(save, packet)
    }
    for (const [i, action] of actions.entries()) {
      const n = steps.length, label = (n + 1) + '. ' + action, button = element('button', label)
      button.onclick = () => seek((n + 1) * 100)
      box.append(button)
      steps.push({ action, button, box, part, assembly: name === 'Put it together' ? i : null })
      text.push(label)
    }
  }
  add('Before you start', before)
  parts.forEach((p, i) => { if (p.make?.length || p.cad || p.files?.length) add('Make ' + p.name, p.make || [], i) })
  add('Put it together', parts.map(p => [p.step || 'Add ' + p.name, placementNote(p)].filter(Boolean).join(' ')))
  add('Finish', model.finish || [])
  $('progress').max = steps.length * 100
  $('bill').onclick = () => download('build.txt', ['Tools', ...tools, '', 'Parts and supplies', ...lines, ...report, ...text].join('\n'))
  return steps
}
