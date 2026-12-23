// Run the exact same calculation in a Do page and in Node. No generated code.
async function simulate(input, checkpoint) {
  const parse = typeof module === 'undefined' ? compile : require('./equations.js')
  const makeGuide = typeof module === 'undefined' ? procedure : require('./procedure.js')
  const check = (ok, why) => { if (!ok) throw Error(why) }
  const number = n => { check(Number.isFinite(n), 'Nonfinite calculation. Check equations, ranges and resolution.'); return n }
  const positive = n => Number.isFinite(n) && n > 0
  const label = s => typeof s === 'string' && s.trim() && s.length <= 80
  const record = (obj, fields) => {
    check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Expected a record.')
    for (const key of Object.keys(obj)) check(!fields || fields.includes(key), 'Unknown field ' + key)
    return Object.keys(obj)
  }
  check(typeof input === 'string' && input.length <= 65536 && new TextEncoder().encode(input).length <= 65536,
    'Open a JSON procedure up to 64 KiB.')
  const plan = JSON.parse(input), guide = makeGuide(plan), { stages, model } = plan
  if (!model) return { plan, guide, trials: [] }
  record(model, ['states', 'parameters', 'sweep', 'timeUnit', 'steps', 'rtol', 'checks'])
  const { states, parameters = {}, sweep, timeUnit, steps, rtol, checks = [] } = model
  const keys = record(states), controls = record(parameters)
  check(label(timeUnit) && Number.isInteger(steps) && steps >= 2 && steps <= 4096 &&
    positive(rtol) && rtol < 1, 'Set a time unit, 2 to 4096 intervals per step and a relative tolerance between 0 and 1.')
  check(keys.length && keys.length <= 16 && controls.length <= 32 && Array.isArray(checks) && checks.length <= 16,
    'Use 1 to 16 states, up to 32 parameters and up to 16 checks.')
  const symbols = ['t', ...keys, ...controls]
  const reserved = ['pi', 'e', 'sin', 'cos', 'tan', 'abs', 'exp', 'sqrt', 'log', 'constructor', 'prototype']
  check(new Set(symbols).size === symbols.length && symbols.every(key =>
    /^[A-Za-z][A-Za-z0-9_]{0,23}$/.test(key) && !reserved.includes(key)), 'Use unique, short variable names. Reserve t and math functions.')
  const rates = keys.map(key => {
    const state = states[key]
    record(state, ['unit', 'start', 'rate', 'atol'])
    check(label(state.unit) && Number.isFinite(state.start) && positive(state.atol), 'Check unit, start and absolute tolerance for ' + key)
    return parse(state.rate, symbols)
  })
  for (const key of controls) {
    record(parameters[key], ['unit', 'value'])
    check(label(parameters[key].unit) && Number.isFinite(parameters[key].value), 'Check value and unit for ' + key)
  }
  const tests = checks.map(rule => {
    record(rule, ['name', 'expr', 'min', 'max'])
    const { name, expr, min = -Infinity, max = Infinity } = rule
    check(label(name) && (rule.min === undefined || Number.isFinite(min)) && (rule.max === undefined || Number.isFinite(max)) &&
      (Number.isFinite(min) || Number.isFinite(max)) && min <= max, 'Specify a named check with valid bounds.')
    return { name, fn: parse(expr, symbols), min, max }
  })
  if (sweep !== undefined) {
    record(sweep, ['key', 'values'])
    check(controls.includes(sweep.key) && Array.isArray(sweep.values) && sweep.values.length &&
      sweep.values.length <= 12 && sweep.values.every(Number.isFinite) && new Set(sweep.values).size === sweep.values.length,
      'Sweep one declared parameter over 1 to 12 distinct values.')
  }
  const values = sweep ? sweep.values : [null], work = steps * stages.length * values.length
  check(work <= 48000 && work * (keys.length + tests.length) <= 240000, 'Too much work. Reduce steps, trials or variables.')
  let total = 0
  for (const { duration, set = {} } of stages) {
    check(positive(duration) && Number.isFinite(total + duration) && total + duration / (steps * 4) > total &&
      total + duration - duration / (steps * 4) < total + duration, 'Check step durations and time resolution.')
    total += duration
    for (const key of record(set, controls)) check(key !== sweep?.key && Number.isFinite(set[key]),
      'Stage controls must be finite and cannot override the sweep.')
  }

  // Both grids use the same stage controls through the endpoint. Each stage
  // starts from the preceding state with a fresh copy of the base parameters.
  const trials = []
  for (const value of values) {
    const trial = { value, samples: [], error: { ratio: 0 }, failure: null }
    trials.push(trial)
    let fine = keys.map(key => states[key].start), coarse = fine.slice(), start = 0
    for (const [stage, { duration, set = {} }] of stages.entries()) {
      const args = controls.map(k => k === sweep?.key ? value : Object.hasOwn(set, k) ? set[k] : parameters[k].value)
      const env = (t, y) => [t, ...y, ...args]
      const slope = (t, y) => {
        const v = env(t, y)
        return rates.map(fn => number(fn(v)))
      }
      const advance = (y, t, end) => {
        const h = end - t, mid = t + h / 2
        check(mid > t && mid < end, 'Insufficient time resolution.')
        const shift = (v, dt) => y.map((x, j) => number(x + v[j] * dt))
        const a = slope(t, y), b = slope(mid, shift(a, h / 2))
        const c = slope(mid, shift(b, h / 2)), d = slope(end, shift(c, h))
        return y.map((x, j) => number(x + h / 6 * (a[j] + 2 * b[j] + 2 * c[j] + d[j])))
      }
      const sample = (t, y) => {
        trial.samples.push({ stage, t, y })
        const v = env(t, y)
        for (const rule of tests) {
          const actual = number(rule.fn(v))
          if (actual < rule.min || actual > rule.max) trial.failure ??= { name: rule.name, stage, t, actual }
        }
      }
      sample(start, fine)
      let t = start
      for (let i = 1; i <= steps; i++) {
        if (checkpoint && (i === 1 || i % 32 === 0)) await checkpoint()
        const end = start + duration * (i / steps), mid = t + (end - t) / 2
        coarse = advance(coarse, t, end)
        fine = advance(fine, t, mid)
        sample(mid, fine)
        fine = advance(fine, mid, end)
        sample(end, fine)
        for (let j = 0; j < keys.length; j++) {
          const key = keys[j], delta = number(Math.abs(fine[j] - coarse[j]))
          const tolerance = number(states[key].atol + rtol * Math.max(Math.abs(fine[j]), Math.abs(coarse[j])))
          const ratio = number(delta / tolerance)
          if (ratio > trial.error.ratio) trial.error = { key, stage, t: end, ratio, delta }
        }
        t = end
      }
      start += duration
    }
  }
  return { plan, guide, trials }
}
if (typeof module !== 'undefined') module.exports = simulate
