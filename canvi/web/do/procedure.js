// The same plan drives the guide, quantities and downloadable list.
// A copy is a physical repeat. Numerical trial counts never enter this file.
function procedure(plan) {
  const requireValue = (ok, message) => { if (!ok) throw Error(message) }
  const text = value => typeof value === 'string' && value.trim() && value.length <= 1000
  const positive = n => Number.isFinite(n) && n > 0
  const shape = (obj, fields) => {
    requireValue(obj && typeof obj === 'object' && !Array.isArray(obj), 'Expected an object.')
    for (const key of Object.keys(obj)) requireValue(fields.includes(key), 'Unknown field ' + key)
  }
  shape(plan, ['title', 'assumptions', 'copies', 'stages', 'model'])
  const { title, assumptions, copies, stages, model } = plan
  requireValue(text(title) && text(assumptions), 'Give the procedure a title and assumptions.')
  requireValue(Number.isSafeInteger(copies) && copies >= 1 && copies <= 10000, 'Use 1 to 10,000 whole copies.')
  requireValue(Array.isArray(stages) && stages.length && stages.length <= 24, 'Use 1 to 24 steps.')
  requireValue(model === undefined || model && typeof model === 'object' && !Array.isArray(model), 'Expected model settings.')
  const list = [], lines = [title, assumptions, 'Physical copies · ' + copies]
  const fmt = n => +n.toPrecision(12)
  for (const [i, stage] of stages.entries()) {
    shape(stage, model ? ['name', 'instruction', 'materials', 'duration', 'set'] : ['name', 'instruction', 'materials'])
    const { name, instruction, materials = [] } = stage
    requireValue(text(name) && text(instruction), 'Step ' + (i + 1) + ' needs a name and instructions.')
    requireValue(Array.isArray(materials) && materials.length <= 32, name + ' needs a list of up to 32 items.')
    lines.push('', (i + 1) + '. ' + name, instruction)
    if (model) lines.push(stage.duration + ' ' + model.timeUnit)
    for (const item of materials) {
      const where = name + ' · ' + (item?.name || 'Unnamed item')
      const need = (ok, why) => requireValue(ok, where + ' · ' + why)
      need(text(item?.name), 'Enter the item or chemical form.')
      const common = ['kind', 'name', 'source']
      const { kind, source, quantity, unit, shared } = item
      need(source === undefined || text(source), 'Supply a reference or omit source.')
      let detail
      if (kind === 'item') {
        shape(item, [...common, 'quantity', 'unit', 'shared'])
        need(positive(quantity) && text(unit) && (shared === undefined || typeof shared === 'boolean'), 'Enter quantity and unit.')
        const total = quantity * (shared ? 1 : copies)
        need(positive(total), 'Quantity out of range.')
        list.push({ step: i, name: item.name, amount: quantity, units: unit, total })
        detail = fmt(quantity) + ' ' + unit + (shared ? ' shared' : copies > 1 ? ' each · ' + fmt(total) + ' ' + unit + ' total' : '')
      } else {
        const solid = kind === 'solute'
        need(solid || kind === 'stock', 'Choose item, solute or stock.')
        shape(item, [...common, 'solvent', 'target_mM', 'final_mL', 'increment', 'amountError', 'volumeError_mL',
          ...(solid ? ['molar_g_mol', 'purity_pct'] : ['stock_mM'])])
        const { solvent, target_mM: c, final_mL: v, molar_g_mol: mass, purity_pct: purity, stock_mM: stock,
          increment, amountError: da, volumeError_mL: dv } = item
        need(text(solvent) && positive(c) && positive(v), 'Enter solvent, target mM and final mL.')
        if (solid) need(positive(mass) && positive(purity) && purity <= 100, 'Enter molar mass in g/mol and purity in (0, 100]%.')
        else need(positive(stock) && stock >= c, 'Stock concentration must be at least the target mM.')
        need(increment === undefined || positive(increment), 'Instrument increment must be positive.')
        // mM * mL = micromoles. Convert to mg of the specified form at the supplied purity.
        const required = solid ? c * v * mass / (1000 * (purity / 100)) : v * c / stock
        // Drop binary conversion noise at decimal half-increments (e.g. 0.145 / 0.01).
        const ticks = increment === undefined ? 0 : required / increment
        need(ticks < 1e12, 'Instrument resolution exceeds the displayed precision.')
        const amount = increment === undefined ? required : fmt(Math.round(+ticks.toPrecision(15)) * increment)
        const units = solid ? ' mg' : ' mL', achieved = c * (amount / required)
        need([required, amount, amount * copies, achieved, v * copies].every(positive) && (solid || amount <= v),
          'Quantity is out of range at this resolution. Check the increment.')
        detail = 'Target ' + c + ' mM in ' + v + ' mL · ' +
          (solid ? mass + ' g/mol at ' + purity + '% purity' : stock + ' mM stock') +
          '\n' + (solid ? c + ' × ' + v + ' × ' + mass + ' ÷ (1000 × ' + fmt(purity / 100) + ')' : c + ' × ' + v + ' ÷ ' + stock) +
          ' = ' + fmt(required) + units + ' per copy' +
          (increment ? ' · set ' + fmt(amount) + units + ' at ' + increment + units + ' increments' : ' · no instrument rounding') +
          '\nBring to ' + v + ' mL final volume with ' + solvent + ' · nominal ≈ ' + +achieved.toPrecision(7) + ' mM' +
          '\nTotal ' + fmt(amount * copies) + units + ' for ' + fmt(v * copies) + ' mL of solution'
        let bounds
        if (da !== undefined || dv !== undefined) {
          need(Number.isFinite(da) && da >= 0 && da < amount && Number.isFinite(dv) && dv >= 0 && dv < v &&
            (solid || amount + da <= v - dv), 'Check both absolute measurement errors and final volume.')
          const lo = achieved * ((amount - da) / amount) / ((v + dv) / v)
          const hi = achieved * ((amount + da) / amount) / ((v - dv) / v)
          need(positive(lo) && positive(hi), 'Measurement interval out of range.')
          bounds = [lo, hi]
          detail += '\nAt ±' + da + units + ' and ±' + dv + ' mL final volume · ≈ ' + +lo.toPrecision(7) + ' to ' + +hi.toPrecision(7) + ' mM'
        }
        list.push({ step: i, name: item.name, required, amount, achieved, bounds, units: units.trim(), total: amount * copies })
      }
      list.at(-1).detail = detail
      if (source) list.at(-1).source = source
      lines.push(item.name + ' · ' + detail)
      if (source) lines.push('Reference · ' + source)
    }
  }
  return { list, lines }
}
if (typeof module !== 'undefined') module.exports = procedure
