// Static Euler-Bernoulli bending, N and mm. The normalized coordinate t
// starts at the pin or clamp. Sum magnitudes for loads in one direction.
// Cases: https://web.mst.edu/jthomas/classes/2210/fe_review/handbook_mom.pdf
function beamStudy(span, spec, scale = 1) {
  const positive = n => Number.isFinite(n) && n > 0
  const { support = 'simple', loads, modulus, youngGPa, inertia, strength, required, limit } = spec || {}
  if (!positive(span) || !positive(scale) || !['simple', 'clamp'].includes(support) ||
      ![modulus, youngGPa, inertia, strength, required, limit].every(n => n === undefined || positive(n)) ||
      !Array.isArray(loads) || !loads.length || loads.length > 12) return

  const fixed = support === 'clamp', points = []
  let spread = 0
  for (const load of loads) {
    if (!load || !positive(load.force) || typeof load.name !== 'string' || !load.name.trim() || load.name.length > 40) return
    const p = load.force * scale
    if (!positive(p)) return
    if (load.at === 'uniform') spread += p
    else if (Number.isFinite(load.at) && load.at >= 0 && load.at <= 1) points.push({ a: load.at, p })
    else return
  }
  const elastic = youngGPa && inertia, flex = elastic && span ** 3 / (6000 * youngGPa * inertia)
  if (elastic && !positive(flex)) return
  const left = points.reduce((s, { a, p }) => s + p * (fixed ? 1 : 1 - a), fixed ? spread : spread / 2)
  const right = fixed ? 0 : points.reduce((s, { a, p }) => s + p * a, spread / 2)
  if (![left, right, left + right].every(Number.isFinite)) return

  // Include all point loads and the zero of shear between loads so a
  // narrow or off-grid moment maximum is never lost to display sampling.
  const stations = new Set(Array.from({ length: 201 }, (_, i) => i / 200))
  let shear = left, prev = 0
  for (const { a, p } of [...points].sort((u, v) => u.a - v.a).concat({ a: 1, p: 0 })) {
    if (!fixed && spread && shear / spread > prev && shear / spread < a) stations.add(shear / spread)
    stations.add(a)
    shear -= p
    prev = a
  }

  const samples = []
  let peak, sag
  for (const t of [...stations].sort((a, b) => a - b)) {
    const u = 1 - t
    let m = spread * (fixed ? u * u : t * u) / 2
    let d = spread * (fixed ? t * t * (6 - 4 * t + t * t) : t * u * (1 + t * u)) / 4
    for (const { a, p } of points) {
      const x = Math.min(t, a), y = Math.max(t, a)
      m += p * (fixed ? Math.max(0, a - t) : x * (1 - y))
      d += p * (fixed ? x * x * (3 * y - x) : x * (1 - y) * (y * (2 - y) - x * x))
    }
    const moment = m * span, stress = modulus && moment / modulus, bend = elastic && d * flex
    if (![moment, stress, bend].every(n => n === undefined || Number.isFinite(n) && n >= 0)) return
    const row = { t, moment, stress, bend }
    samples.push(row)
    if (!peak || moment > peak.moment) peak = row
    if (!sag || bend > sag.bend) sag = row
  }
  const factor = strength && peak.stress ? strength / peak.stress : undefined
  const margins = [factor && required && factor / required, limit && sag.bend ? limit / sag.bend : undefined].filter(n => n !== undefined)
  if ((factor !== undefined && !positive(factor)) || !margins.every(positive)) return
  return { left, right, samples, peak, sag, factor, multiplier: margins.length ? Math.min(...margins) : undefined }
}
if (typeof module !== 'undefined') module.exports = beamStudy
