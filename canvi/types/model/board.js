function boardEditor($, can, save, reload, status) {
  const { holes, strips, rows, names, trace } = breadboard
  const svg = $('boardMap'), sockets = new Map(), tools = $('boardTools').querySelectorAll('[data-tool]')
  let saved = [], parts = [], selected = 'C4', first, step = 0, tool = 'trace'
  function shape(parent, tag, attrs, text) {
    const el = document.createElementNS(svg.namespaceURI, tag)
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    if (text != null) el.textContent = text
    parent.append(el)
    return el
  }
  // The transparent square gives the whole pitch to the hole, including on touch.
  for (const [id, { x, y, i, n, rail }] of holes) {
    const row = rows[i]
    if (n === 1) for (const edge of [25, 575]) {
      shape($('boardFace'), 'text', { x: edge, y, class: rail ? row[1] === '+' ? 'plus' : 'minus' : '' }, rail ? row[1] : row)
    }
    if (row === 'A') for (const edge of [106, 482]) shape($('boardFace'), 'text', { x, y: edge }, n)
    const socket = shape($('boardHoles'), 'g', { transform: 'translate(' + x + ' ' + y + ')', role: 'button',
      'aria-label': id, 'data-hole': id, tabindex: -1 })
    shape(socket, 'rect', { x: -16, y: -16, width: 32, height: 32, fill: 'transparent' })
    shape(socket, 'rect', { x: -8, y: -8, width: 16, height: 16, rx: 4, class: 'rim' })
    shape(socket, 'circle', { r: 5, class: 'well' })
    sockets.set(id, socket)
  }
  const view = boardView($, shape)
  function component({ kind, from, to }, active) {
    const a = holes.get(from), b = holes.get(to), dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy)
    const g = shape($('boardParts'), 'g', {
      transform: 'translate(' + a.x + ' ' + a.y + ') rotate(' + Math.atan2(dy, dx) * 180 / Math.PI + ')',
      class: active ? 'active' : '', 'data-kind': kind
    })
    const wire = kind === 'jumper', color = wire ? '#d05b17' : '#777979'
    const bend = wire ? -Math.min(length * .3, 32) : 0
    const d = 'M0 0 Q' + length / 2 + ' ' + bend + ' ' + length + ' 0'
    shape(g, 'path', { d, stroke: wire ? '#8d3409' : '#494d4f', 'stroke-width': wire ? 9 : 5 })
    shape(g, 'path', { d, stroke: wire ? '#f78d3e' : '#c5c8c9', 'stroke-width': wire ? 6 : 3 })
    if (!wire) {
      const size = Math.min(1, (length - 12) / 40)
      const body = shape(g, 'g', { transform: 'translate(' + length / 2 + ' 0) scale(' + size + ' 1)' })
      if (kind === 'resistor') {
        shape(body, 'rect', { x: -20, y: -9, width: 40, height: 18, rx: 6, fill: '#efce92', stroke: '#8c7147', 'stroke-width': 2 })
        for (const [i, fill] of ['#8e4826', '#25201b', '#b32f20', '#b48c34'].entries()) {
          shape(body, 'rect', { x: [-14, -8, -2, 10][i], y: -9, width: 4, height: 18, fill })
        }
      } else {
        shape(body, 'circle', { r: 13, fill: '#eb4747', stroke: '#9a2929', 'stroke-width': 3 })
        shape(body, 'path', { d: 'M-9 0h8M-5 -4v8M3 0h7', stroke: '#fff', 'stroke-width': 2 })
      }
    }
    for (const cx of [0, length]) shape(g, 'circle', { cx, r: 5, fill: color, stroke: '#fff', 'stroke-width': 2 })
  }
  const dirty = () => parts.length !== saved.length || parts.some((p, i) => p !== saved[i])
  function paint(warning) {
    const visible = step ? parts.slice(0, step) : parts, last = visible.at(-1)
    const net = trace(visible, selected), { strip, rail } = holes.get(selected)
    const group = strips.get(strip), range = group[0] + ' to ' + group.at(-1)
    const placed = visible.find(p => p.from === selected || p.to === selected)
    $('boardLinks').replaceChildren()
    for (const ids of strips.values()) if (net.has(ids[0])) {
      const a = holes.get(ids[0]), b = holes.get(ids.at(-1))
      shape($('boardLinks'), 'line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y })
    }
    for (const [id, el] of sockets) {
      el.classList.toggle('linked', net.has(id))
      el.setAttribute('aria-pressed', id === selected)
      el.setAttribute('tabindex', id === selected ? 0 : -1)
    }
    view.update(visible, step ? last : placed, selected, component)
    for (const b of tools) b.ariaPressed = b.dataset.tool === tool
    $('boardPlace').hidden = !can || !!step
    $('boardUndo').hidden = !parts.length && !first
    $('boardExample').hidden = !$('boardUndo').hidden || tool !== 'trace'
    $('boardSteps').hidden = !parts.length || !!step
    $('boardReplay').hidden = !step
    $('boardBack').disabled = step <= 1
    $('boardForward').disabled = step === parts.length
    $('boardSave').disabled = !dirty()
    $('boardDiscard').hidden = !dirty()
    let title = selected + ' · ' + net.size + ' connected holes'
    let hint = range + ' share a strip. ' + (rail ? 'The rail splits between 8 and 9.' : 'The center gap separates E from F.')
    if (net.size > group.length) hint = 'Jumpers link the highlighted strips. Crossing wires only connect at their ends.'
    if (placed && placed.kind !== 'jumper') {
      hint = names[placed.kind] + ' from ' + placed.from + ' to ' + placed.to + '. ' +
        (net.has(placed.from) && net.has(placed.to) ? 'Both leads share a connection, bypassing this part.' : 'The leads are on separate connections.')
    }
    if (step) {
      title = 'Step ' + step + ' of ' + parts.length + ' · ' + names[last.kind]
      const ends = last.from + ' and ' + last.to, a = holes.get(last.from), b = holes.get(last.to)
      if (last.kind === 'led') hint = 'Place the anode (+) at ' + last.from + ' and cathode (−) at ' + last.to + '.'
      else if (last.kind === 'resistor') {
        hint = 'Fit the leads at ' + ends + '. ' + (trace(visible, last.from).has(last.to) ? 'This connection bypasses the resistor.' : 'The two strips stay separate.')
      } else {
        hint = 'Join ' + ends + '. '
        if (a.rail || b.rail) hint += 'Each rail has a break between 8 and 9.'
        else if ((a.i < 7) !== (b.i < 7)) hint += 'The wire bridges the center gap.'
        else hint += a.strip === b.strip ? 'These holes already share a strip.' : 'The wire links these strips.'
      }
    } else if (tool !== 'trace') {
      title = names[tool] + (first ? ' · ' + first : '')
      hint = tool === 'led' ? first ? 'Choose a hole for the cathode (−).' : 'Choose a hole for the anode (+).' :
        first ? 'Choose the second hole. Tap the first again to cancel.' : 'Choose the first hole.'
    }
    $('boardTitle').textContent = title
    $('boardHint').textContent = warning || hint
  }
  function setTool(next) {
    tool = next
    first = null
    step = 0
    paint()
  }
  function choose(id) {
    if (!id) return
    if (tool !== 'trace') {
      if (id === first) return setTool('trace')
      if (parts.some(p => p.from === id || p.to === id)) return paint(id + ' is occupied. Choose a free hole.')
      selected = id
      if (!first) { first = id; return paint() }
      parts.push({ kind: tool, from: first, to: id })
      setTool('trace')
    } else { selected = id; paint() }
  }
  // A browser may suppress the first synthesized click after a touch drag.
  // Commit one placement on release. Keep non-pointer clicks for assistive tech.
  const socket = e => e.target.closest('[data-hole]')?.dataset.hole
  let pressed
  svg.onpointerdown = e => { if (e.isPrimary) pressed = e.button === 0 && socket(e) }
  svg.onpointerup = e => {
    if (e.isPrimary && e.button === 0 && pressed && pressed === socket(e) && !view.dragged()) choose(pressed)
  }
  svg.onclick = e => { if (e.detail === 0) choose(socket(e)) }
  svg.onkeydown = e => {
    const id = e.target.dataset.hole
    if (!id) return
    if (['Enter', ' '].includes(e.key)) { e.preventDefault(); return choose(id) }
    const shift = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key]
    if (!shift) return
    e.preventDefault()
    const { i, n } = holes.get(id)
    sockets.get(rows[i + shift[0]] + (n + shift[1]))?.focus()
  }
  for (const b of tools) b.onclick = () => setTool(b.dataset.tool)
  $('boardUndo').onclick = () => {
    if (!first) selected = parts.pop().from
    setTool('trace')
  }
  function seek(n) {
    tool = 'trace'
    first = null
    step = n
    if (step) selected = parts[step - 1].from
    paint()
  }
  $('boardExample').onclick = () => {
    parts = [
      { kind: 'jumper', from: 'E4', to: 'F4' },
      { kind: 'jumper', from: 'T+4', to: 'A4' },
      { kind: 'resistor', from: 'H4', to: 'H10' },
      { kind: 'led', from: 'F10', to: 'F13' },
      { kind: 'jumper', from: 'J13', to: 'B-13' }
    ]
    seek(1)
  }
  $('boardSteps').onclick = () => seek(1)
  $('boardBack').onclick = () => seek(step - 1)
  $('boardForward').onclick = () => seek(step + 1)
  $('boardEnd').onclick = () => seek(0)
  $('boardSave').onclick = () => save(parts.slice())
  $('boardDiscard').onclick = () => { load(saved); status(''); reload() }
  function load(layout = []) {
    saved = layout
    parts = layout.slice()
    if (!parts.length) selected = 'C4'
    setTool('trace')
  }
  return { dirty, load }
}
