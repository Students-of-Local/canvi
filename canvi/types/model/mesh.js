// STL stores triangles, without units. Keep the bytes for download and use the
// actual vertex positions for bounds, projection and the section plane.
function mesh(bytes, scale, axis) {
  const data = new DataView(bytes), n = bytes.byteLength >= 84 && data.getUint32(80, true)
  const invalid = () => { throw Error('Invalid STL. Choose a binary or ASCII STL with finite triangles.') }
  let v
  if (n && 84 + 50 * n === bytes.byteLength) {
    v = new Float64Array(n * 9)
    for (let i = 0; i < n; i++) for (let j = 0; j < 9; j++) v[i * 9 + j] = data.getFloat32(96 + i * 50 + j * 4, true)
  } else {
    const text = new TextDecoder().decode(bytes).trim(), points = []
    if (!/^solid\b/i.test(text) || !/\bendsolid\b[^\n]*$/i.test(text)) invalid()
    const words = text.replace(/^solid\b[^\n]*\n|\bendsolid\b[^\n]*$/gi, '').matchAll(/\S+/g)
    const word = () => words.next().value?.[0].toLowerCase()
    const expect = wanted => { if (word() !== wanted) invalid() }
    for (let token = word(); token; token = word()) {
      if (token !== 'facet') invalid()
      expect('normal')
      for (let j = 0; j < 3; j++) if (!Number.isFinite(+word())) invalid()
      expect('outer'); expect('loop')
      for (let j = 0; j < 3; j++) { expect('vertex'); points.push(+word(), +word(), +word()) }
      expect('endloop'); expect('endfacet')
    }
    v = new Float64Array(points)
  }
  const lo = [Infinity, Infinity, Infinity], hi = lo.map(x => -x)
  for (let i = 0; i < v.length; i++) {
    const d = i % 3
    v[i] *= scale
    if (!(Math.abs(v[i]) <= 1e9)) invalid()
    lo[d] = Math.min(lo[d], v[i])
    hi[d] = Math.max(hi[d], v[i])
  }
  for (let i = 0; i < v.length; i += 9) {
    const a = v[i+3] - v[i], b = v[i+4] - v[i+1], c = v[i+5] - v[i+2]
    const x = v[i+6] - v[i], y = v[i+7] - v[i+1], z = v[i+8] - v[i+2]
    if (b*z === c*y && c*x === a*z && a*y === b*x) invalid()
  }
  const size = hi.map((x, d) => x - lo[d])
  if (size.filter(x => x > 0).length < 2) invalid()
  // A declared axis also handles beams placed diagonally in the assembly.
  const dir = axis ?? size.map((_, i) => +(i === size.indexOf(Math.max(...size))))
  if (!Array.isArray(dir) || dir.length !== 3 || !dir.every(Number.isFinite) || !Math.hypot(...dir)) throw Error('Invalid beam axis.')
  const unit = dir.map(x => x / Math.hypot(...dir)), along = new Float64Array(v.length / 3)
  let first = Infinity, last = -Infinity
  for (let i = 0; i < v.length; i += 3) {
    const x = along[i / 3] = v[i] * unit[0] + v[i + 1] * unit[1] + v[i + 2] * unit[2]
    first = Math.min(first, x); last = Math.max(last, x)
  }
  if (!(last > first)) throw Error('Beam axis has no span.')
  for (let i = 0; i < along.length; i++) along[i] = (along[i] - first) / (last - first)
  const center = hi.map((x, d) => (x + lo[d]) / 2)
  const mid = center.reduce((s, x, i) => s + x * unit[i], 0)
  const ends = [first, last].map(at => center.map((x, i) => x + (at - mid) * unit[i]))
  return { v, bytes, lo, hi, size, along, length: last - first, center, ends }
}

// Part size and beam coordinates belong to the source. Only the display
// vertices, pivot and world bounds change with placement. Always rotate the
// original vertices about their box center, in fixed X, Y, Z order.
function placed(source, placement, v) {
  if (placement === undefined) return source
  const { moveMM, rotateDeg } = placement || {}
  if (![moveMM, rotateDeg].every(a => Array.isArray(a) && a.length === 3 && a.every(x => Number.isFinite(x) && Math.abs(x) <= 1e9))) {
    throw Error('Use three finite offsets in mm and three angles in degrees for each placement.')
  }
  const angles = rotateDeg.map(x => x % 360 * Math.PI / 180)
  const [cx, cy, cz] = angles.map(Math.cos), [sx, sy, sz] = angles.map(Math.sin)
  const center = source.center.map((x, i) => x + moveMM[i])
  const lo = [Infinity, Infinity, Infinity], hi = lo.map(x => -x)
  function transform(out, src, i) {
    const x = src[i] - source.center[0], y = src[i+1] - source.center[1], z = src[i+2] - source.center[2]
    const y1 = y * cx - z * sx, z1 = y * sx + z * cx, x2 = x * cy + z1 * sy
    out[i] = center[0] + x2 * cz - y1 * sz
    out[i+1] = center[1] + x2 * sz + y1 * cz
    out[i+2] = center[2] - x * sy + z1 * cy
    return out
  }
  v ??= new Float64Array(source.v.length)
  for (let i = 0; i < v.length; i += 3) {
    transform(v, source.v, i)
    for (let d = 0; d < 3; d++) {
      lo[d] = Math.min(lo[d], v[i+d])
      hi[d] = Math.max(hi[d], v[i+d])
    }
  }
  if ([...lo, ...hi].some(x => !(Math.abs(x) <= 1e9))) throw Error('Keep the entire part within ±1,000,000,000 mm.')
  return { ...source, center, lo, hi, v, ends: source.ends?.map(pt => transform([], pt, 0)) }
}

