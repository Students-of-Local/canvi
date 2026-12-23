// One temporary mesh per editing session. The manifest and the original
// vertices stay untouched until the user commits the preview.
function handEditor(part, draw, status, commit, cancel) {
  const $ = id => document.getElementById(id), svg = $('handles')
  const fields = [...$('axes').querySelectorAll('input')], unit = +$('units').value
  const original = part.placement || { moveMM: [0, 0, 0], rotateDeg: [0, 0, 0] }
  const buffer = new Float64Array(part.source.v.length)
  let preview = part, drag, frame, pivot, axes
  $('partName').textContent = part.name
  $('moveUnit').textContent = 'Move (' + $('units').selectedOptions[0].text + ')'
  function fill(placement) {
    const values = [...placement.moveMM.map(x => x / unit), ...placement.rotateDeg]
    fields.forEach((field, i) => { field.value = values[i] })
  }
  fill(original)
  function update() {
    cancelAnimationFrame(frame)
    const moveMM = fields.slice(0, 3).map((f, i) => f.valueAsNumber === original.moveMM[i] / unit ? original.moveMM[i] : f.valueAsNumber * unit)
    const rotateDeg = fields.slice(3).map(f => f.valueAsNumber)
    $('done').disabled = $('finish').disabled = true
    if (fields.some(f => !f.validity.valid)) return
    try {
      const placement = { moveMM, rotateDeg }
      preview = { ...placed(part.source, placement, buffer), placement }
      status('')
      draw()
      $('done').disabled = $('finish').disabled = false
      return placement
    } catch (e) { preview = part; status(e.message) }
  }
  $('axes').oninput = update
  $('cancel').onclick = cancel
  $('origin').onclick = () => { fill({ moveMM: [0, 0, 0], rotateDeg: [0, 0, 0] }); update() }
  $('done').disabled = $('finish').disabled = false
  $('done').onclick = $('finish').onclick = () => {
    const pose = update()
    if (!pose) return
    const same = (a, b) => a.every((x, i) => x === b[i])
    if (same(pose.moveMM, original.moveMM) && same(pose.rotateDeg, original.rotateDeg)) return cancel()
    commit(pose)
  }

  // Use the renderer's own projection, including zoom and device scale.
  // The arrows follow the world axes. Each arc occupies the gap between
  // the two other arrows, so it stays accessible when the view turns.
  function project(toScreen, ratio, scale) {
    const [x, y, depth] = toScreen(...preview.center)
    pivot = [x / ratio, y / ratio]
    const length = Math.min(106, svg.clientWidth * .21, svg.clientHeight * .2)
    const radius = length * .71, step = length * ratio / scale
    axes = [0, 1, 2].map(i => {
      const endpoint = preview.center.slice()
      endpoint[i] += step
      const [u, v, w] = toScreen(...endpoint)
      const dx = (u - x) / (ratio * step), dy = (v - y) / (ratio * step)
      return { dx, dy, angle: Math.atan2(dy, dx), sign: w < depth ? 1 : -1, visible: Math.hypot(u-x, v-y) > length * ratio * .05 }
    })
    const cos = Math.cos, sin = Math.sin, turn = 2 * Math.PI
    const handles = axes.map(({ angle, visible }, i) => {
      const color = 'var(--' + 'xyz'[i] + ')', axis = 'XYZ'[i]
      const start = axes[(i + 1) % 3].angle, end = axes[(i + 2) % 3].angle
      let gap = (end - start + turn) % turn
      if ((angle - start + turn) % turn < gap) gap -= turn
      const mid = start + gap / 2, half = Math.min(.37, Math.abs(gap) * .28)
      const point = t => [radius * cos(t), radius * sin(t)].join(' ')
      const arc = 'M' + point(mid - half) + ' A' + radius + ' ' + radius + ' 0 0 1 ' + point(mid + half)
      const group = n => '<g data-axis="' + n + '" fill="' + color + '"' + (drag?.index === n ? ' data-active' : '') + '>'
      // Only numeric projection results and fixed labels enter this SVG.
      return (visible ? group(i) + '<title>Move ' + axis + '</title><g transform="rotate(' + angle * 180 / Math.PI + ')">' +
        '<path d="M9 -2.5 H' + (length-16) + ' v-5 l16 7.5 -16 7.5 v-5 H9 Z"/>' +
        '<path d="M14 0 H' + length + '" stroke="transparent" stroke-width="22"/></g>' +
        '<text x="' + (length+12) * cos(angle) + '" y="' + (length+12) * sin(angle) + '">' + axis + '</text></g>' : '') +
        group(i + 3) + '<title>Rotate ' + axis + '</title><g fill="none" stroke-linecap="round">' +
        '<path d="' + arc + '" stroke-width="6"/><path d="' + arc + '" stroke="' + color + '" stroke-width="3"/>' +
        '<path d="' + arc + '" stroke="transparent" stroke-width="24"/></g>' +
        '<circle cx="' + radius * cos(mid) + '" cy="' + radius * sin(mid) + '" r="7"/></g>'
    })
    svg.innerHTML = '<g transform="translate(' + pivot.join(' ') + ')">' + handles.join('') +
      '<circle r="5" fill="white" stroke="#172536" stroke-width="2"/></g>'
  }

  svg.onpointerdown = e => {
    const handle = e.target.closest('[data-axis]')
    if (!handle || drag || e.button !== 0) return
    const index = +handle.dataset.axis, field = fields[index], axis = axes[index % 3]
    const rect = svg.getBoundingClientRect(), [x, y] = pivot
    const angle = m => Math.atan2(m.clientY - rect.top - y, m.clientX - rect.left - x)
    let last = angle(e), value = field.valueAsNumber || 0
    const initial = field.value
    drag = { index }
    svg.setPointerCapture(e.pointerId)
    svg.onpointermove = m => {
      if (m.pointerId !== e.pointerId) return
      if (index < 3) {
        const { dx, dy } = axis
        const distance = ((m.clientX - e.clientX) * dx + (m.clientY - e.clientY) * dy) / (dx * dx + dy * dy)
        field.value = +(+initial + distance / unit).toPrecision(7)
      } else {
        const next = angle(m), delta = next - last
        value += axis.sign * Math.atan2(Math.sin(delta), Math.cos(delta)) * 180 / Math.PI
        field.value = +value.toFixed(2)
        last = next
      }
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    svg.onpointerup = svg.onpointercancel = svg.onlostpointercapture = m => {
      if (!drag || m.pointerId !== e.pointerId) return
      if (m.type === 'pointercancel') field.value = initial
      svg.onpointermove = drag = null
      update()
    }
  }
  return {
    project, cache: {}, get preview() { return preview },
    close() {
      cancelAnimationFrame(frame)
      svg.replaceChildren()
      svg.onpointerdown = svg.onpointermove = svg.onpointerup = svg.onpointercancel = svg.onlostpointercapture = null
      $('axes').oninput = $('origin').onclick = $('cancel').onclick = $('finish').onclick = $('done').onclick = null
    },
  }
}
