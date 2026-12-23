// What-if controls belong to this viewer. Only the published study is
// restored on a part or revision change. Orbiting reuses the solved field.
function loadPanel($, draw, download) {
  const fields = ['modulus', 'youngGPa', 'inertia', 'strength', 'limit', 'required']
  const fmt = n => +n.toPrecision(5)
  let part, solved, dirty
  function change() { dirty = true; draw() }
  function rows() {
    return [...$('forces').children].map(row => {
      const [name, kind, force, at] = row.querySelectorAll('input,select')
      return { name, kind, force, at, row }
    })
  }
  function sync() {
    const list = rows()
    list.forEach(({ kind, force, at, row }, i) => {
      force.id = i ? '' : 'force'
      at.parentElement.hidden = kind.value === 'uniform'
      row.querySelector('button').disabled = list.length === 1
    })
    $('addForce').disabled = list.length >= 12
  }
  function add(load) {
    const row = $('forceRow').content.firstElementChild.cloneNode(true)
    const [name, kind, force, at] = row.querySelectorAll('input,select')
    name.value = load.name
    force.value = load.force
    kind.value = load.at === 'uniform' ? 'uniform' : 'point'
    at.value = load.at === 'uniform' ? 50 : load.at * 100
    row.querySelector('button').onclick = () => { row.remove(); sync(); change() }
    $('forces').append(row)
    sync()
  }
  function restore() {
    const spec = part.study || {}
    $('support').value = spec.support || 'simple'
    for (const key of fields) $(key).value = spec[key] ?? ''
    $('factor').value = 100
    $('peak').ariaPressed = 'false'
    $('amplify').checked = true
    $('forces').replaceChildren()
    for (const load of spec.loads || [{ name: 'Load 1', force: 100, at: .5 }]) add(load)
    dirty = true
  }
  $('addForce').onclick = () => { add({ name: 'Load ' + (rows().length + 1), at: 'uniform', force: 100 }); change() }
  $('restoreStudy').onclick = () => { restore(); draw() }
  $('peak').onclick = () => { $('peak').ariaPressed = $('peak').ariaPressed !== 'true'; draw() }
  $('factor').oninput = change
  $('load').addEventListener('input', () => { sync(); change() }, true)
  function jump(id) {
    $('load').closest('aside').hidden = false
    $(id).focus({ preventScroll: true })
    $(id).scrollIntoView({ block: 'center' })
  }
  $('loadInputs').onclick = () => jump('support')
  $('sectionInputs').onclick = () => jump('modulus')

  function metric(title, value, detail, over) {
    const box = document.createElement('div')
    for (const [tag, text] of [['span', title], ['b', value], ['small', detail]]) {
      const node = document.createElement(tag)
      node.textContent = text
      if (over && tag === 'b') node.className = 'over'
      box.append(node)
    }
    $('metrics').append(box)
  }
  function solve() {
    const loads = rows().map(({ name, kind, force, at }) => ({
      name: name.value, force: force.valueAsNumber, at: kind.value === 'uniform' ? 'uniform' : at.valueAsNumber / 100
    }))
    const spec = { loads, support: $('support').value }
    for (const key of fields) if ($(key).value || $(key).validity.badInput) spec[key] = $(key).valueAsNumber
    const span = part.length, scale = $('factor').valueAsNumber / 100
    const result = beamStudy(span, spec, scale)
    $('metrics').replaceChildren()
    $('percent').textContent = $('factor').value + '%'
    $('samples').disabled = !result
    $('metrics').hidden = $('load').querySelector('.scale').hidden = !result
    $('peak').disabled = !result?.peak.moment
    $('profile').hidden = $('magnify').hidden = !result?.sag.bend
    $('math').textContent = ''
    $('result').textContent = 'Span ' + +span.toPrecision(6) + ' mm along ' +
      (part.axis ? '[' + part.axis.join(', ') + ']' : 'XYZ'[part.size.indexOf(Math.max(...part.size))]) + ' · '
    if (!result) {
      $('result').textContent += 'Enter a positive value for each load and property, name each load and use positions from 0 to 100%.'
      $('samples').onclick = null
      return
    }
    const { peak, sag, left, right, samples, factor, multiplier } = result
    const { limit, required, strength } = spec
    const where = row => fmt(row.t * span) + ' mm from A'
    const stress = peak.stress !== undefined
    const channel = stress ? 'stress' : 'moment', units = stress ? ' MPa' : ' N·mm'
    $('result').textContent += '0 (blue) to ' + fmt(peak[channel]) + units + ' (red)'
    metric(stress ? 'Peak stress' : 'Peak moment', fmt(peak[channel]) + units,
      stress ? strength ? 'Limit ' + strength + ' MPa' : 'Add strength for factor' : 'Add Z for stress', peak.stress > strength)
    metric('Deflection', sag.bend == null ? '—' : fmt(sag.bend) + ' mm',
      sag.bend == null ? 'Enter E and I' : limit ? 'Limit ' + limit + ' mm' : where(sag), sag.bend > limit)
    metric('Safety factor', factor ? fmt(factor) : '—', required ? 'Target ' + required : 'Strength / stress', factor < required)
    metric('Load multiplier', multiplier ? fmt(multiplier) + '×' : '—', multiplier ? 'To first set target' : 'Set target and inputs', multiplier < 1)
    const reactions = spec.support === 'simple' ? 'A carries ' + fmt(left) + ' N and B carries ' + fmt(right) + ' N.'
      : 'A carries ' + fmt(left) + ' N and resists ' + fmt(peak.moment) + ' N·mm.'
    $('math').textContent = reactions + ' Peak bending moment is ' + fmt(peak.moment) + ' N·mm at ' + where(peak) +
      '. Stress divides this moment by Z. Deflection sums elastic curves at 201 stations and load points' +
      (sag.bend ? ', peaking at ' + where(sag) : '') + '. The multiplier scales all current loads together using only targets with complete inputs.'
    $('samples').onclick = () => download('beam.csv', ['distance_mm,moment_magnitude_Nmm,stress_MPa,deflection_mm',
      ...samples.map(r => [r.t * span, r.moment, r.stress, r.bend].join(','))].join('\n'))
    if (sag.bend) profile(samples, span, sag.bend)
    const field = new Float32Array(201)
    for (const r of samples) {
      const i = Math.round(r.t * 200)
      if (peak.moment) field[i] = Math.max(field[i], r.moment / peak.moment)
    }
    return { field, annotate: (g, project, ratio) => markers(g, project, ratio, part.ends, spec, scale, peak, channel, units) }
  }

  // A separate side elevation avoids warping triangles or implying that
  // the rendered assembly itself has been analyzed.
  function profile(samples, span, max) {
    const canvas = $('profile'), g = canvas.getContext('2d')
    const gain = $('amplify').checked ? Math.min(1e9, Math.max(1, .17 * span / max)) : 1
    const k = Math.min(560 / span, 104 / (max * gain))
    $('gain').textContent = '×' + fmt(gain)
    g.clearRect(0, 0, 600, 168)
    g.strokeStyle = '#888'; g.lineWidth = 2
    g.beginPath(); g.moveTo(20, 28); g.lineTo(20 + span * k, 28); g.stroke()
    g.beginPath()
    for (const r of samples) g.lineTo(20 + r.t * span * k, 28 + r.bend * gain * k)
    g.strokeStyle = '#89c6ff'; g.lineWidth = 4; g.stroke()
  }

  function markers(g, project, ratio, ends, spec, scale, peak, channel, units) {
    const [a, b] = ends.map(pt => project(...pt).map(n => n / ratio))
    const at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    g.save(); g.scale(ratio, ratio)
    g.font = '500 12px system-ui'; g.textAlign = 'center'
    const width = g.canvas.width / ratio, height = g.canvas.height / ratio
    const boxes = [], tags = []
    function label(t, dy, text, color) {
      const [x, y] = at(t), half = Math.min(width / 2 - 8, g.measureText(text).width / 2 + 11, 109)
      if (half < 16) return
      const u = Math.max(half + 5, Math.min(width - half - 5, x))
      let v = y + dy
      while (boxes.some(([l, r, h]) => Math.abs(v - h) < 30 && u + half > l && u - half < r)) v += Math.sign(dy) * 31
      if (v < 16 || v > height - 16) return
      boxes.push([u - half, u + half, v])
      g.strokeStyle = '#fff'; g.lineWidth = 1.4
      g.beginPath(); g.moveTo(x, y); g.lineTo(u, v); g.stroke()
      tags.push(() => {
        g.fillStyle = color
        g.beginPath(); g.roundRect(u - half, v - 13, 2 * half, 26, 13); g.fill(); g.stroke()
        g.fillStyle = 'white'; g.fillText(text, u, v + 4, 2 * half - 14)
      })
    }
    if ($('peak').ariaPressed === 'true' && peak.moment) {
      label(peak.t, 81, 'Peak ' + fmt(peak[channel]) + units + ' · ' + fmt(peak.t * 100) + '%', '#953c29')
      g.fillStyle = 'white'
      g.beginPath(); g.arc(...at(peak.t), 6, 0, 2 * Math.PI); g.fill(); g.stroke()
    }
    const clamp = spec.support === 'clamp'
    label(0, 48, clamp ? 'A · Fixed' : 'A · Pin', '#39414a')
    label(1, 48, clamp ? 'B · Free' : 'B · Roller', '#39414a')
    for (const { name, force, at: t } of spec.loads) {
      const spread = t === 'uniform'
      label(spread ? .5 : t, -78, name + '  ' + fmt(force * scale) + ' N', '#96357e')
      for (const pos of spread ? [.1, .2, .3, .4, .5, .6, .7, .8, .9] : [t]) {
        const [x, y] = at(pos)
        g.beginPath()
        g.moveTo(x, y); g.lineTo(x - 6, y - 12); g.lineTo(x - 2, y - 12); g.lineTo(x - 2, y - (spread ? 29 : 50))
        g.lineTo(x + 2, y - (spread ? 29 : 50)); g.lineTo(x + 2, y - 12); g.lineTo(x + 6, y - 12); g.closePath()
        g.fillStyle = '#d552b3'; g.fill(); g.strokeStyle = 'white'; g.lineWidth = 1; g.stroke()
      }
    }
    for (const tag of tags) tag()
    g.restore()
  }
  return p => {
    if (part !== p) { part = p; restore() }
    if (dirty) { solved = solve(); dirty = false }
    return solved
  }
}
