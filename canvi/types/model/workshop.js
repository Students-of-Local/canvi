// All workshop dimensions are in mm, including for projects authored in meters.
function validateWorkshop({ machine: m, parts = [], supplies = [], fits = [] }) {
  const check = ok => { if (!ok) throw Error('Check machine limits, stock and tolerance dimensions in project/model.json.') }
  const name = s => typeof s === 'string' && s.trim() && s.length <= 300
  const positive = x => Number.isFinite(x) && x > 0 && x <= 1e9
  const pcb = p => p && [p.trace, p.gap, p.drill].every(positive)
  if (m !== undefined) {
    check(m && name(m.name) && name(m.source) && (m.volume || m.materials || m.filament || m.pcb))
    if (m.volume !== undefined) check(Array.isArray(m.volume) && m.volume.length === 3 && m.volume.every(positive))
    if (m.materials !== undefined) check(Array.isArray(m.materials) && m.materials.length && m.materials.length <= 100 && m.materials.every(name))
    if (m.filament !== undefined) check(positive(m.filament))
    if (m.pcb !== undefined) check(pcb(m.pcb))
  }
  for (const p of [...parts, ...supplies]) {
    check(p && (p.material == null || typeof p.material === 'string') && (p.qty == null || Number.isSafeInteger(p.qty) && p.qty > 0))
    check((p.filament === undefined || positive(p.filament)) && (p.pcb === undefined || pcb(p.pcb)))
    if (p.pcb?.normal !== undefined) check(['X', 'Y', 'Z'].includes(p.pcb.normal))
    if (p.pcb?.sourceNormal !== undefined) check(!p.pcb.normal && ['X', 'Y', 'Z'].includes(p.pcb.sourceNormal))
    if (p.stock !== undefined) check(p.stock && positive(p.stock.amount) && name(p.stock.unit) && p.stock.amount * (p.qty ?? 1) <= Number.MAX_SAFE_INTEGER)
  }
  const mm = n => Number.isFinite(n) && Math.abs(n) <= 1e6 && +n.toFixed(6) === n
  check(Array.isArray(fits) && fits.length <= 8)
  for (const f of fits) {
    check(f && name(f.name) && name(f.source) && mm(f.min) && mm(f.max) && f.min <= f.max)
    check(Array.isArray(f.terms) && f.terms.length && f.terms.length <= 16)
    for (const t of f.terms) check(t && name(t.name) && mm(t.nominal) && mm(t.tolerance) && t.tolerance >= 0)
  }
}

// PCB normals are assembly axes. Undo placement in reverse order to
// compare with the dimensions of the original mesh on the machine bed.
function stockNormal(p) {
  return p.pcb?.sourceNormal ?? rotateNormal(p.pcb?.normal, p.placement, true)
}

// Keep the manufacturing orientation even if the assembly is tilted.
function placePart(p, pose) {
  const source = stockNormal(p)
  if ([...pose.moveMM, ...pose.rotateDeg].some(Boolean)) p.placement = pose
  else delete p.placement
  if (!p.pcb) return
  delete p.pcb.normal
  delete p.pcb.sourceNormal
  const normal = rotateNormal(source, p.placement)
  if (normal) p.pcb.normal = normal
  else if (source) p.pcb.sourceNormal = source
}

function rotateNormal(normal, placement, inverse = false) {
  if (!normal || !placement) return normal
  const v = [...'XYZ'].map(axis => +(axis === normal))
  for (const axis of inverse ? [2, 1, 0] : [0, 1, 2]) {
    const angle = (placement.rotateDeg[axis] % 360) * Math.PI / (inverse ? 180 : -180)
    const a = (axis + 1) % 3, b = (axis + 2) % 3, x = v[a], y = v[b]
    v[a] = x * Math.cos(angle) + y * Math.sin(angle)
    v[b] = y * Math.cos(angle) - x * Math.sin(angle)
  }
  const axes = v.map((x, i) => Math.abs(x) > 1e-9 ? 'XYZ'[i] : '').join('')
  return axes.length === 1 ? axes : undefined
}

function checkMachine(machine, parts, supplies = []) {
  validateWorkshop({ machine, parts, supplies })
  const m = machine || {}, lines = []
  if (machine) lines.push(m.name, 'Source · ' + m.source)
  if (m.volume) lines.push('Box ' + m.volume.join(' × ') + ' mm. Checks one part at a time, without fixtures or supports.')
  if (m.materials) lines.push('Listed materials · ' + m.materials.join(', '))
  if (m.filament) lines.push('Filament · ' + m.filament + ' mm')
  if (m.pcb) lines.push('PCB minimum trace / gap / drill · ' + [m.pcb.trace, m.pcb.gap, m.pcb.drill].join(' / ') + ' mm')
  for (const [index, p] of [...parts, ...supplies].entries()) {
    const notes = [], part = index < parts.length
    if (m.volume && part) {
      if (!Array.isArray(p.size) || p.size.length !== 3 || !p.size.every(x => Number.isFinite(x) && x >= 0)) throw Error('Supply XYZ dimensions in mm.')
      const normal = stockNormal(p)
      const orders = ['XYZ', 'YXZ', 'XZY', 'ZXY', 'YZX', 'ZYX'].filter(s => !p.pcb || s[2] === normal)
      // Use the same seven significant digits for Float32 bounds and displayed dimensions.
      const size = p.size.map(x => +x.toPrecision(7))
      const fit = orders.find(order => [...order].every((axis, i) => size['XYZ'.indexOf(axis)] <= m.volume[i]))
      const result = !orders.length ? 'fit unknown without an axis-aligned board normal' :
        fit === 'XYZ' ? 'fits upright' : fit ? 'rotate to ' + fit : 'exceeds box in tested orientations'
      notes.push(size.join(' × ') + ' mm · ' + result)
    }
    if (m.materials && part) {
      const listed = m.materials.some(s => s.trim().toLowerCase() === p.material?.trim().toLowerCase())
      notes.push(p.material ? p.material + (listed ? ' listed' : ' not listed') : 'material unknown')
    }
    if (p.filament || m.filament && part && !p.pcb) {
      notes.push('filament ' + (p.filament ? p.filament + ' mm' + (!m.filament ? ' · machine size unknown' : p.filament === m.filament ? ' matches' : ' mismatch') : 'size unknown'))
    }
    if (p.pcb) for (const k of ['trace', 'gap', 'drill']) {
      notes.push(k + ' ' + p.pcb[k] + ' mm' + (!m.pcb ? ' · limit unknown' : p.pcb[k] < m.pcb[k] ? ' below minimum' : ' meets minimum'))
    }
    if (p.stock) notes.push('stock ' + p.stock.amount + ' × ' + (p.qty ?? 1) + ' = ' + +(p.stock.amount * (p.qty ?? 1)).toPrecision(12) + ' ' + p.stock.unit)
    if (notes.length) lines.push(p.name + ' · ' + notes.join(', '))
  }
  return lines
}

