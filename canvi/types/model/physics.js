// Steady-state response to F cos(2πft) with viscous damping. One linear
// degree of freedom. Pass SI units, including a positive damping ratio.
function response(k, mass, damping, force) {
  if (![k, mass, damping, force].every(x => Number.isFinite(x) && x > 0)) return
  const natural = Math.sqrt(k / mass) / (2 * Math.PI), samples = []
  for (let i = 0; i <= 200; i++) {
    const r = i / 100, f = r * natural
    const amplitude = force / k / Math.hypot(1 - r * r, 2 * damping * r)
    if (!Number.isFinite(f) || !Number.isFinite(amplitude) || amplitude <= 0 || !(natural > 0)) return
    samples.push([f, amplitude])
  }
  return samples
}
if (typeof module !== 'undefined') module.exports = response