function bounds(parts) {
  if (!parts.length) return { center: [0, 0, 0], span: 100, floor: 0 }
  const lo = [0, 1, 2].map(d => Math.min(...parts.map(p => p.lo[d])))
  const hi = lo.map((_, d) => Math.max(...parts.map(p => p.hi[d])))
  return { center: lo.map((x, d) => (x + hi[d]) / 2), span: Math.hypot(...lo.map((x, d) => hi[d] - x)), wide: hi[0] - lo[0] > 2 * Math.hypot(hi[1] - lo[1], hi[2] - lo[2]), floor: lo[2] }
}

// Orthographic projection with a depth buffer. The same pass records the
// visible part at each pixel for picking, even on machines without WebGL.
function render(canvas, parts, camera, scene) {
  const { yaw, zoom, x, y, center, span, floor } = camera
  // Keep the floor visible even when starting a sketch from a side view.
  const pitch = scene.hand?.sketch ? Math.max(.55, camera.pitch) : camera.pitch
  const ratio = Math.min(2, 1680 / Math.max(canvas.clientWidth, canvas.clientHeight))
  const width = Math.max(1, Math.floor(canvas.clientWidth * ratio)), height = Math.max(1, Math.floor(canvas.clientHeight * ratio))
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const w = canvas.width, h = canvas.height, g = canvas.getContext('2d', { willReadFrequently: true })
  const scale = Math.min(w * .92, h * (camera.wide ? 1.3 : .73)) * zoom / span, cx = w / 2 + x * ratio, cy = h * .47 + y * ratio
  const c = Math.cos(yaw), s = Math.sin(yaw), a = Math.cos(pitch), b = Math.sin(pitch)
  const project = (u, v, z) => {
    u = (u - center[0]) * scale; v = (v - center[1]) * scale; z = (z - center[2]) * scale
    return [cx + c * u - s * v, cy - b * (s * u + c * v) - a * z, b * z - a * (s * u + c * v)]
  }
  const cache = scene.hand?.cache || scene.cache
  const key = cache && JSON.stringify([w, h, camera, scene.lit, scene.power, scene.colors, scene.grid])
  // Reuse the static scene's colors and depth during a moving preview.
  // Test each moving triangle against that depth so it can pass behind a part.
  const cached = cache && cache.key === key
  if (!cached) {
    const sky = g.createLinearGradient(0, 0, 0, h)
    const colors = scene.hand ? ['#0d1927', '#14283b', '#0d1927'] :
      scene.try ? (scene.lit ? ['#12192b', '#594433', '#1b1519'] : ['#83afce', '#ffeccf', '#bfa184']) : ['#0c0c0c', '#181715', '#101010']
    colors.forEach((color, i) => sky.addColorStop(i / 2, color))
    g.fillStyle = sky
    g.fillRect(0, 0, w, h)
    const base = project(...center.slice(0, 2), floor)
    if (scene.grid) {
      const step = 2 ** Math.round(Math.log2(32 * ratio / scale)) * scale
      g.save()
      g.transform(c, -s * b, -s, -c * b, base[0], base[1])
      for (let i = -100; i <= 100; i++) {
        const d = i * step, end = 100 * step
        g.beginPath(); g.moveTo(d, -end); g.lineTo(d, end); g.moveTo(-end, d); g.lineTo(end, d)
        g.lineWidth = ratio * (i ? 1 : 2)
        g.strokeStyle = i === 0 ? '#df7450' : i % 5 ? '#ffffff11' : '#ffdfb93a'
        g.stroke()
      }
      g.restore()
      const fade = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.hypot(w, h) * .54)
      fade.addColorStop(.36, '#0c0c0c00'); fade.addColorStop(1, scene.hand ? '#0d1927ee' : '#0c0c0cf5')
      g.fillStyle = fade; g.fillRect(0, 0, w, h)
    }
  }
  const image = cached ? cache.frame : g.getImageData(0, 0, w, h), pixels = image.data
  const depth = cached ? cache.work : new Float32Array(w * h).fill(-Infinity)
  const hit = scene.try || scene.hand ? null : new Uint8Array(w * h)
  if (cached) {
    pixels.set(cache.pixels)
    depth.set(cache.depth)
  }
  const lamp = scene.lit && project(...scene.source), radius = span * scale
  let budget = 80e6
  const dynamic = part => part.offset || part.moving
  if (!cached) {
    for (const part of parts) if (!cache || !dynamic(part)) paint(part)
    if (cache) Object.assign(cache, { key, frame: image, work: depth, pixels: pixels.slice(), depth: depth.slice() })
  }
  if (cache) for (const part of parts) if (dynamic(part)) paint(part)
  function paint(part) {
    const { v, index, lift, cut, color, along } = part
    const [tx, ty, tz] = part.offset || [0, 0, 0]
    const vertex = i => project(v[i] + tx, v[i + 1] + ty, v[i + 2] + lift + tz)
    for (let i = 0; i < v.length; i += 9) {
      const [x0, y0, z0] = vertex(i), [x1, y1, z1] = vertex(i + 3), [x2, y2, z2] = vertex(i + 6)
      const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0, ex = x2 - x0, ey = y2 - y0, ez = z2 - z0
      const nx = dy * ez - dz * ey, ny = dz * ex - dx * ez, det = dx * ey - dy * ex
      if (Math.abs(det) < 1e-8) continue
      const light = .56 + .47 * Math.max(0, (.46 * nx - .7 * ny + .54 * det) * Math.sign(det) / Math.hypot(nx, ny, det))
      const left = Math.max(0, Math.ceil(Math.min(x0, x1, x2))), right = Math.min(w - 1, Math.max(x0, x1, x2))
      const top = Math.max(0, Math.ceil(Math.min(y0, y1, y2))), bottom = Math.min(h - 1, Math.max(y0, y1, y2))
      if (right < left || bottom < top) continue
      if ((budget -= (right - left + 1) * (bottom - top + 1)) < 0) throw Error('Too many overlapping faces. Zoom out or simplify this mesh.')
      for (let row = top; row <= bottom; row++) for (let col = left; col <= right; col++) {
        const u = ((col - x0) * ey - (row - y0) * ex) / det, t = (dx * (row - y0) - dy * (col - x0)) / det
        if (u < 0 || t < 0 || u + t > 1) continue
        const k = row * w + col, z = z0 + dz * u + ez * t
        if (z <= depth[k] || (1 - u - t) * v[i + 2] + u * v[i + 5] + t * v[i + 8] > cut) continue
        depth[k] = z
        if (hit) hit[k] = index + 1
        let r = color[0], green = color[1], blue = color[2]
        if (part.beam) {
          const j = i / 3, pos = (1 - u - t) * along[j] + u * along[j + 1] + t * along[j + 2]
          const stress = part.beam.field[Math.max(0, Math.min(200, Math.round(pos * 200)))]
          r = 45 + 210 * stress; green = 110 + 100 * Math.sin(stress * Math.PI) - 55 * stress; blue = 248 - 206 * stress
        }
        const haze = scene.try ? Math.min(1, Math.max(0, -z / radius - .28) * .82) : 0
        const shade = light * (lamp ? .27 : 1) * (1 - haze)
        const glow = lamp ? 240 * scene.power / (1 + 40 * ((col - lamp[0]) ** 2 + (row - lamp[1]) ** 2 + (z - lamp[2]) ** 2) / radius ** 2) : 0
        pixels[4 * k] = r * shade + glow + (lamp ? 28 : 239) * haze
        pixels[4 * k + 1] = green * shade + glow * .67 + (lamp ? 34 : 222) * haze
        pixels[4 * k + 2] = blue * shade + glow * .26 + (lamp ? 47 : 201) * haze
      }
    }
  }
  g.putImageData(image, 0, 0)
  parts[0]?.beam?.annotate(g, project, ratio, scale)
  // Invert the same orthographic transform for drawing. A ruler endpoint
  // on a visible face uses its depth. Empty space falls on the floor.
  scene.hand?.project(project, ratio, scale, (x, y, surface) => {
    const u = x * ratio - cx, v = y * ratio - cy
    const k = Math.floor(y * ratio) * w + Math.floor(x * ratio)
    const hit = surface && x >= 0 && y >= 0 && x * ratio < w && y * ratio < h && Number.isFinite(depth[k])
    const z = hit ? b * depth[k] - a * v : (floor - center[2]) * scale
    const row = hit ? -b * v - a * depth[k] : (-v - a * z) / b
    return { x: center[0] + (c * u + s * row) / scale, y: center[1] + (c * row - s * u) / scale, z: center[2] + z / scale, hit }
  })
  return hit && ((x, y) => hit[Math.floor(y * ratio) * w + Math.floor(x * ratio)] - 1)
}
