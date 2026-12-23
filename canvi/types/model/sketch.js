// Sketch coordinates and the generated STL are always in mm. Only the
// dimension fields and the ruler readout use the viewer's display units.
function sketchEditor(camera, draw, status, add, cancel) {
  const $ = id => document.getElementById(id), svg = $('sheet'), tools = [...$('tools').children]
  const unit = +$('units').value, suffix = $('units').selectedOptions[0].text
  const inputs = [...$('sizing').querySelectorAll('input')]
  const labels = [['Width', 'Depth', 'Height'], ['Diameter', '', 'Height'], ['Length', '', 'Thickness'], []]
  const hints = ['Drag opposite corners', 'Drag from the center to the rim', 'Drag along the centerline', 'Drag between two surfaces or points on the floor']
  const [line, a, b] = svg.children
  const distance = (p, q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)
  const display = x => +(x / unit).toPrecision(7)
  let tool, pointAt, start, angle, preview, frame, pointer, measurement
  function choose(i) {
    tool = i
    tools.forEach((button, j) => { button.ariaPressed = i === j })
    inputs.forEach((input, j) => {
      const label = labels[i][j]
      input.parentNode.hidden = !label
      input.previousElementSibling.textContent = label || ''
      input.value = j === 2 ? display(camera.span / 20) : ''
    })
    start = { x: camera.center[0], y: camera.center[1], z: camera.floor }
    angle = 0
    preview = measurement = null
    $('readout').textContent = hints[i] + (i === 3 ? '' : ' on the floor or enter dimensions (' + suffix + ')')
    $('sizing').hidden = $('create').hidden = i === 3
    $('create').disabled = true
    $('discard').textContent = i === 3 ? 'Done' : 'Cancel'
    line.style.display = a.style.display = b.style.display = 'none'
    status('')
  }
  function update() {
    cancelAnimationFrame(frame)
    if (tool === 3) return
    const [w, d, h] = inputs.map(f => f.valueAsNumber * unit)
    const { x, y, z } = start
    preview = null
    const valid = n => n > 0 && n <= 1e9
    if (!valid(w) || !valid(h) || tool === 0 && !valid(d)) {
      status('Use positive dimensions up to 1,000,000,000 mm.')
    } else {
      // Keep manufacturing files flat and the bar's span along source X,
      // even for a diagonal drag. Placement carries the assembly position.
      const circle = tool === 1, bar = tool === 2, depth = bar ? h : d
      const outline = circle ? Array.from({ length: 64 }, (_, i) => {
        const t = i * Math.PI / 32
        return [w / 2 * Math.cos(t), w / 2 * Math.sin(t)]
      }) : [[0,0], [w,0], [w,depth], [0,depth]]
      const placement = { moveMM: [x, y, z], rotateDeg: [0, 0, 0] }
      if (bar) {
        placement.rotateDeg[2] = angle * 180 / Math.PI
        placement.moveMM = [x + (Math.cos(angle)-1) * w / 2, y + Math.sin(angle) * w / 2 - h / 2, z]
      }
      try {
        const shape = extrude(tools[tool].textContent, outline, 0, h)
        const center = circle ? [0, 0, h/2] : [w/2, depth/2, h/2]
        preview = { ...placed({ ...shape, center }, placement), placement, axis: bar ? [1, 0, 0] : undefined }
        status('')
      } catch (e) { status(e.message) }
    }
    $('create').disabled = !preview
    draw()
  }
  tools.forEach((button, i) => { button.onclick = () => { choose(i); draw() } })
  $('sizing').oninput = update
  $('discard').onclick = cancel
  $('create').onclick = () => {
    try { if (preview) add(preview.file()) }
    catch (e) { status(e.message) }
  }
  function endpoint(i, x, y) {
    const marker = i === 1 ? a : b
    line.setAttribute('x' + i, x)
    line.setAttribute('y' + i, y)
    marker.setAttribute('cx', x)
    marker.setAttribute('cy', y)
  }
  svg.onpointerdown = e => {
    if (pointer != null || e.button !== 0) return
    const rect = svg.getBoundingClientRect(), measure = tool === 3
    const point = m => pointAt(m.clientX - rect.left, m.clientY - rect.top, measure)
    const first = point(e)
    pointer = e.pointerId
    svg.setPointerCapture(pointer)
    if (measure) {
      line.style.display = a.style.display = b.style.display = ''
      endpoint(1, e.clientX - rect.left, e.clientY - rect.top)
      endpoint(2, e.clientX - rect.left, e.clientY - rect.top)
    }
    const drag = m => {
      if (m.pointerId !== pointer) return
      const last = point(m)
      if (measure) {
        measurement = [first, last]
        endpoint(2, m.clientX - rect.left, m.clientY - rect.top)
        $('readout').textContent = (first.hit ? 'Surface' : 'Floor') + ' to ' + (last.hit ? 'surface' : 'floor') +
          ' · ≈ ' + display(distance(first, last)) + ' ' + suffix
        return
      }
      start = first
      if (tool === 0) {
        start = { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), z: camera.floor }
        inputs[0].value = display(Math.abs(last.x - first.x))
        inputs[1].value = display(Math.abs(last.y - first.y))
      } else {
        inputs[0].value = display(distance(first, last) * (tool === 1 ? 2 : 1))
        angle = Math.atan2(last.y - first.y, last.x - first.x)
      }
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    svg.onpointermove = drag
    svg.onpointerup = m => { drag(m); if (m.pointerId === pointer && !measure) update() }
    svg.onlostpointercapture = m => {
      if (m.pointerId === pointer) {
        pointer = null
        svg.onpointermove = svg.onpointerup = null
      }
    }
  }
  choose(0)
  return {
    sketch: true, cache: {}, get preview() { return preview },
    project(toScreen, ratio, scale, unproject) {
      pointAt = unproject
      measurement?.forEach((p, i) => {
        const [x, y] = toScreen(p.x, p.y, p.z)
        endpoint(i + 1, x / ratio, y / ratio)
      })
    },
    close() {
      cancelAnimationFrame(frame)
      svg.onpointerdown = svg.onpointermove = svg.onpointerup = svg.onlostpointercapture = null
      $('sizing').oninput = $('discard').onclick = $('create').onclick = null
      tools.forEach(button => { button.onclick = null })
    },
  }
}
