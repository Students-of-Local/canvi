import assert from 'node:assert/strict'
import board from '../types/model/breadboard.js'

const { trace, validate, holes } = board
const expect = (parts, id, expected) => assert.deepEqual(trace(parts, id), new Set(expected), id)
assert.equal(holes.size, 224)
for (let n = 1; n <= 16; n++) {
  for (const row of ['ABCDE', 'FGHIJ']) {
    const ends = [...row].map(letter => letter + n)
    for (const id of ends) expect([], id, ends)
  }
  for (const rail of ['T+', 'T-', 'B+', 'B-']) {
    expect([], rail + n, Array.from({ length: 8 }, (_, i) => rail + (i + (n > 8 ? 9 : 1))))
  }
}
// The loop goes through the center gap and across a split rail. A wire crossing
// another wire or a component in the drawing adds no electrical junction.
const jumper = (from, to) => ({ kind: 'jumper', from, to })
const layout = [
  jumper('E4', 'F4'), jumper('T+3', 'A4'), jumper('T+8', 'T+9'), jumper('T+11', 'G4'),
  { kind: 'resistor', from: 'C4', to: 'C12' }, { kind: 'led', from: 'G12', to: 'G13' },
  jumper('B7', 'G7')
]
validate(layout)
const linked = [...Array.from({ length: 16 }, (_, i) => 'T+' + (i + 1)), ...[...'ABCDEFGHIJ'].map(row => row + 4)]
for (const id of linked) expect(layout, id, linked)
expect(layout, 'G12', ['F12', 'G12', 'H12', 'I12', 'J12'])
expect(layout, 'C12', ['A12', 'B12', 'C12', 'D12', 'E12'])
assert.equal(trace(layout, 'B7').size, 10)
assert.equal(trace(layout.slice(0, 2), 'C4').size, 18)
for (const data of [null, {}, [null], [jumper('E1', 'E1')], [jumper('C17', 'D1')],
  [jumper('T+0', 'F1')], [jumper('F2', 'A1'), jumper('B2', 'F2')], [{ ...layout[0], kind: 'toString' }],
  [{ ...layout[0], kind: ['jumper'] }], Array(113)]) assert.throws(() => validate(data))
console.log('All 224 holes, jumper loops, component isolation and invalid placements passed.')
