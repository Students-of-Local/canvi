(async () => {
  const $ = id => document.getElementById(id), canvas = document.querySelector('canvas'), panel = document.querySelector('aside')
  const [art, db, user] = await Promise.all(['artifact', 'db', 'user'].map(n => canvi.use(n)))
  if (!art) return void ($('empty').textContent = 'Open this build in Canvi.')
  const info = await art.info(), live = info.viewed === info.version && !location.search
  const can = live && (await user.me()).canEdit, path = 'project/model.json', hidden = new Set()
  let version = info.viewed, model, parts = [], setting = [], selected = 0, mode = 'edit', camera, pick, timer
  let activity, adjusted = false, following = false, focus, solo = false, exploded = false, lit = false, dirty = false
  const current = () => parts[selected]
  const status = text => { $('error').hidden = !text; $('error').textContent = text }
  const download = (name, data) => {
    const link = Object.assign(document.createElement('a'), { download: name, href: URL.createObjectURL(new Blob([data])) })
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 10000)
  }
  let steps = [], active, cache, hand
  const guide = () => { steps = buildGuide(model, parts, seek, download) }
  $('ask').onclick = $('change').onclick = $('chat').onclick = () => {
    menu(false)
    parent.postMessage({ canvi: 'model-chat' }, '*')
  }

  $('check').onclick = () => {
    const machine = $('machine').value.trim()
    if (!machine) return $('machine').focus()
    parent.postMessage({ canvi: 'model-chat', machine }, '*')
  }

  const stress = loadPanel($, draw, download)
  let board
  function draw() {
    if (mode === 'board') return
    const build = mode === 'build', edit = mode === 'edit', test = mode === 'stress', trying = mode === 'try'
    const visible = [], progress = +$('progress').value / 100
    parts.forEach((p, i) => {
      if ((edit && (hidden.has(i) || solo && selected !== i)) || (test && i !== selected) || (build && (active?.part != null ? active.part !== i : active?.assembly != null && i > active.assembly))) return
      if (build && active?.assembly === i && !progress) return
      const lift = edit && !hand && exploded ? (i - (parts.length - 1) / 2) * camera.span / parts.length : 0
      const fraction = build && active?.assembly === i ? progress - Math.ceil(progress) + 1 : edit && !hand ? +$('section').value / 100 : 1
      const cut = fraction >= 1 ? Infinity : p.lo[2] + (p.hi[2] - p.lo[2]) * fraction
      const moving = hand && !hand.sketch && i === selected
      let color = $('colors').checked ? p.rgb : [230, 222, 205]
      if (moving) color = [67, 154, 248]
      else if (edit && !hand && p === focus) color = [250, 127, 71]
      else if (edit && !panel.hidden && i === selected) color = [108, 179, 247]
      visible.push({ v: moving ? hand.preview.v : p.v, moving, along: p.along, index: i, lift, cut, color, beam: test ? stress(p) : null })
    })
    if (hand?.sketch && hand.preview) visible.push({ v: hand.preview.v, moving: true, lift: 0, cut: Infinity, color: [67, 154, 248] })
    if (trying) for (const p of setting) visible.push({ v: p.person ? person(p, +$('time').value / 1000, model.unit === 'm' ? 1000 : 1) : p.v, index: -1, lift: 0, cut: Infinity, color: p.rgb, offset: p.path && offset(p) })
    try {
      pick = render(canvas, visible, camera, { cache, hand, colors: $('colors').checked, grid: hand?.sketch || !trying && $('grid').checked, try: trying, lit: trying && lit, power: +$('power').value / 100, source: parts.find(p => p.light)?.center })
    } catch (e) { pick = null; status(e.message) }
  }
  function select(i) {
    selected = i
    const p = current()
    if (!p) return draw()
    $('pick').selectedIndex = i
    $('bundle').onclick = () => download('part-' + (i + 1) + '.zip', partArchive(p, partNotes(model, p)))
    $('dimensions').textContent = p.size.map(x => +(x / +$('units').value).toPrecision(5)).join(' × ') + ' ' + $('units').selectedOptions[0].text + (p.grams != null ? ' · ' + p.grams + ' g' : '')
    $('material').value = p.material || ''
    $('step').value = p.step || ''
    $('hide').textContent = hidden.has(i) ? 'Show' : 'Hide'
    $('manual').hidden = !can || mode !== 'edit' || hidden.has(i)
    $('solo').ariaPressed = solo
    draw()
  }
  function pause() { cancelAnimationFrame(timer); timer = null; $('animate').textContent = $('play').textContent = 'Play' }
  function seek(value, playing = false) {
    if (!playing) pause()
    $('progress').value = value
    const i = Math.max(0, Math.ceil(+$('progress').value / 100) - 1)
    const row = steps[i]
    if (row !== active) {
      if (active) active.button.ariaPressed = false
      if (active?.box !== row.box) {
        if (active) active.box.open = false
        row.box.open = true
        Object.assign(camera, bounds(row.part == null ? parts : [parts[row.part]]))
      }
      active = row
      row.button.ariaPressed = true
      row.button.scrollIntoView({ block: 'nearest' })
      $('caption').textContent = 'Step ' + (i + 1) + ' of ' + steps.length + ' · ' + row.action
      $('prev').disabled = !i
      $('next').disabled = i === steps.length - 1
      select(row.part ?? row.assembly ?? 0)
    } else draw()
  }
  $('play').onclick = () => {
    if (timer) return pause()
    const start = performance.now(), bar = $('progress'), from = bar.value === bar.max ? 0 : +bar.value
    $('play').textContent = 'Pause'
    function tick(now) {
      seek(from + (now - start) / 30, true)
      if (bar.value === bar.max) pause()
      else timer = requestAnimationFrame(tick)
    }
    timer = requestAnimationFrame(tick)
  }
  $('prev').onclick = () => seek(steps.indexOf(active) * 100)
  $('next').onclick = () => seek((steps.indexOf(active) + 2) * 100)
  $('progress').oninput = e => seek(e.target.value)
  function reset() {
    adjusted = false
    camera = { ...bounds(parts), yaw: -.54, pitch: mode === 'try' ? .2 : .47, x: 0, y: 0, zoom: 1 }
    $('view').selectedIndex = 0
    $('section').value = 100
    $('explode').ariaPressed = exploded = solo = false
    hidden.clear()
    if (mode === 'build' && active?.part != null) Object.assign(camera, bounds([current()]))
    if (mode === 'stress' && current()) Object.assign(camera, bounds([current()]))
    if (parts.length) select(selected)
    else draw()
  }
  const modes = document.querySelectorAll('[data-mode]')
  function show(next) {
    pause()
    menu(false)
    if (next !== 'board' && board?.dirty()) return status('Save or discard the breadboard changes first.')
    if (next === 'board' && dirty) return status('Save material and build step changes first.')
    mode = next
    const wiring = mode === 'board'
    if (wiring && !board) {
      board = boardEditor($, can, layout => save([], null, layout),
        () => art.info().then(head => load(head.version, true)).catch(e => status(e.message)), status)
      board.load(model.breadboard)
    }
    $('board').hidden = !wiring
    $('boardActions').hidden = !wiring || !can
    $('reset').hidden = $('parts').hidden = canvas.hidden = wiring
    $('activity').hidden = wiring || !activity?.text
    if (dirty && mode === 'build') guide()
    cache = mode === 'try' && setting.some(p => p.path) ? {} : null
    $('more').disabled = !parts.length
    $('estimate').hidden = mode !== 'estimate'
    const hasReport = !!$('workshop').querySelector(':not(summary)')
    const hasGuide = steps.length || hasReport || model.supplies.length || model.tools?.length
    for (const b of modes) {
      b.ariaPressed = b.dataset.mode === mode
      b.disabled = b.dataset.mode === 'build' ? !hasGuide : !parts.length && !['edit', 'board'].includes(b.dataset.mode)
    }
    for (const f of document.querySelectorAll('section > footer')) f.hidden = f.id !== mode
    panel.hidden = wiring || mode === 'try' || mode === 'edit'
    panel.scrollTop = 0
    $('constraints').hidden = !can || mode === 'stress'
    $('workshop').hidden = mode !== 'build' || !hasReport
    $('build').hidden = mode !== 'build' || !steps.length
    $('properties').hidden = !parts.length
    $('package').hidden = !parts.length
    $('empty').hidden = wiring || !!parts.length || mode === 'build'
    $('parts').disabled = !parts.length && mode !== 'build'
    $('list').hidden = $('bill').hidden = mode !== 'build'
    $('load').hidden = mode !== 'stress'
    $('parts').textContent = mode === 'stress' ? 'Results' : 'Parts'
    $('heading').textContent = mode === 'build' ? 'Steps and supplies' : $('parts').textContent
    $('solo').hidden = $('hide').hidden = mode !== 'edit'
    $('save').hidden = $('material').readOnly = $('step').readOnly = !can || mode !== 'edit'
    active = null
    reset()
    if (mode === 'build' && steps.length) seek(100)
  }
  for (const b of modes) b.onclick = () => show(b.dataset.mode)
  $('parts').onclick = () => { panel.hidden = !panel.hidden; draw() }
  $('pick').onchange = e => { select(e.target.selectedIndex); if (mode === 'stress') reset(); if (mode === 'build') seek((steps.findIndex(r => r.assembly === selected) + 1) * 100) }
  $('solo').onclick = () => { solo = !solo; hidden.delete(selected); Object.assign(camera, bounds(solo ? [current()] : parts)); select(selected) }
  $('hide').onclick = () => { if (!hidden.delete(selected)) hidden.add(selected); select(selected) }
  function closeHand() {
    hand.close()
    panel.hidden = hand.panelHidden
    $('empty').hidden = !!parts.length
    hand = null
    document.querySelector('header').inert = $('edit').hidden = false
    $('hand').hidden = true
  }
  function cancelHand() {
    if ($('save').disabled) return
    const button = hand.sketch ? $('sketch') : $('manual')
    closeHand()
    button.focus()
    status('')
    track()
    art.info().then(head => load(head.version, true)).catch(e => status(e.message))
  }
  function beginHand(sketch) {
    if (!can || mode !== 'edit' || hand || $('save').disabled || !sketch && (!current() || hidden.has(selected))) return
    if (dirty) return status('Save material and build step changes before editing by hand.')
    menu(false)
    status('')
    following = false
    const panelHidden = panel.hidden
    document.querySelector('header').inert = panel.hidden = $('edit').hidden = $('activity').hidden = $('empty').hidden = true
    $('hand').classList.toggle('sketch', sketch)
    $('hand').hidden = false
    if (sketch) {
      hand = sketchEditor(camera, draw, status, file => save([file]), cancelHand)
      $('tools').firstElementChild.focus()
    } else {
      hand = handEditor(current(), draw, status, pose => save([], pose), cancelHand)
      canvas.focus()
    }
    hand.panelHidden = panelHidden
    draw()
  }
  $('manual').onclick = () => beginHand(false)
  $('sketch').onclick = () => beginHand(true)
  addEventListener('keydown', e => { if (hand && e.key === 'Escape') cancelHand() })
  $('stl').onclick = () => download(current().file, current().bytes)
  $('package').onclick = async () => {
    try { download('assembly.3mf', await export3MF(parts)) }
    catch (e) { status(e.message) }
  }
  $('lamp').onclick = () => { $('lamp').ariaPressed = lit = !lit; $('lamp').textContent = lit ? 'Switch off' : 'Light it'; draw() }
  $('power').oninput = () => { $('level').value = $('power').value + '%'; draw() }
  for (const id of ['section', 'colors', 'grid']) $(id).oninput = draw
  $('units').onchange = () => select(selected)

  // Only display controls for things the model can do. Motion is a path of
  // offsets, in project units, for objects such as people crossing a bridge.
  function offset(p) {
    const t = +$('time').value / 1000 * (p.path.length - 1), i = Math.min(Math.floor(t), p.path.length - 2)
    return p.path[i].map((x, d) => (x + (p.path[i + 1][d] - x) * (t - i)) * (model.unit === 'm' ? 1000 : 1))
  }
  function motion(start) {
    pause()
    if (!start) return
    const bar = $('time'), from = bar.value === bar.max ? 0 : +bar.value, then = performance.now()
    $('animate').textContent = 'Pause'
    const tick = now => {
      bar.value = from + (now - then) / 12
      draw()
      if (bar.value === bar.max) pause()
      else timer = requestAnimationFrame(tick)
    }
    timer = requestAnimationFrame(tick)
  }
  $('animate').onclick = () => motion(!timer)
  $('restart').onclick = () => { $('time').value = 0; motion(true) }
  $('time').oninput = () => { pause(); draw() }
  const estimates = {
    wind: { fields: ['Wind speed (m/s)', 'Air density (kg/m³)', 'Drag coefficient', 'Reference area (m²)'],
      value: (v, rho, cd, area) => .5 * rho * cd * area * v * v, unit: 'N drag', note: 'Steady flow. Match the reference area to the drag coefficient. Excludes gusts and structural response.' },
    response: { fields: ['Stiffness (N/m)', 'Effective mass (kg)', 'Damping ratio', 'Force amplitude (N)'],
      value: response, note: 'One linear mode, sinusoidal force, steady state. Positive viscous damping. Plot shows displacement from zero to twice the natural frequency. Sampled peak can miss a narrow resonance.' },
    bounce: { fields: ['Stiffness (N/m)', 'Effective mass (kg)'],
      value: (k, m) => Math.sqrt(k / m) / (2 * Math.PI), unit: 'Hz', note: 'Natural frequency of one undamped mass on a spring. Does not predict sway or resonance amplitude.' },
  }
  function estimate(view) {
    const calc = estimates[view.kind]
    const inputs = calc.fields.map(name => {
      const label = document.createElement('label'), input = document.createElement('input')
      input.type = 'number'; input.min = 0; input.step = 'any'
      label.append(name, input)
      return input
    })
    $('heading').textContent = view.name
    $('fields').replaceChildren(...inputs.map(i => i.parentNode))
    $('assumptions').textContent = calc.note
    $('fields').oninput = () => {
      const args = inputs.map(i => i.valueAsNumber), result = calc.value(...args)
      const samples = Array.isArray(result)
      $('csv').hidden = $('chart').hidden = !samples
      if (samples) {
        const peak = result.reduce((a, b) => a[1] > b[1] ? a : b)
        $('value').textContent = 'Sampled peak ' + +peak[1].toPrecision(5) + ' m at ' + +peak[0].toPrecision(5) + ' Hz'
        const c = $('chart').getContext('2d')
        c.clearRect(0, 0, 440, 200)
        c.strokeStyle = '#f9a26d'; c.lineWidth = 3
        c.beginPath()
        result.forEach(([, x], i) => c.lineTo(8 + 424 * i / (result.length - 1), 160 - 150 * (x / peak[1])))
        c.stroke()
        c.fillStyle = '#dfded8'; c.font = '22px sans-serif'
        c.fillText('0 Hz', 8, 193)
        c.fillText(+result.at(-1)[0].toPrecision(4) + ' Hz', 295, 193)
        $('csv').onclick = () => download('response.csv', ['frequency_Hz,amplitude_m', ...result].join('\n'))
        return
      }
      $('value').textContent = args.every(x => x > 0) && result > 0 && Number.isFinite(result) ? +result.toPrecision(5) + ' ' + calc.unit : 'Enter positive values.'
    }
    $('fields').oninput()
  }
  function menu(open) {
    $('options').hidden = !open
    $('more').ariaExpanded = open
  }
  $('more').onclick = () => menu($('options').hidden)
  addEventListener('pointerdown', e => { if (!e.target.closest('#options, #more')) menu(false) })
  addEventListener('keydown', e => { if (e.key === 'Escape') menu(false) })
  function scenarios() {
    const source = parts.some(p => p.light === true), moving = setting.some(p => p.path)
    $('lighting').hidden = !source
    $('motion').hidden = !moving
    $('time').value = 0
    lit = false
    $('lamp').ariaPressed = 'false'
    $('lamp').textContent = 'Light it'
    $('scenarios').replaceChildren(...model.views.map(v => Object.assign(document.createElement('button'), {
      textContent: v.name, onclick: () => { show('estimate'); estimate(v) }
    })))
  }

  // Progress and camera controls are local to this viewer. A progress message
  // can refer to a part before the corresponding version arrives.
  function follow(on) {
    following = on
    $('follow').textContent = on ? 'Stop' : 'Follow'
    if (on && focus && camera && mode === 'edit') Object.assign(camera, bounds([focus]), { x: 0, y: 0, zoom: .82 })
    draw()
  }
  function track() {
    if (hand) return
    const text = typeof activity?.text === 'string' ? activity.text.slice(0, 140) : ''
    $('activity').hidden = mode === 'board' || !text
    focus = text && parts.find(p => p.file === activity.file)
    $('activity').firstElementChild.textContent = text + (focus ? ' · ' + focus.name : '')
    follow(!!text && following)
  }
  $('follow').onclick = () => follow(!following)
  const move = (dx, dy, factor = 1, pan = false) => {
    if (hand?.sketch) return
    adjusted = true
    if (pan) { camera.x += dx; camera.y += dy }
    else { camera.yaw += dx / 120; camera.pitch = Math.max(-1.57, Math.min(1.57, camera.pitch + dy / 120)) }
    camera.zoom = Math.min(20, Math.max(.1, camera.zoom * factor))
    follow(false)
  }
  $('reset').onclick = () => { following = false; reset(); track() }
  $('pan').onclick = () => { $('pan').ariaPressed = $('pan').ariaPressed !== 'true' }
  $('explode').onclick = () => { $('explode').ariaPressed = exploded = !exploded; draw() }
  $('view').onchange = e => {
    const [yaw, pitch] = [[-.54, .47], [0, 0], [0, Math.PI / 2], [-Math.PI / 2, 0]][e.target.selectedIndex]
    adjusted = true
    Object.assign(camera, { yaw, pitch }); follow(false)
  }
  $('in').onclick = () => move(0, 0, 1.25)
  $('out').onclick = () => move(0, 0, .8)
  canvas.onwheel = e => { e.preventDefault(); move(0, 0, Math.exp(-e.deltaY / 500)) }
  canvas.onkeydown = e => {
    const delta = { ArrowLeft: [-15, 0], ArrowRight: [15, 0], ArrowUp: [0, -15], ArrowDown: [0, 15], '+': [0, 0, 1.2], '-': [0, 0, .8] }[e.key]
    if (delta) { e.preventDefault(); move(...delta) }
  }
  canvas.onpointerdown = e => {
    canvas.setPointerCapture(e.pointerId)
    let last = e, dragged = false
    canvas.onpointermove = m => {
      if (m.pointerId !== e.pointerId || !dragged && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 3) return
      move(m.clientX - last.clientX, m.clientY - last.clientY, 1, m.shiftKey || mode === 'edit' && $('pan').ariaPressed === 'true')
      last = m; dragged = true
    }
    canvas.onlostpointercapture = () => { canvas.onpointermove = null }
    canvas.onpointerup = m => {
      if (dragged || mode !== 'edit' || hand) return
      const i = pick?.(m.offsetX, m.offsetY)
      if (i >= 0) { panel.hidden = false; select(i) }
    }
  }

  // Parse the whole assembly before publishing a single version. Never use
  // a user-supplied path outside this version's project directory.
  const check = (ok, msg = 'Check project/model.json and its part files.') => { if (!ok) throw Error(msg) }
  // The current token follows the head. Old versions have a pinned token.
  // Bound the decoded stream even if there is no Content-Length header.
  async function projectFile(file, limit, optional = false) {
    const response = await fetch(file)
    if (optional && response.status === 404) return null
    check(response.ok, 'Missing ' + file)
    const reader = response.body.getReader(), chunks = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if ((size += value.length) > limit) {
        await reader.cancel()
        throw Error(file + ' exceeds the remaining file budget of ' + limit + ' bytes.')
      }
      chunks.push(value)
    }
    return new Blob(chunks)
  }
  async function read(data, uploads) {
    const { parts, setting = [], supplies = [], views = [], unit = 'mm' } = data
    check([parts, setting, supplies].every(Array.isArray) && ['mm', 'm'].includes(unit))
    check(parts.length + setting.length <= 48 && supplies.length <= 256, 'Use up to 48 meshes and 256 supplies.')
    check(Array.isArray(views) && views.length <= 16 && views.every(v => v && ['wind', 'bounce', 'response'].includes(v.kind) && typeof v.name === 'string' && v.name.trim() && v.name.length <= 60))
    for (const p of setting) if (p?.path != null) {
      check(Array.isArray(p.path) && p.path.length >= 2 && p.path.length <= 256 &&
        p.path.every(pt => Array.isArray(pt) && pt.length === 3 && pt.every(x => Number.isFinite(x) && Math.abs(x) <= 1e9)))
    }
    const short = t => typeof t === 'string' && t.trim() && t.length <= 600
    for (const group of [data.tools, data.before, data.finish, ...parts.map(p => p?.make)]) {
      check(group === undefined || Array.isArray(group) && group.length <= 64 && group.every(short))
    }
    validateWorkshop(data)
    if (data.breadboard !== undefined) breadboard.validate(data.breadboard)
    const files = new Set(), meshes = []
    let remaining = 24 << 20
    async function asset(file, max = remaining) {
      const path = 'project/' + file
      const blob = uploads.get(path) || await projectFile(path, Math.min(max, remaining))
      check(blob.size <= max && (remaining -= blob.size) >= 0, 'Use at most 16 MiB per STL and 24 MiB total.')
      return blob.arrayBuffer()
    }
    for (const p of [...parts, ...setting, ...supplies]) {
      check(p && typeof p.name === 'string' && p.name.trim() && p.name.length <= 160)
      check(p.note == null || short(p.note))
      check(p.light == null || typeof p.light === 'boolean')
      check([p.material, p.step].every(t => t == null || typeof t === 'string' && t.length <= 300))
      check((p.qty == null || Number.isSafeInteger(p.qty) && p.qty > 0) && (p.grams == null || Number.isFinite(p.grams) && p.grams >= 0))
    }
    for (const p of [...parts, ...setting]) {
      if (p.person) {
        check(setting.includes(p) && p.person === true && p.path && Number.isFinite(p.heightMM) && p.heightMM > 0 && p.heightMM <= 3000)
        meshes.push({ ...p, rgb: [228, 231, 236] })
        continue
      }
      check(typeof p.file === 'string' && /^[a-z0-9][a-z0-9_. -]{0,120}\.stl$/i.test(p.file) && !files.has(p.file))
      files.add(p.file)
      check(['mm', 'm'].includes(p.unit ?? unit))
      const shape = mesh(await asset(p.file, 16 << 20), (p.unit ?? unit) === 'm' ? 1000 : 1, p.axis)
      const color = p.color || '#ecdfc6'
      check(typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color))
      const attachments = {}
      check(p.files === undefined || Array.isArray(p.files) && p.files.length <= 32)
      for (const name of p.files || []) {
        check(typeof name === 'string' && /^[a-z0-9][a-z0-9_. -]{0,120}\.(gbr|g[bt][losmp]|drl|kicad_pcb|kicad_sch|csv|dxf|svg|pdf)$/i.test(name))
        check(!Object.keys(attachments).some(k => k.toLowerCase() === name.toLowerCase()))
        attachments[name] = new Uint8Array(await asset(name))
      }
      let stepBytes
      if (p.cad != null) {
        check(typeof p.cad === 'string' && /^[a-z0-9][a-z0-9_. -]{0,120}\.ste?p$/i.test(p.cad))
        stepBytes = await asset(p.cad)
      }
      check(p.placement === undefined || parts.includes(p), 'Use placement on assembly parts only.')
      check(p.study === undefined || parts.includes(p) && beamStudy(shape.length, p.study), 'Invalid beam study. Check loads, units and section properties.')
      meshes.push({ ...p, ...placed(shape, p.placement), source: shape, stepBytes, attachments, rgb: color.slice(1).match(/../g).map(x => parseInt(x, 16)) })
    }
    return { data: { ...data, parts, setting, supplies, views, unit }, meshes }
  }
  function display({ data, meshes }, revision, remote) {
    const previous = current()?.file, keep = remote && parts.length && adjusted && camera
    const openBoard = mode === 'board' || !model && data.breadboard
    model = data; version = revision; dirty = false
    board?.load(data.breadboard)
    $('revision').hidden = true
    parts = meshes.slice(0, data.parts.length); setting = meshes.slice(parts.length)
    selected = Math.max(0, parts.findIndex(p => p.file === previous))
    $('empty').hidden = !!parts.length
    if (!can) $('empty').textContent = 'Waiting for the first part'
    $('ask').hidden = $('change').hidden = $('add').hidden = $('sketch').hidden = $('inputUnit').hidden = !can
    $('machine').placeholder = data.machine?.name || 'Manufacturer, model, options'
    $('pick').replaceChildren(...parts.map(p => new Option(p.name)))
    $('units').value = data.unit === 'm' ? 1000 : 1
    guide()
    scenarios()
    show(openBoard ? 'board' : parts.length && mode !== 'estimate' ? mode : 'edit')
    if (keep) { camera = keep; adjusted = true }
    track()
  }
  let work = Promise.resolve(), fresh = false
  const queue = fn => { work = work.then(fn).catch(e => status(e.code === 'conflict' ? 'A newer version exists. Reload before editing.' : e.message)) }
  function load(revision, remote) {
    queue(async () => {
      if (remote && revision <= version) return
      if (model) {
        $('revision').textContent = 'Showing v' + version
        $('revision').hidden = false
      }
      check(!dirty && !hand && !board?.dirty(), 'Changes elsewhere. Copy your edits and reload before saving.')
      const manifest = await projectFile(path, 1 << 20, true)
      const next = await read(manifest ? JSON.parse(await manifest.text()) : { parts: [] }, new Map())
      if (live) {
        const head = (await art.info()).version
        if (head !== revision) return load(head, true)
      }
      check(!dirty && !hand && !board?.dirty(), 'Changes elsewhere. Copy your edits and reload before saving.')
      status('')
      fresh = !manifest
      display(next, revision, remote)
    })
  }
  function save(files, pose, layout) {
    if (!can || !model || $('save').disabled || hand && !pose && !hand.sketch) return
    const controls = ['material', 'step', 'save', 'add', 'inputUnit', 'manual', 'sketch']
    for (const id of controls) $(id).disabled = true
    if (hand) $('hand').inert = true
    if (layout) $('board').inert = $('boardActions').inert = true
    queue(async () => {
      const data = structuredClone(model), uploads = new Map(), put = {}
      if (pose) {
        if ([...pose.moveMM, ...pose.rotateDeg].some(Boolean)) data.parts[selected].placement = pose
        else delete data.parts[selected].placement
      }
      const unit = hand?.sketch ? 'mm' : $('inputUnit').value
      if (fresh && files.length) data.unit = /\.3mf$/i.test(files[0]?.name) ? 'mm' : unit
      check(files.length <= 48 && files.reduce((sum, f) => sum + f.size, 0) <= 24 * 2 ** 20, 'Choose up to 48 files totaling at most 24 MiB.')
      let total = 0
      for (const f of files) {
        check(f.size <= 16 * 2 ** 20, 'Use at most 16 MiB per file.')
        const meshes = /\.stl$/i.test(f.name) ? [{ name: f.name.slice(0, -4), blob: f }] : await importMesh(f)
        for (const { name, blob } of meshes) {
          check((total += blob.size) <= 24 * 2 ** 20 && data.parts.length < 48, 'Use up to 48 meshes and 24 MiB of STL files.')
          const file = Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(16)).join('') + '.stl'
          const part = { name, file, unit: /\.3mf$/i.test(f.name) ? 'mm' : unit }
          if (hand?.sketch) {
            part.placement = hand.preview.placement
            if (hand.preview.axis) part.axis = hand.preview.axis
          }
          data.parts.push(part)
          uploads.set('project/' + file, blob)
        }
      }
      // The version-checked write changes only placement. Reuse the assembly
      // we actually edited, without downloading all the assets again.
      let next
      if (layout) {
        breadboard.validate(layout)
        data.breadboard = layout
        next = { data, meshes: [...parts, ...setting] }
      } else if (pose) {
        const placement = data.parts[selected].placement
        const meshes = [...parts, ...setting]
        meshes[selected] = { ...current(), ...(placement ? hand.preview : current().source), placement }
        next = { data, meshes }
      } else next = await read(data, uploads)
      for (const p of next.meshes) if (p.file && uploads.has('project/' + p.file)) {
        const result = await new Promise((ok, fail) => {
          const reader = new FileReader()
          reader.onload = () => ok(reader.result)
          reader.onerror = () => fail(reader.error)
          reader.readAsDataURL(uploads.get('project/' + p.file))
        })
        put['project/' + p.file] = { base64: result.split(',')[1] }
      }
      put[path] = JSON.stringify(data, null, 2)
      check(new Blob([put[path]]).size <= 1024 * 1024, 'Use a manifest under 1 MiB.')
      const r = await art.write(put, { base: version })
      status('')
      fresh = false
      const created = hand?.sketch
      if (hand) closeHand()
      display(next, r.version)
      if (created) { panel.hidden = false; select(parts.length - 1) }
      if (pose) canvas.focus()
    })
    work = work.finally(() => {
      for (const id of controls) $(id).disabled = false
      $('hand').inert = $('board').inert = $('boardActions').inert = false
    })
  }
  $('add').onclick = () => $('files').click()
  $('files').onchange = e => { save([...e.target.files]); e.target.value = '' }
  for (const key of ['material', 'step']) $(key).oninput = () => {
    if (can) { current()[key] = model.parts[selected][key] = $(key).value; dirty = true }
  }
  $('save').onclick = () => save([])
  if (live) {
    art.onVersion(e => load(e.data.head, true))
    db.doc('build/progress').onSnapshot(s => { activity = s.data(); if (camera) track() })
  }
  load(version, false)
  new ResizeObserver(() => camera && draw()).observe(canvas)
})().catch(e => { document.getElementById('empty').textContent = e.message })
