// A small expression grammar. No evaluation of script or browser globals.
function compile(source, symbols) {
  if (typeof source !== 'string' || source.length > 256) throw Error('Use a formula of up to 256 characters.')
  const funcs = { sin: Math.sin, cos: Math.cos, tan: Math.tan, exp: Math.exp, log: Math.log, abs: Math.abs, sqrt: Math.sqrt }
  const tokens = source.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z][a-z0-9_]*|\S/gi) || []
  // Math lab probes domains with NaN. A time step must be finite throughout.
  function checked(value) {
    if (symbols && !Number.isFinite(value)) throw Error('Nonfinite result in ' + source)
    return value
  }
  let k = 0
  const fail = () => { throw Error('Check the expression near ' + (tokens[k] || 'the end') + '.') }
  function expression(min = 0) {
    const t = tokens[k++]
    let fn
    const index = symbols?.indexOf(t)
    if (index >= 0) fn = values => values[index]
    else if (!symbols && t === 'x') fn = x => x
    else if (t === '-' || t === '+') {
      const rhs = expression(3)
      fn = x => t === '-' ? -rhs(x) : rhs(x)
    } else if (t === '(' || Object.hasOwn(funcs, t)) {
      if (t !== '(' && tokens[k++] !== '(') fail()
      const arg = expression()
      if (tokens[k++] !== ')') fail()
      fn = t === '(' ? arg : x => checked(funcs[t](arg(x)))
    } else {
      const num = t === 'pi' ? Math.PI : t === 'e' ? Math.E : Number(t)
      if (!Number.isFinite(num)) fail()
      fn = () => num
    }
    while (true) {
      const op = tokens[k], level = op === '^' ? 3 : op === '*' || op === '/' ? 2 : op === '+' || op === '-' ? 1 : -1
      if (level < min) return fn
      k++
      const left = fn, right = expression(level + (op === '^' ? 0 : 1))
      fn = x => {
        const a = left(x), b = right(x)
        return checked(op === '^' ? a ** b : op === '*' ? a * b : op === '/' ? a / b : op === '+' ? a + b : a - b)
      }
    }
  }
  const result = expression()
  if (k !== tokens.length) fail()
  return result
}
if (typeof module !== 'undefined') module.exports = compile
