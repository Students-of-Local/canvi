// Orthographic camera. Project the plate and the leads with the same transform.
// Keep the actual SVG sockets as hit targets, even when tilted or zoomed.
function boardView($, shape) {
  const { holes, strips } = breadboard
  const svg = $('boardMap'), plane = $('boardPlane'), layer = $('boardParts')
  const buttons = $('boardViews').querySelectorAll('[data-angle]')
  let mode = 'top', yaw = .29, tilt = .68, zoom = false, pan, drag, moved, frame
  let parts, active, selected, flat
  for (const ids of strips.values()) {
    const a = holes.get(ids[0]), b = holes.get(ids.at(-1))
    const line = { x1: a.x, y1: a.y, x2: b.x, y2: b.y }
    shape($('contacts'), 'line', line)
    shape($('contacts'), 'line', { ...line, class: 'shine' })
  }
  // Cross sections of the moulded housing below the contact plane.
  const sides = Array.from({ length: 12 }, () =>
    shape($('housing'), 'rect', { x: 6, y: 4, width: 588, height: 574, rx: 17 }))

  function draw() {
    frame = null
    const orbit = mode !== 'top'
    const angle = orbit ? yaw : 0, slope = orbit ? tilt : 0
    const c = Math.cos(angle), s = Math.sin(angle), k = Math.cos(slope), lift = Math.sin(slope)
    const dx = 300 - c * 300 + s * 294, dy = 294 - k * (s * 300 + c * 294) - lift * 20
    const project = ({ x, y }, z = 0) => [c * x - s * y + dx, k * (s * x + c * y) + dy - lift * z]
    const transform = depth => 'matrix(' + [c, k * s, -s, k * c, dx, dy + depth * lift].join(' ') + ')'
    plane.setAttribute('transform', transform(0))
    if (orbit) sides.forEach((el, i) => el.setAttribute('transform', transform((12 - i) * 3.8)))
    const span = orbit ? 612 * (Math.abs(s) + Math.abs(c)) : 600
    const size = zoom ? span / 2.4 : span
    const [x, y] = zoom ? pan ??= project(holes.get(selected)) : [300, 294]
    svg.setAttribute('viewBox', [x - size / 2, y - size * .49, size, size * .98].join(' '))
    layer.replaceChildren()
    if (!orbit) {
      for (const part of parts) flat(part, part === active)
      return
    }
    // Paint from the far edge towards the viewer. Wires and component bodies
    // rise out of the plate, with shadows projected onto the contact plane.
    const shadows = shape(layer, 'g', { opacity: .2, stroke: '#392615', 'stroke-width': 8 })
    const depth = p => project(holes.get(p.from))[1] + project(holes.get(p.to))[1]
    for (const p of parts.slice().sort((a, b) => depth(a) - depth(b))) {
      const a = holes.get(p.from), b = holes.get(p.to), wire = p.kind === 'jumper'
      const length = Math.hypot(a.x - b.x, a.y - b.y)
      const z = wire ? Math.min(100, 26 + length * .33) : 28
      const start = project(a), end = project(b), left = project(a, z), right = project(b, z)
      const g = shape(layer, 'g', { 'data-kind': p.kind, class: p === active ? 'active' : '' })
      const d = 'M' + start + (wire ? 'C' + left + ' ' + right + ' ' : 'L' + left + ' ' + right + ' ') + end
      shape(shadows, 'path', { d: 'M' + start + 'c' + [z * .23, z * .12] + ' ' +
        [end[0] - start[0] + z * .23, end[1] - start[1] + z * .12] + ' ' + [end[0] - start[0], end[1] - start[1]] })
      for (const [i, stroke] of (wire ? ['#8d3812', '#f5812e', '#ffbe79'] : ['#494b50', '#bcbfc3', '#fff']).entries()) {
        shape(g, 'path', { d, stroke, 'stroke-linejoin': 'round', 'stroke-width': (wire ? [11, 8, 2.5] : [6, 4, 1.5])[i],
          transform: i === 2 ? 'translate(-1 -1)' : '' })
      }
      if (wire) continue
      const mid = [(left[0] + right[0]) / 2, (left[1] + right[1]) / 2]
      const body = shape(g, 'g', { transform: 'translate(' + mid + ')' })
      const vx = right[0] - left[0], vy = right[1] - left[1]
      if (p.kind === 'resistor') {
        const barrel = shape(body, 'g', { transform: 'rotate(' + Math.atan2(vy, vx) * 180 / Math.PI + ') scale(' +
          Math.min(Math.hypot(vx, vy) / length, Math.hypot(vx, vy) / 65) + ' 1)' })
        shape(barrel, 'rect', { x: -28, y: -11, width: 56, height: 22, rx: 8, fill: 'url(#enamel)', stroke: '#806046' })
        for (const [i, fill] of ['#833e25', '#25201b', '#b32f20', '#b48c34'].entries()) {
          shape(barrel, 'rect', { x: [-20, -12, -4, 14][i], y: -11, width: 5, height: 22, fill })
        }
        shape(barrel, 'path', { d: 'M-23 -6H23', stroke: '#fff', opacity: .35, 'stroke-width': 3 })
      } else {
        const h = 24 * lift
        shape(body, 'ellipse', { rx: 21, ry: 19 * k, fill: '#92221e' })
        shape(body, 'path', { d: 'M-18 0v-' + h + 'a18 18 0 0 1 36 0V0a18 ' + 18 * k + ' 0 0 1 -36 0',
          fill: 'url(#lens)', stroke: '#991f20', 'stroke-width': 1.5 })
        shape(body, 'ellipse', { cx: -7, cy: -h - 6, rx: 5, ry: 3, fill: '#fff', opacity: .8 })
        for (const [i, point] of [start, end].entries()) {
          shape(g, 'text', { x: point[0], y: point[1] + 20, fill: '#90251a', 'font-size': 19, 'font-weight': 700,
            'text-anchor': 'middle' }, i ? '−' : '+')
        }
      }
    }
  }

  function angle(next) {
    mode = next
    pan = null
    svg.classList.toggle('inside', mode === 'inside')
    svg.classList.toggle('orbit', mode !== 'top')
    for (const b of buttons) b.ariaPressed = b.dataset.angle === mode
    draw()
  }
  for (const b of buttons) b.onclick = () => {
    if (mode === b.dataset.angle) { yaw = .29; tilt = .68 }
    angle(b.dataset.angle)
  }
  $('boardZoom').onclick = () => {
    zoom = !zoom
    svg.classList.toggle('zoomed', zoom)
    $('boardZoom').ariaPressed = zoom
    $('boardZoom').ariaLabel = zoom ? 'Fit breadboard' : 'Zoom in on selected hole'
    $('zoomPlus').setAttribute('visibility', zoom ? 'hidden' : 'visible')
    pan = null
    draw()
  }
  svg.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return
    moved = false
    if (mode === 'top' && !zoom) return
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw, tilt, pan }
  })
  svg.addEventListener('pointermove', e => {
    if (drag?.id !== e.pointerId) return
    const x = e.clientX - drag.x, y = e.clientY - drag.y
    if (!moved && Math.hypot(x, y) < 5) return
    if (!moved) svg.setPointerCapture(e.pointerId)
    moved = true
    if (zoom) {
      const scale = svg.getScreenCTM().a
      pan = drag.pan.map((n, i) => Math.max(0, Math.min(600, n - (i ? y : x) / scale)))
    } else {
      yaw = drag.yaw + x * .009
      tilt = Math.max(.15, Math.min(1.18, drag.tilt + y * .008))
    }
    frame ??= requestAnimationFrame(draw)
  })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    svg.addEventListener(type, e => { if (drag?.id === e.pointerId) drag = null })
  }
  return {
    dragged: event => moved && event.detail !== 0,
    update(visible, focus, id, component) {
      if (zoom && id !== selected) pan = null
      parts = visible
      active = focus
      selected = id
      flat = component
      draw()
    }
  }
}