// Stack signed dimensions with independent, uniform errors. Keep the bounds
// in hundredths of a nanometer until the final conversion to avoid cancellation.
function simulateFit(fit, scale = 1, term = -1) {
  validateWorkshop({ fits: [fit] })
  const percent = Math.round(scale * 100), terms = fit.terms
  if (percent / 100 !== scale || !(scale >= 0 && scale <= 2) || !Number.isInteger(term) || term < -1 || term >= terms.length) throw Error('Choose a term and 0 to 200 percent.')
  const center = terms.reduce((sum, t) => sum + Math.round(t.nominal * 1e6) * 100, 0)
  const widths = terms.map((t, i) => Math.round(t.tolerance * 1e6) * (term < 0 || i === term ? percent : 100))
  const radius = widths.reduce((a, b) => a + b), peak = Math.max(...widths), rms = Math.hypot(...widths)
  const samples = new Float64Array(4096)
  let seed = 42, inside = 0
  for (let i = 0; i < samples.length; i++) {
    let value = center
    for (const width of widths) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      value += width * ((seed + .5) / 2 ** 31 - 1)
    }
    samples[i] = value / 1e8
    if (samples[i] >= fit.min && samples[i] <= fit.max) inside++
  }
  return { nominal: center / 1e8, low: (center - radius) / 1e8, high: (center + radius) / 1e8,
    sigma: rms / (Math.sqrt(3) * 1e8), dominant: terms[widths.indexOf(peak)].name, share: peak ? (peak / rms) ** 2 : 0, inside, samples }
}

function workshop(model, parts, box, download) {
  const lines = checkMachine(model.machine, parts, model.supplies)
  const el = (tag, text) => Object.assign(document.createElement(tag), { textContent: text })
  box.replaceChildren(box.querySelector('summary') || el('summary', 'Workshop'))
  if (!lines.length && !model.fits?.length) return []
  if (lines.length) box.append(el('p', lines.join('\n')))
  if (model.fits?.length) {
    const note = 'Independent uniform errors in mm. Seed 42. Trials illustrate variation, not production yield.'
    lines.push(note)
    box.append(el('p', note))
  }
  for (const [i, fit] of (model.fits || []).entries()) {
    const inputs = [fit.name, 'Source · ' + fit.source, ...fit.terms.map(t => t.name + ' · ' + t.nominal + ' ± ' + t.tolerance + ' mm'),
      'Target ' + fit.min + ' to ' + fit.max + ' mm']
    const select = el('select', ''), slider = el('input', ''), label = el('label', ''), result = el('p', ''), save = el('button', 'Export trials')
    select.ariaLabel = fit.name + ' tolerance to vary'
    select.append(new Option('All tolerances'), ...fit.terms.map(t => new Option(t.name)))
    Object.assign(slider, { type: 'range', min: 0, max: 200, value: 100 })
    label.append(document.createTextNode(''), slider)
    result.setAttribute('role', 'status')
    box.append(el('p', inputs.join('\n')), select, label, result, save)
    function update() {
      const r = simulateFit(fit, slider.valueAsNumber / 100, select.selectedIndex - 1)
      label.firstChild.data = 'Tolerance ' + slider.value + '% '
      const driver = r.share ? '\n' + r.dominant + ' accounts for ' + Math.round(100 * r.share) + '% of variance.' : ''
      result.textContent = 'Nominal ' + r.nominal + ' mm. Worst case ' + r.low + ' to ' + r.high + ' mm.\n' +
        r.inside + ' of ' + r.samples.length + ' trials inside target. Standard deviation ' + +r.sigma.toPrecision(4) + ' mm.' + driver
      save.onclick = () => download('tolerance-' + (i + 1) + '.csv', 'trial,mm,inside_target\n' +
        Array.from(r.samples, (v, n) => [n + 1, v, +(v >= fit.min && v <= fit.max)].join(',')).join('\n'))
    }
    slider.oninput = select.onchange = update
    update()
    lines.push(...inputs, 'At 100% · ' + result.textContent)
  }
  return ['Workshop', ...lines]
}

if (typeof module !== 'undefined') module.exports = { validateWorkshop, checkMachine, simulateFit }
