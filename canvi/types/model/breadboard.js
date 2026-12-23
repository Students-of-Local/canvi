// Each terminal strip contains five holes. A rail has two independent sections.
// Use the same hole map to validate, draw and trace a saved layout.
const breadboard = (() => {
  const holes = new Map(), strips = new Map()
  const rows = ['T+', 'T-', ...'ABCDEFGHIJ', 'B+', 'B-']
  const names = { jumper: 'Jumper', resistor: 'Resistor', led: 'LED' }
  for (const [i, row] of rows.entries()) for (let n = 1; n <= 16; n++) {
    const id = row + n, rail = row.length === 2, half = n <= 8 ? 0 : 1
    const strip = rail ? row + '/' + half : (i < 7 ? 'A' : 'F') + n
    const x = 60 + (n - 1) * 32 + (rail ? half * 16 - 8 : 0)
    const y = [45, 77, 135, 167, 199, 231, 263, 325, 357, 389, 421, 453, 511, 543][i]
    holes.set(id, { x, y, i, n, strip, rail })
    if (!strips.has(strip)) strips.set(strip, [])
    strips.get(strip).push(id)
  }
  function validate(parts) {
    const used = new Set()
    if (!Array.isArray(parts) || parts.length > holes.size / 2) throw Error('Check the breadboard placement list.')
    for (const part of parts) {
      if (typeof part?.kind !== 'string' || !Object.hasOwn(names, part.kind)) throw Error('Unknown breadboard part.')
      for (const id of [part.from, part.to]) {
        if (!holes.has(id) || used.has(id)) throw Error('Each lead needs its own breadboard hole.')
        used.add(id)
      }
    }
  }
  // Only jumpers join strips. A component may span two nets or be bypassed.
  function trace(parts, id) {
    const linked = new Set([holes.get(id).strip])
    for (const strip of linked) for (const { kind, from, to } of parts) {
      if (kind !== 'jumper') continue
      const a = holes.get(from).strip, b = holes.get(to).strip
      if (strip === a) linked.add(b)
      if (strip === b) linked.add(a)
    }
    return new Set([...linked].flatMap(s => strips.get(s)))
  }
  return { holes, strips, rows, names, validate, trace }
})()
if (typeof module !== 'undefined') module.exports = breadboard
